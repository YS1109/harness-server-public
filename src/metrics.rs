//! Best-effort local telemetry. Never part of the knowledge transaction or backups.
use crate::error::ValidationReason;
use chrono::{DateTime, Duration, Utc};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

mod calls;
mod detail;
mod preview;
pub(crate) use calls::CallQuery;
pub use detail::Detail;
pub(crate) use preview::PreviewQuery;

const MAX_DAY_BYTES: u64 = 2 * 1024 * 1024;
// A full list page can contain 50 distinct documents with 128-byte IDs.
const MAX_EVENT_BYTES: u64 = 32 * 1024;

#[derive(Default, Serialize)]
struct Coverage {
    unreadable_files: u64,
    malformed_events: u64,
    dropped_events_this_process: u64,
}

fn valid_id(s: &str) -> bool {
    crate::document::slug(s).is_ok() && crate::document::reject_secrets(s).is_ok()
}

pub(crate) fn safe_id(s: &str) -> Option<String> {
    valid_id(s).then(|| s.to_owned())
}

// Only the project segment of an accepted logical project path, never the
// document name of a topic, a caller's search string or a filesystem path.
pub(crate) fn document_project(path: &str) -> Option<&str> {
    let tail = path.strip_prefix("memory/project/")?;
    match tail.split_once('/') {
        Some((project, _)) => Some(project),
        None => tail.strip_suffix(".md"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    Task,
    Retrieval,
    Maintenance,
    Diagnostic,
    #[serde(other)]
    Unlabelled,
}
impl Purpose {
    // Classify only newly observed operations. Never infer a past intent or
    // override an explicit label (including explicit unlabelled).
    pub(crate) fn automatic(command: &str, request: &Value) -> Self {
        match command {
            "route" if request["explain"] == true => Self::Diagnostic,
            "route" | "get" | "list" => Self::Retrieval,
            "put" | "admin-document-put" => Self::Maintenance,
            "start"
            | "finish"
            | "abort"
            | "execution-create"
            | "execution-checkpoint"
            | "execution-cancel"
            | "execution-delivery"
            | "attempt-begin"
            | "context-put"
            | "execution-list"
            | "execution-get"
            | "attempt-get"
            | "attempt-list"
            | "context-get" => Self::Task,
            _ => Self::Unlabelled,
        }
    }

    pub fn parse(value: &str) -> crate::error::Result<Self> {
        match value {
            "task" => Ok(Self::Task),
            "retrieval" => Ok(Self::Retrieval),
            "maintenance" => Ok(Self::Maintenance),
            "diagnostic" => Ok(Self::Diagnostic),
            "unlabelled" => Ok(Self::Unlabelled),
            _ => Err(crate::error::invalid(
                "purpose必须为task、retrieval、maintenance、diagnostic或unlabelled",
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteResult {
    /// A selected topic, including an explicit selection.
    Auto,
    Candidates,
    None,
    #[serde(other)]
    Unknown,
}
impl RouteResult {
    pub fn from_response(response: &Value) -> Self {
        match (
            response["project_topics"].as_array(),
            response["topic_candidates"].as_array(),
        ) {
            (Some(selected), Some(_)) if !selected.is_empty() => Self::Auto,
            (Some(_), Some(candidates)) if !candidates.is_empty() => Self::Candidates,
            (Some(_), Some(_)) => Self::None,
            _ => Self::Unknown,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Event {
    /// Verified identity only. Older records and anonymous legacy credentials have none.
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub purpose: Option<Purpose>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose_auto: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Detail>,
    #[serde(default)]
    pub event_id: Option<String>,
    #[serde(default)]
    pub service_version: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub execution_group_id: Option<String>,
    #[serde(default)]
    pub lock_wait_ms: Option<f64>,
    #[serde(default)]
    pub operation_ms: Option<f64>,
    #[serde(default)]
    pub commit_ms: Option<f64>,
    pub timestamp: DateTime<Utc>,
    pub namespace: String,
    pub command: String,
    pub project: Option<String>,
    pub handler_ms: f64,
    pub success: bool,
    pub retry: bool,
    pub error_code: Option<String>,
    #[serde(default)]
    pub validation_reason: Option<ValidationReason>,
    #[serde(default)]
    pub route_result: Option<RouteResult>,
    /// Unicode scalar values in returned content, not tokens or observed reading.
    pub returned_characters: Option<u64>,
    pub handoff_characters: Option<u64>,
}

impl Event {
    // Only structured metadata may leave the ledger, even when an existing JSONL
    // file has extra fields or somebody wrote a full error into a code field.
    fn valid(&self) -> bool {
        self.handler_ms.is_finite()
            && self.handler_ms >= 0.0
            && self.detail.as_ref().is_none_or(Detail::valid)
            && valid_id(&self.namespace)
            && valid_id(&self.command)
            && self.agent_id.as_deref().is_none_or(valid_id)
            && self.project.as_deref().is_none_or(valid_id)
            && self.execution_group_id.as_deref().is_none_or(valid_id)
            && self.event_id.as_deref().is_none_or(valid_id)
            && self.protocol.as_deref().is_none_or(valid_id)
            && self.service_version.as_deref().is_none_or(|s| {
                s.len() <= 64
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
                    && crate::document::reject_secrets(s).is_ok()
            })
            && matches!(
                self.error_code.as_deref(),
                None | Some("forbidden" | "validation" | "conflict" | "not_found" | "storage")
            )
    }
}
#[derive(Default, Serialize)]
pub struct Summary {
    pub observed_calls: u64,
    pub failures: u64,
    pub retries: u64,
    pub handler_ms_total: f64,
    pub handler_ms_p50: Option<f64>,
    pub handler_ms_p90: Option<f64>,
    pub returned_characters: Option<u64>,
    pub returned_character_observed_calls: u64,
    pub handoff_characters: Option<u64>,
    pub handoff_character_observed_calls: u64,
    pub commands: BTreeMap<String, u64>,
    pub error_codes: BTreeMap<String, u64>,
    pub validation_reasons: BTreeMap<ValidationReason, u64>,
    pub route_results: BTreeMap<RouteResult, u64>,
    pub service_versions: BTreeMap<String, u64>,
    pub protocols: BTreeMap<String, u64>,
    pub purposes: BTreeMap<Purpose, u64>,
    pub grouped_calls: u64,
    pub execution_groups: usize,
    pub lock_wait_ms_p50: Option<f64>,
    pub lock_wait_ms_p90: Option<f64>,
    pub operation_ms_p50: Option<f64>,
    pub operation_ms_p90: Option<f64>,
    pub commit_ms_p50: Option<f64>,
    pub commit_ms_p90: Option<f64>,
    pub commit_observed_calls: u64,
    pub lock_wait_observed_calls: u64,
    pub operation_observed_calls: u64,
    #[serde(skip)]
    groups: std::collections::BTreeSet<String>,
    #[serde(skip)]
    lock_timings: Vec<f64>,
    #[serde(skip)]
    operation_timings: Vec<f64>,
    #[serde(skip)]
    commit_timings: Vec<f64>,
    #[serde(skip)]
    timings: Vec<f64>,
}
impl Summary {
    fn add(&mut self, e: &Event) {
        *self
            .purposes
            .entry(e.purpose.unwrap_or(Purpose::Unlabelled))
            .or_default() += 1;
        if let Some(group) = &e.execution_group_id {
            self.grouped_calls += 1;
            self.groups.insert(group.clone());
        }
        *self
            .protocols
            .entry(e.protocol.clone().unwrap_or_else(|| "unknown".into()))
            .or_default() += 1;
        for (value, rows) in [
            (e.lock_wait_ms, &mut self.lock_timings),
            (e.operation_ms, &mut self.operation_timings),
            (e.commit_ms, &mut self.commit_timings),
        ] {
            if let Some(ms) = value.filter(|n| n.is_finite() && *n >= 0.0) {
                rows.push(ms);
            }
        }
        self.observed_calls += 1;
        self.failures += u64::from(!e.success);
        self.retries += u64::from(e.retry);
        self.handler_ms_total += e.handler_ms;
        self.timings.push(e.handler_ms);
        *self.commands.entry(e.command.clone()).or_default() += 1;
        *self
            .service_versions
            .entry(
                e.service_version
                    .clone()
                    .unwrap_or_else(|| "unknown".into()),
            )
            .or_default() += 1;
        if let Some(code) = &e.error_code {
            *self.error_codes.entry(code.clone()).or_default() += 1;
        }
        if !e.success && e.error_code.as_deref() == Some("validation") {
            *self
                .validation_reasons
                .entry(
                    e.validation_reason
                        .unwrap_or(ValidationReason::Unclassified),
                )
                .or_default() += 1;
        }
        if matches!(e.command.as_str(), "route" | "start") {
            *self
                .route_results
                .entry(if e.success {
                    e.route_result.unwrap_or(RouteResult::Unknown)
                } else {
                    RouteResult::Unknown
                })
                .or_default() += 1;
        }
        if let Some(n) = e.returned_characters {
            *self.returned_characters.get_or_insert(0) += n;
            self.returned_character_observed_calls += 1;
        }
        if let Some(n) = e.handoff_characters {
            *self.handoff_characters.get_or_insert(0) += n;
            self.handoff_character_observed_calls += 1;
        }
    }
    fn finish(&mut self) {
        fn quantiles(rows: &mut [f64]) -> (Option<f64>, Option<f64>) {
            rows.sort_by(f64::total_cmp);
            let n = rows.len();
            if n == 0 {
                (None, None)
            } else {
                (
                    Some((rows[(n - 1) / 2] + rows[n / 2]) / 2.0),
                    Some(rows[(9 * n).div_ceil(10) - 1]),
                )
            }
        }
        (self.lock_wait_ms_p50, self.lock_wait_ms_p90) = quantiles(&mut self.lock_timings);
        (self.operation_ms_p50, self.operation_ms_p90) = quantiles(&mut self.operation_timings);
        (self.commit_ms_p50, self.commit_ms_p90) = quantiles(&mut self.commit_timings);
        self.commit_observed_calls = self.commit_timings.len() as u64;
        self.lock_wait_observed_calls = self.lock_timings.len() as u64;
        self.operation_observed_calls = self.operation_timings.len() as u64;
        self.execution_groups = self.groups.len();
        self.timings.sort_by(f64::total_cmp);
        let n = self.timings.len();
        if n > 0 {
            self.handler_ms_p50 = Some((self.timings[(n - 1) / 2] + self.timings[n / 2]) / 2.0);
            self.handler_ms_p90 = Some(self.timings[(9 * n).div_ceil(10) - 1]);
        }
    }
}
pub struct Ledger {
    directory: PathBuf,
    pub started: Instant,
    dropped: AtomicU64,
    generation: AtomicU64,
    cache: Mutex<BTreeMap<String, (Instant, u64, Value)>>,
}
impl Ledger {
    pub fn new(root: &Path) -> Self {
        Self {
            directory: root.join(".runtime/metrics"),
            started: Instant::now(),
            dropped: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            cache: Mutex::new(BTreeMap::new()),
        }
    }
    pub fn record(&self, event: &Event) {
        if event.project.as_deref() == Some("daily") {
            return;
        }
        if !event.valid() || self.append(event).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        // A report racing with append cannot cache an older snapshot as current.
        self.generation.fetch_add(1, Ordering::Release);
    }
    // A tenant's .runtime or metrics directory must not alias another ledger.
    fn check_directory(&self) -> std::io::Result<()> {
        for dir in self.directory.ancestors().take(2) {
            match fs::symlink_metadata(dir) {
                Ok(m) if !m.is_dir() => return Err(std::io::ErrorKind::InvalidInput.into()),
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => (),
            }
        }
        Ok(())
    }
    fn append(&self, e: &Event) -> std::io::Result<()> {
        self.check_directory()?;
        fs::create_dir_all(&self.directory)?;
        let path = self
            .directory
            .join(format!("{}.jsonl", e.timestamp.format("%Y-%m-%d")));
        if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true).read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path)?;
        file.try_lock_exclusive()?;
        if file.metadata()?.len() >= MAX_DAY_BYTES {
            return Err(std::io::ErrorKind::FileTooLarge.into());
        }
        let mut line = serde_json::to_vec(e)?;
        line.push(b'\n');
        if line.len() as u64 > MAX_EVENT_BYTES {
            return Err(std::io::ErrorKind::FileTooLarge.into());
        }
        file.write_all(&line)
    }
    // Both admin pages and aggregate reports read the same typed, bounded daily files.
    // No Store lock, no directory scan, and no shared file lock that could drop appends.
    fn scan_day(
        &self,
        date: chrono::NaiveDate,
        coverage: &mut Coverage,
        mut visit: impl FnMut(usize, Event),
    ) {
        let path = self.directory.join(format!("{date}.jsonl"));
        let file = match self.check_directory().and_then(|_| {
            let m = fs::symlink_metadata(&path)?;
            if !m.is_file() || m.len() > MAX_DAY_BYTES + MAX_EVENT_BYTES {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            fs::File::open(path)
        }) {
            Ok(file) => file,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => {
                coverage.unreadable_files += 1;
                return;
            }
        };
        let reader = BufReader::new(file.take(MAX_DAY_BYTES + MAX_EVENT_BYTES));
        for (index, line) in reader.split(b'\n').enumerate() {
            let Ok(bytes) = line else {
                coverage.unreadable_files += 1;
                break;
            };
            let event = (bytes.len() as u64 <= MAX_EVENT_BYTES)
                .then(|| serde_json::from_slice::<Event>(&bytes).ok())
                .flatten();
            let Some(event) = event.filter(|e| e.timestamp.date_naive() == date && e.valid())
            else {
                coverage.malformed_events += 1;
                continue;
            };
            if event.project.as_deref() != Some("daily") {
                visit(index, event);
            }
        }
    }
    pub fn report(
        &self,
        days: u32,
        namespace: Option<&str>,
        project: Option<&str>,
        now: DateTime<Utc>,
    ) -> Value {
        self.report_filtered(days, namespace, project, None, now)
    }
    pub fn report_filtered(
        &self,
        days: u32,
        namespace: Option<&str>,
        project: Option<&str>,
        purpose: Option<Purpose>,
        now: DateTime<Utc>,
    ) -> Value {
        let cache_key = serde_json::to_string(&(days, namespace, project, purpose))
            .expect("serializable cache key");
        let generation = self.generation.load(Ordering::Acquire);
        if let Ok(cache) = self.cache.lock()
            && let Some((time, _, r)) = cache.get(&cache_key).filter(|(t, g, r)| {
                let sample = r["sample_at"]
                    .as_str()
                    .and_then(|s| s.parse::<DateTime<Utc>>().ok());
                *g == generation
                    && t.elapsed().as_secs() < 30
                    && sample.is_some_and(|s| now >= s && now - s < Duration::seconds(30))
            })
        {
            let mut result = r.clone();
            result["cache_hit"] = json!(true);
            result["cache_age_seconds"] = json!(time.elapsed().as_secs());
            return result;
        }
        let cutoff = now - Duration::days(i64::from(days));
        let mut all = Summary::default();
        let mut groups = BTreeMap::<String, Summary>::new();
        let mut commands = BTreeMap::<String, Summary>::new();
        let mut purposes = BTreeMap::<Purpose, Summary>::new();
        let mut coverage = Coverage::default();
        let mut first: Option<DateTime<Utc>> = None;
        // Enumerate only the requested dates; no historical directory scan on business calls.
        for day in 0..=days {
            let date = (now - Duration::days(i64::from(day))).date_naive();
            self.scan_day(date, &mut coverage, |_, event| {
                if event.timestamp < cutoff
                    || event.timestamp > now
                    || namespace.is_some_and(|n| n != event.namespace)
                    || project.is_some_and(|p| event.project.as_deref() != Some(p))
                    || purpose.is_some_and(|p| event.purpose.unwrap_or(Purpose::Unlabelled) != p)
                {
                    return;
                }
                first = Some(first.map_or(event.timestamp, |old| old.min(event.timestamp)));
                groups
                    .entry(event.namespace.clone())
                    .or_default()
                    .add(&event);
                commands
                    .entry(event.command.clone())
                    .or_default()
                    .add(&event);
                purposes
                    .entry(event.purpose.unwrap_or(Purpose::Unlabelled))
                    .or_default()
                    .add(&event);
                all.add(&event);
            });
        }
        all.finish();
        for s in commands.values_mut() {
            s.finish();
        }
        for s in purposes.values_mut() {
            s.finish();
        }
        let groups: Vec<_> = groups
            .into_iter()
            .map(|(id, mut s)| {
                s.finish();
                json!({"id":id,"metrics":s})
            })
            .collect();
        coverage.dropped_events_this_process = self.dropped.load(Ordering::Relaxed);
        let result = json!({"sample_at":now,"cache_hit":false,"cache_age_seconds":0,"command_metrics":commands,"purpose_metrics":purposes,"purpose_filter":purpose,"purpose_scope":"新调用优先使用显式用途，否则按操作自动分类；历史缺失保持未标注。分类不代表实际使用效果。","metrics":all,"namespaces":groups,"window_days":days,"observed_since":first,"window_start":cutoff,"coverage_scope":"全局采集健康；无法归属空间的损坏记录与进程丢弃不按空间拆分。","coverage":coverage,"metrics_scope":"仅成功采集且进入业务处理器的调用；服务业务处理耗时含锁等待、逻辑与提交，不含鉴权/解析、执行队列等待、采集追加、模型思考、客户端启动及网络往返；鉴权/解析失败和health/stats/daily不采集。历史不会从旧日志补算。管理文档保存另计maintenance；诊断预览与统计查询不采集。","net_benefit":"尚未测量"});
        if let Ok(mut cache) = self.cache.lock() {
            if cache.len() >= 32 {
                cache.clear();
            }
            cache.insert(cache_key, (Instant::now(), generation, result.clone()));
        }
        result
    }
}

impl Ledger {
    /// Explicit offline maintenance. The server command holds the Store writer lock.
    pub fn retention(&self, apply: bool, now: DateTime<Utc>) -> std::io::Result<Value> {
        self.check_directory()?;
        let cutoff = (now - Duration::days(90)).date_naive();
        let mut expired = Vec::new();
        let entries = match fs::read_dir(&self.directory) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({"expired_files":0,"deleted_files":0,"apply":apply}));
            }
            Err(e) => return Err(e),
        };
        for entry in entries {
            let e = entry?;
            if !e.file_type()?.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if let Some(stem) = name.strip_suffix(".jsonl")
                && chrono::NaiveDate::parse_from_str(stem, "%Y-%m-%d").is_ok_and(|d| d < cutoff)
            {
                expired.push(e.path());
            }
        }
        let mut deleted = 0;
        if apply {
            for file in &expired {
                fs::remove_file(file)?;
                deleted += 1;
            }
        }
        Ok(
            json!({"expired_files":expired.len(),"deleted_files":deleted,"apply":apply,"retention_days":90}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(now: DateTime<Utc>, ms: f64, ns: &str) -> Event {
        Event {
            agent_id: None,
            purpose: None,
            purpose_auto: None,
            detail: None,
            event_id: Some(uuid::Uuid::new_v4().to_string()),
            service_version: Some(env!("CARGO_PKG_VERSION").into()),
            protocol: Some("v1".into()),
            execution_group_id: None,
            lock_wait_ms: None,
            operation_ms: None,
            commit_ms: None,
            timestamp: now,
            namespace: ns.into(),
            command: "route".into(),
            project: Some("demo".into()),
            handler_ms: ms,
            success: true,
            retry: false,
            error_code: None,
            validation_reason: None,
            route_result: None,
            returned_characters: None,
            handoff_characters: None,
        }
    }
    #[test]
    fn calls_use_a_stable_window_and_tie_breaker_without_legacy_event_ids() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now: DateTime<Utc> = "2026-01-09T00:01:00Z".parse().unwrap();
        // Unordered appends, identical timestamps, UTC midnight and the inclusive cutoff.
        for (age, ms) in [
            (1, 2.),
            (10, 1.),
            (1, 3.),
            (90, 4.),
            (86_400, 5.),
            (86_401, 6.),
            (-1, 7.),
        ] {
            let mut row = event(now - Duration::seconds(age), ms, "shared");
            row.event_id = None;
            ledger.record(&row);
        }
        let page = |cursor: Option<&str>, at| {
            ledger.calls(
                serde_json::from_value(json!({
                    "cursor":cursor, "limit":2, "purpose":"unlabelled"
                }))
                .unwrap(),
                at,
            )
        };
        let times = |v: &Value| {
            v["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["handler_ms"].as_f64().unwrap())
                .collect::<Vec<_>>()
        };
        let first = page(None, now).unwrap();
        assert_eq!(times(&first), [3., 2.]);
        assert!(first["items"][0]["agent_id"].is_null());
        ledger.record(&event(now, 99., "shared"));
        let next = first["next_cursor"].as_str().unwrap();
        let second = page(Some(next), now + Duration::minutes(1)).unwrap();
        assert_eq!(second["sample_at"], first["sample_at"]);
        assert_eq!(times(&second), [1., 4.]);
        let last = page(second["next_cursor"].as_str(), now + Duration::minutes(2)).unwrap();
        assert_eq!(times(&last), [5.]);
        assert!(last["next_cursor"].is_null());
        assert_eq!(times(&page(None, now).unwrap()), [99., 3.]);
        assert!(page(Some(next), now + Duration::hours(2)).is_err());
        assert!(page(Some(next), now - Duration::seconds(1)).is_err());
        assert!(page(Some("0.0.0"), now).is_err());
    }

    #[test]
    fn calls_project_only_safe_fields_and_report_damaged_files() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now = Utc::now();
        let row = event(now, 3., "shared");
        let mut legacy = json!(row);
        legacy.as_object_mut().unwrap().remove("agent_id");
        legacy["scenario"] = json!("private-marker");
        legacy["error_message"] = json!("private-marker");
        let mut damaged = legacy.clone();
        damaged["error_code"] = json!("private-marker: full explanation");
        fs::create_dir_all(&ledger.directory).unwrap();
        fs::write(
            ledger.directory.join(format!("{}.jsonl", now.date_naive())),
            format!("{legacy}\n{damaged}\nbroken\n"),
        )
        .unwrap();
        fs::create_dir(
            ledger
                .directory
                .join(format!("{}.jsonl", (now - Duration::days(1)).date_naive())),
        )
        .unwrap();
        let log = ledger.calls(CallQuery::default(), now).unwrap();
        assert_eq!(log["items"].as_array().unwrap().len(), 1);
        assert!(log["items"][0]["agent_id"].is_null());
        assert!(!log.to_string().contains("private-marker"));
        assert_eq!(log["coverage"]["malformed_events"], 2);
        assert_eq!(log["coverage"]["unreadable_files"], 1);
        assert_eq!(
            ledger.report(1, None, None, now)["metrics"]["observed_calls"],
            1
        );
    }

    #[cfg(unix)]
    #[test]
    fn linked_runtime_directories_do_not_bridge_tenant_logs() {
        let temp = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let a = Ledger::new(&temp.path().join("a"));
        let b = Ledger::new(&temp.path().join("b"));
        a.record(&event(now, 1., "shared"));
        fs::create_dir(temp.path().join("b")).unwrap();
        std::os::unix::fs::symlink(
            temp.path().join("a/.runtime"),
            temp.path().join("b/.runtime"),
        )
        .unwrap();
        b.record(&event(now, 2., "shared"));
        let log = b.calls(CallQuery::default(), now).unwrap();
        assert_eq!(log["items"], json!([]));
        assert_eq!(log["coverage"]["dropped_events_this_process"], 1);
        assert!(b.retention(true, now).is_err());
        assert_eq!(
            a.calls(CallQuery::default(), now).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn windows_percentiles_unknowns_and_corruption_are_explicit() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now = Utc::now();
        for n in [10., 20., 30., 40.] {
            ledger.record(&event(now, n, "private"));
        }
        ledger.record(&event(now - Duration::days(8), 999., "private"));
        ledger.record(&event(now, 888., "other"));
        let path = ledger
            .directory
            .join(format!("{}.jsonl", now.format("%Y-%m-%d")));
        writeln!(
            OpenOptions::new().append(true).open(path).unwrap(),
            "broken"
        )
        .unwrap();
        let r = ledger.report(7, Some("private"), None, now);
        assert_eq!(r["metrics"]["observed_calls"], 4);
        assert_eq!(r["metrics"]["handler_ms_p50"], 25.0);
        assert_eq!(r["metrics"]["handler_ms_p90"], 40.0);
        assert_eq!(r["coverage"]["malformed_events"], 1);
        assert!(r["metrics"]["returned_characters"].is_null());
        assert_eq!(
            ledger.report(30, Some("private"), None, now)["metrics"]["observed_calls"],
            5
        );
        assert_eq!(
            ledger.report(7, Some("missing"), None, now)["metrics"]["observed_calls"],
            0
        );
    }
    #[test]
    fn telemetry_failures_do_not_panic_and_lock_contention_is_not_waited_on() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now = Utc::now();
        ledger.record(&event(now, 1., "shared"));
        let file = OpenOptions::new()
            .append(true)
            .open(
                ledger
                    .directory
                    .join(format!("{}.jsonl", now.format("%Y-%m-%d"))),
            )
            .unwrap();
        file.lock_exclusive().unwrap();
        let t = Instant::now();
        ledger.record(&event(now, 2., "shared"));
        assert!(t.elapsed().as_secs_f64() < 1.0);
        assert_eq!(ledger.dropped.load(Ordering::Relaxed), 1);
        drop(file);
        let broken = temp.path().join("broken");
        fs::create_dir_all(broken.join(".runtime")).unwrap();
        fs::write(broken.join(".runtime/metrics"), "not a directory").unwrap();
        let ledger = Ledger::new(&broken);
        ledger.record(&event(now, 3., "shared"));
        assert_eq!(ledger.dropped.load(Ordering::Relaxed), 1);
    }
    #[test]
    fn legacy_stage_samples_remain_unknown_and_cache_respects_time_and_append() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now = Utc::now();
        let mut legacy = serde_json::to_value(event(now, 10.0, "shared")).unwrap();
        for field in [
            "protocol",
            "execution_group_id",
            "lock_wait_ms",
            "operation_ms",
            "commit_ms",
        ] {
            legacy.as_object_mut().unwrap().remove(field);
        }
        ledger.record(&serde_json::from_value(legacy).unwrap());
        let first = ledger.report(7, None, None, now);
        assert_eq!(first["metrics"]["protocols"]["unknown"], 1);
        assert!(first["metrics"]["commit_ms_p50"].is_null());
        assert_eq!(first["metrics"]["commit_observed_calls"], 0);
        assert_eq!(ledger.report(7, None, None, now)["cache_hit"], true);
        let later = ledger.report(7, None, None, now + Duration::days(8));
        assert_eq!(later["cache_hit"], false);
        assert_eq!(later["metrics"]["observed_calls"], 0);
        assert_eq!(ledger.report(7, None, None, now)["cache_hit"], false);
        let mut measured = event(now, 20.0, "shared");
        measured.lock_wait_ms = Some(2.0);
        measured.operation_ms = Some(5.0);
        measured.commit_ms = Some(13.0);
        ledger.record(&measured);
        let updated = ledger.report(7, None, None, now);
        assert_eq!(updated["cache_hit"], false);
        assert_eq!(updated["metrics"]["observed_calls"], 2);
        assert_eq!(updated["metrics"]["lock_wait_observed_calls"], 1);
        assert_eq!(updated["metrics"]["operation_observed_calls"], 1);
        assert_eq!(updated["metrics"]["commit_ms_p50"], 13.0);
    }
    #[test]
    fn retention_is_explicit_and_preserves_current_and_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let now = Utc::now();
        ledger.record(&event(now, 1., "shared"));
        let old = ledger.directory.join(format!(
            "{}.jsonl",
            (now - Duration::days(100)).format("%Y-%m-%d")
        ));
        fs::write(&old, "old").unwrap();
        fs::write(ledger.directory.join("notes.txt"), "keep").unwrap();
        assert_eq!(ledger.retention(false, now).unwrap()["expired_files"], 1);
        assert!(old.exists());
        assert_eq!(ledger.retention(true, now).unwrap()["deleted_files"], 1);
        assert!(!old.exists());
        assert!(ledger.directory.join("notes.txt").exists());
    }
    #[test]
    #[ignore = "manual local append-only cost baseline; not a task performance test"]
    fn append_cost_baseline() {
        let temp = tempfile::tempdir().unwrap();
        let ledger = Ledger::new(temp.path());
        let sample = event(Utc::now(), 1., "shared");
        let n = 1000;
        let start = Instant::now();
        for _ in 0..n {
            std::hint::black_box(&sample);
        }
        let off = start.elapsed().as_secs_f64() * 1000.0;
        let start = Instant::now();
        for _ in 0..n {
            ledger.record(&sample);
        }
        let on = start.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(ledger.dropped.load(Ordering::Relaxed), 0);
        println!(
            "{{\"samples\":{n},\"collection_off_ms\":{off},\"collection_on_ms\":{on},\"append_ms_per_call\":{},\"scope\":\"local cached filesystem append, debug build; excludes business handler, network and process startup\"}}",
            (on - off) / f64::from(n)
        );
    }
}
