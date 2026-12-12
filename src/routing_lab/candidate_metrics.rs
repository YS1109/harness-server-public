use crate::{document, routing_eval};
use serde::Serialize;
use serde_json::{Value, json};

const DISPLAY_LIMIT: usize = 3;

/// One accumulator per strategy. Observe each successful, dependency-checked case
/// on the first evaluation pass.
#[derive(Default, Serialize)]
pub(super) struct CandidateMetrics {
    positive_candidate_denominator: usize,
    positive_cases_with_displayed_candidates: usize,
    positive_top1_hits: usize,
    positive_top3_hits: usize,
    positive_displayed_candidate_title_summary_characters: usize,
    negative_candidate_denominator: usize,
    negative_cases_with_displayed_candidates: usize,
    negative_displayed_candidate_title_summary_characters: usize,
}

#[derive(Serialize)]
struct DisplayedCandidate<'a> {
    topic_id: &'a str,
    namespace: &'a str,
}

impl<'a> DisplayedCandidate<'a> {
    fn from_result(candidate: &'a Value) -> Option<Self> {
        let topic_id = candidate["topic_id"].as_str()?;
        let namespace = candidate["namespace"].as_str()?;
        document::slug(topic_id).ok()?;
        document::slug(namespace).ok()?;
        Some(Self {
            topic_id,
            namespace,
        })
    }
}

fn contains_topic_reference(references: &Value) -> bool {
    references.as_array().into_iter().flatten().any(|source| {
        source["path"]
            .as_str()
            .is_some_and(|path| document::path_kind(path).ok() == Some("project_topic"))
    })
}

impl CandidateMetrics {
    pub(super) fn observe(&mut self, case: &routing_eval::Case, result: &Value) -> Value {
        let displayed = result["topic_candidates"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        let displayed = &displayed[..displayed.len().min(DISPLAY_LIMIT)];
        let displayed_candidates: Vec<_> = displayed
            .iter()
            .filter_map(DisplayedCandidate::from_result)
            .collect();
        let title_summary_characters: usize = displayed
            .iter()
            .flat_map(|candidate| [candidate["title"].as_str(), candidate["summary"].as_str()])
            .flatten()
            .map(|text| text.chars().count())
            .sum();

        let project_entry = result["project_memory"]
            .as_str()
            .or_else(|| result["project_memory"]["path"].as_str());
        let expected_topic = case
            .expected_topic
            .as_str()
            .filter(|topic| document::slug(topic).is_ok());
        let exclusion_reason = if result["mode"] != "LOAD" {
            Some("route_unavailable")
        } else if project_entry.is_none_or(str::is_empty) {
            Some("no_project_entry")
        } else if case.topic.as_deref().is_some_and(|topic| !topic.is_empty()) {
            Some("explicit_topic")
        } else if result["project_topics"]
            .as_array()
            .is_some_and(|topics| !topics.is_empty())
            || contains_topic_reference(&result["memory_sources"])
            || contains_topic_reference(&result["content"])
        {
            Some("selected_or_loaded_topic")
        } else if !case.expected_topic.is_null() && expected_topic.is_none() {
            Some("invalid_expected_topic")
        } else if displayed_candidates.len() != displayed.len() {
            // An invalid identity must not promote a later candidate to first place.
            Some("invalid_candidate_identity")
        } else {
            None
        };

        let with_candidates = usize::from(!displayed_candidates.is_empty());
        let (denominator, top1_hit, top3_hit) = match (exclusion_reason, expected_topic) {
            (Some(_), _) => (None, None, None),
            (None, Some(expected_topic)) => {
                let matches_expected = |candidate: &DisplayedCandidate<'_>| {
                    candidate.topic_id == expected_topic
                        && case
                            .expected_namespace
                            .as_deref()
                            .is_none_or(|namespace| candidate.namespace == namespace)
                };
                let top1 = displayed_candidates.first().is_some_and(matches_expected);
                let top3 = displayed_candidates.iter().any(matches_expected);
                self.positive_candidate_denominator += 1;
                self.positive_cases_with_displayed_candidates += with_candidates;
                self.positive_top1_hits += usize::from(top1);
                self.positive_top3_hits += usize::from(top3);
                self.positive_displayed_candidate_title_summary_characters +=
                    title_summary_characters;
                (Some("positive"), Some(top1), Some(top3))
            }
            (None, None) => {
                self.negative_candidate_denominator += 1;
                self.negative_cases_with_displayed_candidates += with_candidates;
                self.negative_displayed_candidate_title_summary_characters +=
                    title_summary_characters;
                (Some("negative"), None, None)
            }
        };

        json!({
            "displayed_candidates": displayed_candidates,
            "displayed_candidate_count": displayed.len(),
            "displayed_candidate_title_summary_characters": title_summary_characters,
            "candidate_denominator": denominator,
            "positive_top1_hit": top1_hit,
            "positive_top3_hit": top3_hit,
            "exclusion_reason": exclusion_reason,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn case(expected_topic: Value, expected_namespace: Option<&str>) -> routing_eval::Case {
        routing_eval::Case {
            id: "synthetic".into(),
            project: "demo".into(),
            query: "synthetic query".into(),
            expected_topic,
            expected_namespace: expected_namespace.map(str::to_owned),
            topic: None,
            required_topics: vec![],
        }
    }

    fn route(candidates: Value) -> Value {
        json!({
            "mode": "LOAD",
            "project_memory": {"path": "memory/project/demo.md", "namespace": "shared"},
            "project_topics": [],
            "memory_sources": [
                {"path": "memory/project/demo.md", "namespace": "shared"},
                {"path": "memory/process/demo.md", "namespace": "shared"},
            ],
            "content": [{"path": "memory/project/demo.md", "content": "synthetic body"}],
            "topic_candidates": candidates,
        })
    }

    fn candidate(topic_id: &str, namespace: &str, title: &str, summary: &str) -> Value {
        json!({
            "topic_id": topic_id, "namespace": namespace,
            "title": title, "summary": summary,
            "path": format!("memory/project/demo/{topic_id}.md"),
        })
    }

    #[test]
    fn reports_only_displayed_identities_in_order_and_counts_unicode_scalar_values() {
        let mut metrics = CandidateMetrics::default();
        let result = route(json!([
            candidate("target", "shared", "题🚀", "e\u{301}"),
            candidate("other", "device", "B", "答"),
            candidate("target", "device", "三", ""),
            candidate("target", "third", "outside", "the limit"),
        ]));
        let report = metrics.observe(&case(json!("target"), Some("device")), &result);
        assert_eq!(
            report,
            json!({
                "displayed_candidates": [
                    {"topic_id": "target", "namespace": "shared"},
                    {"topic_id": "other", "namespace": "device"},
                    {"topic_id": "target", "namespace": "device"},
                ],
                "displayed_candidate_count": 3,
                "displayed_candidate_title_summary_characters": 7,
                "candidate_denominator": "positive",
                "positive_top1_hit": false,
                "positive_top3_hit": true,
                "exclusion_reason": null,
            })
        );
        let fourth = metrics.observe(&case(json!("target"), Some("third")), &result);
        assert_eq!(fourth["positive_top3_hit"], false);
        let any_origin = metrics.observe(&case(json!("target"), None), &result);
        assert_eq!(any_origin["positive_top1_hit"], true);
    }

    #[test]
    fn counts_empty_positive_and_negative_cases_and_ignores_diagnostics() {
        let mut metrics = CandidateMetrics::default();
        let mut empty = route(json!([]));
        empty["project_memory"] = json!("memory/project/demo.md");
        empty["lab_diagnostic"] = json!({"candidates": [candidate("target", "shared", "x", "y")]});
        let positive = metrics.observe(&case(json!("target"), None), &empty);
        assert_eq!(positive["candidate_denominator"], "positive");
        assert_eq!(positive["positive_top1_hit"], false);
        assert_eq!(positive["positive_top3_hit"], false);
        assert_eq!(positive["displayed_candidate_count"], 0);

        let negative = case(Value::Null, None);
        metrics.observe(&negative, &empty);
        let displayed = route(json!([candidate("target", "shared", "甲", "🚀")]));
        let report = metrics.observe(&negative, &displayed);
        assert_eq!(report["candidate_denominator"], "negative");
        assert_eq!(report["positive_top1_hit"], Value::Null);
        assert_eq!(report["positive_top3_hit"], Value::Null);
        metrics.observe(&case(json!("target"), Some("shared")), &displayed);

        assert_eq!(
            json!(metrics),
            json!({
                "positive_candidate_denominator": 2,
                "positive_cases_with_displayed_candidates": 1,
                "positive_top1_hits": 1,
                "positive_top3_hits": 1,
                "positive_displayed_candidate_title_summary_characters": 2,
                "negative_candidate_denominator": 2,
                "negative_cases_with_displayed_candidates": 1,
                "negative_displayed_candidate_title_summary_characters": 2,
            })
        );
    }

    #[test]
    fn excludes_explicit_selected_loaded_and_unavailable_cases() {
        let mut metrics = CandidateMetrics::default();
        let positive = case(json!("target"), Some("shared"));
        let negative = case(Value::Null, None);
        let mut explicit = case(json!("target"), None);
        explicit.topic = Some("target".into());
        let displayed = route(json!([candidate("target", "shared", "甲", "乙")]));
        let mut no_project = displayed.clone();
        no_project["project_memory"] = Value::Null;
        let mut selected = displayed.clone();
        selected["project_topics"] = json!(["memory/project/demo/target.md"]);
        let mut referenced = displayed.clone();
        referenced["memory_sources"] =
            json!([{"path": "memory/project/demo/target.md", "namespace": "device"}]);
        let mut loaded = displayed.clone();
        loaded["content"] =
            json!([{"path": "memory/project/demo/target.md", "content": "synthetic body"}]);
        let mut unavailable = displayed.clone();
        unavailable["mode"] = json!("SKIP");

        for (case, result, reason) in [
            (&explicit, &displayed, "explicit_topic"),
            (&positive, &no_project, "no_project_entry"),
            (&negative, &selected, "selected_or_loaded_topic"),
            (&positive, &referenced, "selected_or_loaded_topic"),
            (&negative, &loaded, "selected_or_loaded_topic"),
            (&positive, &unavailable, "route_unavailable"),
            (&negative, &Value::Null, "route_unavailable"),
        ] {
            let report = metrics.observe(case, result);
            assert_eq!(report["exclusion_reason"], reason);
            assert_eq!(report["candidate_denominator"], Value::Null);
            assert_eq!(report["positive_top1_hit"], Value::Null);
            assert_eq!(report["positive_top3_hit"], Value::Null);
        }
        assert_eq!(json!(metrics), json!(CandidateMetrics::default()));
    }

    #[test]
    fn malformed_identity_cannot_leak_a_path_or_promote_a_later_candidate() {
        let mut metrics = CandidateMetrics::default();
        let result = route(json!([
            candidate("bad", "/private/synthetic-path", "", ""),
            candidate("target", "shared", "", ""),
        ]));
        let report = metrics.observe(&case(json!("target"), None), &result);
        assert_eq!(report["candidate_denominator"], Value::Null);
        assert_eq!(report["positive_top1_hit"], Value::Null);
        assert_eq!(report["exclusion_reason"], "invalid_candidate_identity");
        assert_eq!(
            report["displayed_candidates"],
            json!([{"topic_id": "target", "namespace": "shared"}])
        );
        assert_eq!(json!(metrics), json!(CandidateMetrics::default()));
    }
}
