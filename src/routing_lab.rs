//! Optional, local-only retrieval experiment. No Store, HTTP, credentials or durable index.
mod candidate_metrics;
#[cfg(test)]
mod candidate_order_tests;
mod data_guard;
use crate::{
    document::{self, Documents},
    engine,
    error::{Result, invalid},
    namespace, routing_eval,
};
use candidate_metrics::CandidateMetrics;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Instant,
};
use tantivy::schema::Value as TantivyValue;
use tantivy::{
    Index, IndexReader, TantivyDocument, Term,
    collector::{Count, TopDocs},
    query::{BooleanQuery, BoostQuery, Occur, Query, TermQuery},
    schema::{Field, IndexRecordOption, STORED, STRING, Schema, TextFieldIndexing, TextOptions},
};

const CANDIDATE_ONLY: &str = "rules_candidate_order";
const DATA_GUARD: &str = "rules_data_guard";
const STRATEGIES: [&str; 5] = ["rules", "bm25", "rules_bm25", CANDIDATE_ONLY, DATA_GUARD];
const EXPERIMENT_VERSION: &str = "tantivy-bm25-v3";
static WORDS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-z0-9]+(?:[_-][a-z0-9]+)*|[\p{Han}]+").unwrap());

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Options {
    pub iterations: usize,
    pub min_coverage: f64,
    pub min_margin: f64,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            iterations: 20,
            min_coverage: 0.6,
            min_margin: 0.15,
        }
    }
}
impl Options {
    fn validate(self) -> Result<()> {
        if !(1..=100).contains(&self.iterations)
            || !self.min_coverage.is_finite()
            || !(0.0..=1.0).contains(&self.min_coverage)
            || !self.min_margin.is_finite()
            || !(0.0..=1.0).contains(&self.min_margin)
        {
            return Err(invalid("iterations须为1–100；coverage/margin须为0–1有限数"));
        }
        Ok(())
    }
}

/// Preserve code identifiers and term frequencies; Chinese uses overlapping bigrams.
/// This is deliberately not described as semantic retrieval or Chinese word segmentation.
fn tokens(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut result = Vec::new();
    for m in WORDS.find_iter(&lower) {
        let word = m.as_str();
        if word.is_ascii() {
            result.push(word.into());
        } else {
            for pair in word.chars().collect::<Vec<_>>().windows(2) {
                result.push(pair.iter().collect());
            }
        }
    }
    result
}
fn search_error(_: impl std::fmt::Display) -> crate::error::Error {
    invalid("离线Tantivy索引或查询失败；未修改记忆")
}

struct Topic {
    namespace: String,
    path: String,
    id: String,
    title: String,
    summary: String,
    metadata: Vec<String>,
    body: Vec<String>,
    terms: BTreeSet<String>,
}
struct ProjectIndex {
    reader: IndexReader,
    identity: Field,
    metadata: Field,
    body: Field,
    topics: BTreeMap<String, Topic>,
}
struct Hit<'a> {
    topic: &'a Topic,
    score: f32,
    coverage: f64,
}
impl ProjectIndex {
    fn build(topics: Vec<Topic>) -> Result<Self> {
        let mut schema = Schema::builder();
        let identity = schema.add_text_field("identity", STRING | STORED);
        let options = TextOptions::default().set_indexing_options(
            TextFieldIndexing::default()
                .set_tokenizer("whitespace")
                .set_index_option(IndexRecordOption::WithFreqs),
        );
        let metadata = schema.add_text_field("metadata", options.clone());
        let body = schema.add_text_field("body", options);
        let index = Index::create_in_ram(schema.build());
        // One small transient writer per project. No on-disk index or background service.
        let mut writer = index
            .writer_with_num_threads::<TantivyDocument>(1, 15_000_000)
            .map_err(search_error)?;
        let mut entries = BTreeMap::new();
        for topic in topics {
            let key = namespace::physical(&topic.namespace, &topic.path);
            writer
                .add_document(tantivy::doc!(
                    identity => key.clone(),
                    metadata => topic.metadata.join(" "),
                    body => topic.body.join(" ")
                ))
                .map_err(search_error)?;
            entries.insert(key, topic);
        }
        writer.commit().map_err(search_error)?;
        writer.wait_merging_threads().map_err(search_error)?;
        let reader = index.reader().map_err(search_error)?;
        Ok(Self {
            reader,
            identity,
            metadata,
            body,
            topics: entries,
        })
    }
    fn search(&self, query: &str) -> Result<(Vec<Hit<'_>>, usize)> {
        let terms: BTreeSet<_> = tokens(query).into_iter().collect();
        if terms.is_empty() {
            return Ok((Vec::new(), 0));
        }
        // Build literal terms, never feed user input into Tantivy's query syntax parser.
        let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        for token in &terms {
            for (field, boost) in [(self.metadata, 3.0), (self.body, 1.0)] {
                let term = TermQuery::new(
                    Term::from_field_text(field, token),
                    IndexRecordOption::WithFreqs,
                );
                clauses.push((
                    Occur::Should,
                    Box::new(BoostQuery::new(Box::new(term), boost)),
                ));
            }
        }
        let searcher = self.reader.searcher();
        let (results, total) = searcher
            .search(
                &BooleanQuery::new(clauses),
                &(TopDocs::with_limit(3).order_by_score(), Count),
            )
            .map_err(search_error)?;
        let mut hits = Vec::new();
        for (score, address) in results {
            let doc: TantivyDocument = searcher.doc(address).map_err(search_error)?;
            let key = doc
                .get_first(self.identity)
                .and_then(|v| v.as_str())
                .ok_or_else(|| invalid("离线索引缺少文档身份"))?;
            let topic = self
                .topics
                .get(key)
                .ok_or_else(|| invalid("离线索引身份不一致"))?;
            let coverage = terms.intersection(&topic.terms).count() as f64 / terms.len() as f64;
            hits.push(Hit {
                topic,
                score,
                coverage,
            });
        }
        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then(a.topic.namespace.cmp(&b.topic.namespace))
                .then(a.topic.path.cmp(&b.topic.path))
        });
        Ok((hits, total))
    }
}

struct Lab {
    indexes: BTreeMap<String, ProjectIndex>,
    options: Options,
    topic_count: usize,
}
impl Lab {
    fn build(docs: &Documents, scopes: &[String], options: Options) -> Result<Self> {
        let mut projects: BTreeMap<String, Vec<Topic>> = BTreeMap::new();
        for ns in scopes {
            let view = namespace::view(docs, ns, false);
            for (path, content) in &view {
                if document::path_kind(path)? != "project_topic" {
                    continue;
                }
                let (meta, body) = document::parse(content)?;
                if document::string(&meta, "status") != "ACTIVE" {
                    continue;
                }
                let project = document::string(&meta, "project_id");
                let active_parent = view
                    .get(&format!("memory/project/{project}.md"))
                    .and_then(|s| document::parse(s).ok())
                    .is_some_and(|(m, _)| document::string(&m, "status") == "ACTIVE");
                if !active_parent {
                    continue;
                }
                let id = document::string(&meta, "topic_id").to_owned();
                let title = document::string(&meta, "title").to_owned();
                let summary = document::string(&meta, "summary").to_owned();
                let metadata = tokens(&format!(
                    "{} {} {} {} {}",
                    id,
                    title,
                    summary,
                    document::strings(&meta, "aliases").join(" "),
                    document::strings(&meta, "triggers").join(" ")
                ));
                let body = tokens(&body);
                let terms = metadata.iter().chain(&body).cloned().collect();
                projects.entry(project.into()).or_default().push(Topic {
                    namespace: ns.clone(),
                    path: path.clone(),
                    id,
                    title,
                    summary,
                    metadata,
                    body,
                    terms,
                });
            }
        }
        let topic_count = projects.values().map(Vec::len).sum();
        let indexes = projects
            .into_iter()
            .map(|(id, topics)| ProjectIndex::build(topics).map(|index| (id, index)))
            .collect::<Result<_>>()?;
        Ok(Self {
            indexes,
            options,
            topic_count,
        })
    }
    fn route(
        &self,
        strategy: &str,
        docs: &Documents,
        scopes: &[String],
        request: &Value,
    ) -> Result<Value> {
        let mut request = request.clone();
        let explicit = request["topic"]
            .as_str()
            .is_some_and(|topic| !topic.is_empty());
        if strategy == DATA_GUARD
            && !explicit
            && data_guard::is_data_only(request["scenario"].as_str().unwrap_or_default())
        {
            request["content"] = json!(false);
            if engine::route_scoped(docs, scopes, &request)?["route_outcome"] == "auto" {
                request["candidates_only"] = json!(true);
            }
        }
        request["content"] = json!(true);
        let mut base = engine::route_scoped(docs, scopes, &request)?;
        if matches!(strategy, "rules" | DATA_GUARD)
            || explicit
            || base["mode"] == "SKIP"
            || base["project_memory"].is_null()
            || (matches!(strategy, "rules_bm25" | CANDIDATE_ONLY)
                && base["route_outcome"] != "fallback")
            || (strategy == CANDIDATE_ONLY
                && base["topic_candidates"]
                    .as_array()
                    .is_none_or(|p| p.len() < 2))
        {
            return Ok(base);
        }
        let (query, _) = engine::routing_query(request["scenario"].as_str().unwrap_or(""))?;
        let (hits, hit_count) = self
            .indexes
            .get(base["project"].as_str().unwrap_or(""))
            .map(|index| index.search(&query))
            .transpose()?
            .unwrap_or_default();
        let leader = hits.first().filter(|top| {
            top.score > 0.0
                && hits.get(1).is_none_or(|second| {
                    // Even a zero configured margin must not break exact ties arbitrarily.
                    top.score > second.score
                        && f64::from((top.score - second.score) / top.score)
                            >= self.options.min_margin
                })
        });
        if strategy == CANDIDATE_ONLY {
            // Change presentation only. Do not insert outside-page hits, break rule ties,
            // run explicit-topic resolution, or reassemble memory bodies. Pagination and
            // origin references remain the baseline's, even when the BM25 winner is absent.
            if let Some(hit) = leader
                && let Some(page) = base["topic_candidates"].as_array_mut()
                && let Some(index) = page.iter().position(|row| {
                    row["namespace"] == hit.topic.namespace && row["path"] == hit.topic.path
                })
            {
                page[..=index].rotate_right(1);
            }
            return Ok(base);
        }
        let accepted = leader.filter(|hit| hit.coverage >= self.options.min_coverage);
        let diagnostic = json!({
            "reason":if accepted.is_some() {"selected"} else if hits.is_empty() {"no_match"}
                else if hits[0].coverage < self.options.min_coverage {"low_coverage"} else {"score_margin"},
            "candidates":hits.iter().map(|hit| json!({
                "namespace":hit.topic.namespace, "topic_id":hit.topic.id,
                "score":hit.score, "coverage":hit.coverage,
            })).collect::<Vec<_>>(),
        });
        if let Some(hit) = accepted {
            request["topic"] = json!(hit.topic.id);
            request["topic_namespace"] = json!(hit.topic.namespace);
            // Reuse normal explicit-topic resolution and bounded content/provenance handling.
            let already_loaded = base["memory_sources"].as_array().is_some_and(|sources| {
                sources.iter().any(|source| {
                    source["path"] == hit.topic.path && source["namespace"] == hit.topic.namespace
                })
            });
            let mut routed = if already_loaded {
                base
            } else {
                engine::route_scoped(docs, scopes, &request)?
            };
            routed["route_outcome"] = json!("lab-bm25");
            routed["lab_diagnostic"] = diagnostic;
            return Ok(routed);
        }
        // No strong enough selection: project/process memory only, at most three summaries.
        let mut routed = if base["project_topics"].as_array().is_some_and(Vec::is_empty) {
            base
        } else {
            request["candidates_only"] = json!(true);
            engine::route_scoped(docs, scopes, &request)?
        };
        routed["topic_candidates"] =
            json!(hits.iter().map(|hit| json!({
            "namespace":hit.topic.namespace, "path":hit.topic.path, "topic_id":hit.topic.id,
            "title":hit.topic.title, "summary":hit.topic.summary,
        })).collect::<Vec<_>>());
        routed["candidate_total"] = json!(hit_count);
        routed["candidate_remaining"] = json!(hit_count.saturating_sub(hits.len()));
        routed["route_outcome"] = json!("lab-abstain");
        routed["lab_diagnostic"] = diagnostic;
        Ok(routed)
    }
}

fn percentile(values: &[f64], p: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    // Nearest-rank, consistent for even-sized samples and explicitly named in the report.
    Some(sorted[((sorted.len() as f64 * p).ceil() as usize).saturating_sub(1)])
}
#[derive(Default)]
struct Observations {
    report: Value,
    durations: Vec<f64>,
    first_pass_ms: Vec<f64>,
    first_pass_characters: Vec<u64>,
    route_errors: usize,
    per_case: serde_json::Map<String, Value>,
    deferred: DeferredCandidates,
    candidates: CandidateMetrics,
}

/// First-pass diagnostics only: a suggested topic is not a successful load.
#[derive(Default, Serialize)]
struct DeferredCandidates {
    positive_abstentions: usize,
    positive_unique_first_correct: usize,
    negative_abstentions: usize,
    negative_with_candidates: usize,
}
impl DeferredCandidates {
    fn record(&mut self, case: &routing_eval::Case, result: &Value) {
        if result["route_outcome"] != "lab-abstain" {
            return;
        }
        let candidates = &result["lab_diagnostic"]["candidates"];
        let first = candidates.get(0);
        if case.expected_topic.is_null() {
            self.negative_abstentions += 1;
            self.negative_with_candidates += usize::from(first.is_some());
            return;
        }
        self.positive_abstentions += 1;
        if let Some(hit) = first
            && hit["topic_id"] == case.expected_topic
            && case
                .expected_namespace
                .as_ref()
                .is_none_or(|ns| hit["namespace"] == ns.as_str())
            && candidates
                .get(1)
                .is_none_or(|next| hit["score"] != next["score"])
        {
            self.positive_unique_first_correct += 1;
        }
    }
}

/// Local corpus is an explicitly supplied, already authorized single-tenant export.
/// Read scopes are filters, not credentials. No network, metrics, receipts or source writes.
pub fn compare(
    docs: &Documents,
    scopes: &[String],
    suite: &Value,
    options: Options,
) -> Result<Value> {
    options.validate()?;
    routing_eval::parse(suite)?;
    if scopes.is_empty()
        || scopes.len() > 16
        || scopes.iter().collect::<BTreeSet<_>>().len() != scopes.len()
    {
        return Err(invalid("读取空间须为1–16个且不可重复"));
    }
    for scope in scopes {
        document::slug(scope)?;
    }
    if docs.len() > 2000 || docs.values().map(String::len).sum::<usize>() > 16 * 1024 * 1024 {
        return Err(invalid("离线语料最多2000文档、16MiB"));
    }
    // Filter before validating or indexing: unreadable unrelated spaces cannot influence results.
    let mut visible = Documents::new();
    for (path, content) in docs {
        let (ns, logical) = namespace::split(path)?;
        if scopes.iter().any(|s| s == ns) && namespace::shared_memory(logical) {
            visible.insert(path.clone(), content.clone());
        }
    }
    document::validate_all(&visible)?;
    let before = Instant::now();
    let lab = Lab::build(&visible, scopes, options)?;
    let build_ms = before.elapsed().as_secs_f64() * 1000.0;
    let mut observations: BTreeMap<&str, Observations> = STRATEGIES
        .into_iter()
        .map(|name| (name, Observations::default()))
        .collect();
    for iteration in 0..options.iterations {
        // Rotate engine order so one engine does not always receive the first/coldest pass.
        for offset in 0..STRATEGIES.len() {
            let strategy = STRATEGIES[(iteration + offset) % STRATEGIES.len()];
            let observation = observations.get_mut(strategy).unwrap();
            let report = routing_eval::evaluate_with(
                &visible,
                scopes,
                &scopes[0],
                suite,
                |case, docs, scopes, request| {
                    let begin = Instant::now();
                    let result = lab.route(strategy, docs, scopes, request);
                    let ms = begin.elapsed().as_secs_f64() * 1000.0;
                    observation.durations.push(ms);
                    if result.is_err() {
                        observation.route_errors += 1;
                    }
                    if iteration == 0 {
                        observation.first_pass_ms.push(ms);
                        observation.per_case.insert(case.id.clone(), match &result {
                            Ok(result) => json!({
                                "route_ms":ms, "returned_characters":result["returned_characters"],
                                "route_outcome":result["route_outcome"], "bm25":result["lab_diagnostic"],
                                "candidate_page":observation.candidates.observe(case, result),
                            }),
                            Err(error) => json!({"route_ms":ms,"error_code":error.code(),
                                "returned_characters":null}),
                        });
                        if let Ok(result) = &result
                            && let Some(chars) = result["returned_characters"].as_u64()
                        {
                            observation.first_pass_characters.push(chars);
                        }
                        if let Ok(result) = &result {
                            observation.deferred.record(case, result);
                        }
                    }
                    result
                },
            )?;
            if iteration == 0 {
                observation.report = report;
            }
        }
    }
    let mut results = serde_json::Map::new();
    for (strategy, observation) in observations {
        let mut report = observation.report;
        if matches!(strategy, "bm25" | "rules_bm25") {
            report["deferred_bm25_candidates"] = json!(observation.deferred);
        }
        report["candidate_metrics"] = json!(observation.candidates);
        report["measurements"] = json!({
            "route_calls":observation.durations.len(),
            "route_errors":observation.route_errors,
            "route_ms_p50":percentile(&observation.durations, 0.5),
            "route_ms_p90":percentile(&observation.durations, 0.9),
            "route_ms_total":observation.durations.iter().sum::<f64>(),
            "first_pass_route_ms_total":observation.first_pass_ms.iter().sum::<f64>(),
            "returned_characters":if observation.first_pass_characters.is_empty() {None}
                else {Some(observation.first_pass_characters.iter().sum::<u64>())},
            "character_observed_cases":observation.first_pass_characters.len(),
            "first_pass_cases":observation.per_case,
        });
        results.insert(strategy.into(), report);
    }
    Ok(json!({
        "experiment_version":EXPERIMENT_VERSION, "tantivy_version":"0.27.0",
        "build":crate::build_info::metadata(),
        "evaluated_at":chrono::Utc::now(), "parameters":options,
        "build_profile":if cfg!(debug_assertions) {"debug"} else {"release"},
        "index":{"build_ms":build_ms, "projects":lab.indexes.len(), "topics":lab.topic_count,
            "storage":"transient-in-memory", "tokenizer":"han-bigrams-lowercase-identifiers-v1",
            "metadata_boost":3.0, "body_boost":1.0},
        "strategies":results,
        "measurement_scope":{
            "latency":"进程内完整路由耗时，含规则处理、BM25查询及有界正文组装；不含编译、进程启动、文件读取、语料校验、建索引与评分",
            "percentile":"nearest-rank", "characters":"每例首次执行实际返回的记忆字符数；重复性能轮次不叠加；不是token或实际阅读量",
            "index":"一次显式构建、各实验策略复用；建索引成本单列，未计入每次路由",
            "quality":"每例只计一次；缺失依赖或路由错误不可评估；此合成/人工用例结果不代表线上收益",
            "authorization":"仅本地已授权单租户语料；read_namespaces是过滤器，不产生权限",
            "net_benefit":"尚未测量",
        }
    }))
}
