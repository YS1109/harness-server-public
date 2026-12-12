#![cfg(feature = "routing-lab")]

use harness_server::{
    document::{self, Documents},
    routing_lab::{Options, compare},
};
use serde_json::{Value, json};
use std::process::Command;

fn card(kind: &str, id: &str, extra: Value, body: &str) -> String {
    let mut meta = json!({"schema_version":1,"memory_type":kind,"status":"ACTIVE",
        "title":id,"verified_at":"unknown"});
    meta[if kind == "project" {
        "project_id"
    } else {
        "topic_id"
    }] = json!(id);
    for (key, value) in extra.as_object().unwrap() {
        meta[key] = value.clone();
    }
    document::render(meta.as_object().unwrap(), body).unwrap()
}
fn fixtures() -> Documents {
    let mut docs = Documents::new();
    for id in ["demo", "other"] {
        docs.insert(
            format!("memory/project/{id}.md"),
            card("project", id, json!({}), "# Project"),
        );
    }
    for (project, id, triggers, body) in [
        (
            "demo",
            "rules",
            json!(["规则"]),
            "# Details\n\nneedleword 漆膜校准",
        ),
        ("demo", "rival", json!(["竞争"]), "# Another topic"),
        (
            "other",
            "foreign",
            json!(["外部"]),
            "# Separate project\n\nforeignword",
        ),
    ] {
        docs.insert(
            format!("memory/project/{project}/{id}.md"),
            card(
                "project_topic",
                id,
                json!({"project_id":project,"summary":"Fixture",
                "triggers":triggers}),
                body,
            ),
        );
    }
    docs
}
fn options() -> Options {
    Options {
        iterations: 1,
        ..Options::default()
    }
}
fn suite() -> Value {
    json!({"version":"lab-contract-v1","cases":[
        {"id":"body","project":"demo","query":"needleword","expected_topic":"rules"},
        {"id":"wrong","project":"demo","query":"needleword","expected_topic":"rival"},
        {"id":"metadata","project":"demo","query":"规则","expected_topic":"rules"},
        {"id":"negative","project":"demo","query":"天文望远镜","expected_topic":null},
        {"id":"negation","project":"demo","query":"不要修改规则","expected_topic":null},
        {"id":"background","project":"demo","query":"needleword只是背景","expected_topic":null},
        {"id":"isolation","project":"demo","query":"foreignword","expected_topic":null},
        {"id":"missing-dependency","project":"demo","query":"规则","expected_topic":"absent"},
        {"id":"missing-project","project":"absent","query":"规则","expected_topic":null}
    ]})
}
fn row<'a>(report: &'a Value, strategy: &str, id: &str) -> &'a Value {
    report["strategies"][strategy]["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == id)
        .unwrap()
}

#[test]
fn data_guard_defers_only_exclusive_data_requests_in_the_neighbor_suite() {
    let docs: Documents = serde_json::from_str(include_str!(
        "../examples/routing-lab/data-guard-corpus.json"
    ))
    .unwrap();
    let cases: Value = serde_json::from_str(include_str!(
        "../examples/routing-lab/data-guard-suite.json"
    ))
    .unwrap();
    let report = compare(&docs, &["shared".into(), "bench".into()], &cases, options()).unwrap();
    let rules = &report["strategies"]["rules"];
    let guard = &report["strategies"]["rules_data_guard"];
    for strategy in [rules, guard] {
        assert_eq!(strategy["summary"]["positive_evaluated"], 14);
        assert_eq!(strategy["summary"]["positive_correct"], 14);
        assert_eq!(strategy["summary"]["negative_evaluated"], 12);
        assert_eq!(strategy["summary"]["unavailable"], 0);
        assert_eq!(strategy["measurements"]["route_errors"], 0);
    }
    assert_eq!(rules["summary"]["false_selections"], 8);
    assert_eq!(guard["summary"]["false_selections"], 0);
    assert_eq!(
        guard["candidate_metrics"]["negative_candidate_denominator"],
        12
    );
    let first_pass = &guard["measurements"]["first_pass_cases"];
    assert_eq!(
        first_pass["another-origin"]["candidate_page"]["displayed_candidates"][0],
        json!({"topic_id":"items","namespace":"bench"})
    );
    assert_eq!(first_pass["tie"]["route_outcome"], "ambiguous");

    let scoped = compare(&docs, &["shared".into()], &cases, options()).unwrap();
    for id in ["explicit", "another-origin"] {
        assert_eq!(
            row(&scoped, "rules_data_guard", id)["status"],
            "unavailable"
        );
    }
    let scoped_pass = &scoped["strategies"]["rules_data_guard"]["measurements"]["first_pass_cases"];
    assert_eq!(
        scoped_pass["inventory"]["candidate_page"]["displayed_candidates"],
        json!([
            {"topic_id":"items","namespace":"shared"},
            {"topic_id":"rows","namespace":"shared"}
        ])
    );
}

#[test]
fn comparison_recalls_body_terms_with_honest_denominators_and_no_source_changes() {
    let docs = fixtures();
    let before = docs.clone();
    let report = compare(&docs, &["shared".into()], &suite(), options()).unwrap();
    assert_eq!(docs, before);
    assert_eq!(report["index"]["topics"], 3);
    assert_eq!(
        report["strategies"]["rules"]["summary"]["positive_correct"],
        1
    );
    assert_eq!(report["strategies"]["rules"]["summary"]["missed"], 2);
    for engine in ["bm25", "rules_bm25"] {
        let summary = &report["strategies"][engine]["summary"];
        assert_eq!(summary["positive_correct"], 2);
        assert_eq!(summary["positive_evaluated"], 3);
        assert_eq!(summary["missed"], 0);
        assert_eq!(summary["negative_evaluated"], 4);
        assert_eq!(summary["false_selections"], 0);
        assert_eq!(summary["unavailable"], 2);
        assert_eq!(row(&report, engine, "wrong")["status"], "incorrect");
        assert_eq!(
            row(&report, engine, "isolation")["actual_topic"],
            Value::Null
        );
    }
    let output = report.to_string();
    assert!(!output.contains("needleword"));
    assert!(!output.contains("漆膜校准"));
    assert!(!output.contains("# Project"));
    assert_eq!(report["measurement_scope"]["net_benefit"], "尚未测量");
    assert!(report["index"]["build_ms"].as_f64().unwrap() >= 0.0);
    let mut changed = docs.clone();
    changed.insert(
        "memory/project/other/foreign.md".into(),
        card(
            "project_topic",
            "foreign",
            json!({"project_id":"other","summary":"Fixture",
            "triggers":["外部"]}),
            &"needleword ".repeat(100),
        ),
    );
    let other = compare(&changed, &["shared".into()], &suite(), options()).unwrap();
    assert_eq!(
        report["strategies"]["bm25"]["measurements"]["first_pass_cases"]["body"]["bm25"],
        other["strategies"]["bm25"]["measurements"]["first_pass_cases"]["body"]["bm25"],
        "Another project's term frequencies must not affect this project's BM25 scores"
    );
}

#[test]
fn scopes_and_project_idf_are_isolated_and_archived_topics_are_excluded() {
    let mut docs = fixtures();
    docs.insert(
        "memory/project/demo/old.md".into(),
        card(
            "project_topic",
            "old",
            json!({"project_id":"demo","summary":"Old",
            "triggers":["archiveword"],"status":"ARCHIVED"}),
            "archiveword",
        ),
    );
    for (path, content) in fixtures() {
        docs.insert(format!("namespaces/private/{path}"), content);
    }
    let cases = json!({"version":"scope-v1","cases":[
        {"id":"hidden","project":"demo","query":"needleword","expected_topic":"rules","expected_namespace":"private"},
        {"id":"archived","project":"demo","query":"archiveword","expected_topic":null},
        {"id":"chinese","project":"demo","query":"漆膜校准","expected_topic":"rules"}
    ]});
    let before = compare(&docs, &["shared".into()], &cases, options()).unwrap();
    assert_eq!(before["index"]["topics"], 3);
    for strategy in ["rules", "bm25", "rules_bm25"] {
        assert_eq!(row(&before, strategy, "hidden")["status"], "unavailable");
        assert_eq!(row(&before, strategy, "archived")["status"], "correct");
    }
    assert_eq!(row(&before, "bm25", "chinese")["status"], "correct");
    // Out-of-scope content does not affect the snapshot fingerprint or ranking.
    docs.insert(
        "namespaces/private/memory/project/demo/rules.md".into(),
        "not even Markdown".into(),
    );
    let after = compare(&docs, &["shared".into()], &cases, options()).unwrap();
    for strategy in ["rules", "bm25", "rules_bm25"] {
        assert_eq!(
            before["strategies"][strategy]["snapshot_fingerprint"],
            after["strategies"][strategy]["snapshot_fingerprint"]
        );
        assert_eq!(
            before["strategies"][strategy]["cases"],
            after["strategies"][strategy]["cases"]
        );
    }
}

#[test]
fn ties_abstain_and_explicit_namespace_keeps_source_and_budget() {
    let mut docs = fixtures();
    for (path, content) in fixtures() {
        if path.contains("/demo") {
            docs.insert(format!("namespaces/device/{path}"), content);
        }
    }
    let cases = json!({"version":"ties-v1","cases":[
        {"id":"natural-tie","project":"demo","query":"needleword","expected_topic":null},
        {"id":"rule-tie","project":"demo","query":"规则","expected_topic":null},
        {"id":"explicit","project":"demo","query":"","topic":"rules","expected_topic":"rules","expected_namespace":"device"},
        {"id":"explicit-ambiguous","project":"demo","query":"","topic":"rules","expected_topic":"rules"}
    ]});
    let report = compare(
        &docs,
        &["shared".into(), "device".into()],
        &cases,
        options(),
    )
    .unwrap();
    for strategy in ["rules", "bm25", "rules_bm25"] {
        assert_eq!(
            row(&report, strategy, "natural-tie")["actual_topic"],
            Value::Null
        );
        assert_eq!(
            row(&report, strategy, "rule-tie")["actual_topic"],
            Value::Null
        );
        assert_eq!(
            row(&report, strategy, "explicit")["actual_namespace"],
            "device"
        );
        assert_eq!(
            row(&report, strategy, "explicit-ambiguous")["status"],
            "unavailable"
        );
        assert_eq!(
            report["strategies"][strategy]["measurements"]["route_errors"],
            1
        );
        // Three successful replies: project each time, and one explicit topic.
        let expected = 3 * docs["memory/project/demo.md"].chars().count()
            + docs["memory/project/demo/rules.md"].chars().count();
        assert_eq!(
            report["strategies"][strategy]["measurements"]["returned_characters"],
            expected
        );
    }
}

#[test]
fn deferred_candidates_are_not_loaded_hits_or_false_selections() {
    let mut docs = fixtures();
    for (path, content) in fixtures() {
        if path.contains("/demo") {
            docs.insert(
                format!("namespaces/device/{path}"),
                content.replace("needleword", "deviceword"),
            );
        }
    }
    let cases = json!({"version":"deferred-v1","cases":[
        {"id":"correct","project":"demo","query":"needleword zzzz","expected_topic":"rules","expected_namespace":"shared"},
        {"id":"other-origin","project":"demo","query":"needleword zzzz","expected_topic":"rules","expected_namespace":"device"},
        {"id":"same-score","project":"demo","query":"漆膜校准","expected_topic":"rules"},
        {"id":"empty-positive","project":"demo","query":"zzzz","expected_topic":"rules"},
        {"id":"negative-with","project":"demo","query":"needleword zzzz","expected_topic":null},
        {"id":"negative-without","project":"demo","query":"zzzz","expected_topic":null},
        {"id":"unavailable","project":"demo","query":"zzzz","expected_topic":"absent"}
    ]});
    let report = compare(
        &docs,
        &["shared".into(), "device".into()],
        &cases,
        Options {
            iterations: 2,
            min_coverage: 1.0,
            ..options()
        },
    )
    .unwrap();
    assert!(
        report["strategies"]["rules"]
            .get("deferred_bm25_candidates")
            .is_none()
    );
    for strategy in ["bm25", "rules_bm25"] {
        let result = &report["strategies"][strategy];
        assert_eq!(
            result["deferred_bm25_candidates"],
            json!({
                "positive_abstentions":4, "positive_unique_first_correct":1,
                "negative_abstentions":2, "negative_with_candidates":1
            })
        );
        assert_eq!(result["summary"]["missed"], 4);
        assert_eq!(result["summary"]["false_selections"], 0);
        assert_eq!(result["summary"]["unavailable"], 1);
    }
}

#[test]
fn repeated_timings_do_not_duplicate_quality_or_character_counts_and_empty_is_unknown() {
    let docs = fixtures();
    let once = compare(&docs, &["shared".into()], &suite(), options()).unwrap();
    let twice = compare(
        &docs,
        &["shared".into()],
        &suite(),
        Options {
            iterations: 2,
            ..options()
        },
    )
    .unwrap();
    for strategy in ["rules", "bm25", "rules_bm25", "rules_candidate_order"] {
        assert_eq!(
            once["strategies"][strategy]["summary"],
            twice["strategies"][strategy]["summary"]
        );
        assert_eq!(
            once["strategies"][strategy]["candidate_metrics"],
            twice["strategies"][strategy]["candidate_metrics"]
        );
        let a = &once["strategies"][strategy]["measurements"];
        let b = &twice["strategies"][strategy]["measurements"];
        assert_eq!(a["returned_characters"], b["returned_characters"]);
        assert_eq!(
            a["route_calls"].as_u64().unwrap() * 2,
            b["route_calls"].as_u64().unwrap()
        );
        assert!(b["route_ms_p90"].as_f64().unwrap() >= b["route_ms_p50"].as_f64().unwrap());
    }
    let missing = json!({"version":"none","cases":[
        {"id":"absent","project":"absent","query":"missing","expected_topic":"missing"}]});
    let none = compare(&Documents::new(), &["shared".into()], &missing, options()).unwrap();
    for strategy in ["rules", "bm25", "rules_bm25"] {
        assert!(none["strategies"][strategy]["summary"]["positive_accuracy"].is_null());
        assert!(none["strategies"][strategy]["measurements"]["route_ms_p50"].is_null());
        assert!(none["strategies"][strategy]["measurements"]["returned_characters"].is_null());
    }
}

#[test]
fn offline_cli_has_no_credentials_or_writes_and_requires_explicit_scope() {
    let temp = tempfile::tempdir().unwrap();
    let corpus = temp.path().join("corpus.json");
    let cases = temp.path().join("suite.json");
    let content = serde_json::to_vec(&fixtures()).unwrap();
    std::fs::write(&corpus, &content).unwrap();
    std::fs::write(&cases, serde_json::to_vec(&suite()).unwrap()).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_harness-routing-lab"))
        .args(["--corpus"])
        .arg(&corpus)
        .arg("--suite")
        .arg(&cases)
        .args(["--read-namespaces", "shared", "--iterations", "1"])
        .env("HARNESS_URL", "http://127.0.0.1:1")
        .env_remove("HARNESS_TOKEN")
        .current_dir(temp.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["experiment_version"], "tantivy-bm25-v3");
    assert_eq!(std::fs::read(&corpus).unwrap(), content);
    assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 2);
    assert!(
        !String::from_utf8_lossy(&output.stdout)
            .contains(&temp.path().to_string_lossy().to_string())
    );
    let missing_scope = Command::new(env!("CARGO_BIN_EXE_harness-routing-lab"))
        .arg("--corpus")
        .arg(&corpus)
        .arg("--suite")
        .arg(&cases)
        .output()
        .unwrap();
    assert!(!missing_scope.status.success());
}

#[test]
fn invalid_parameters_and_daily_are_rejected_before_indexing() {
    for opts in [
        Options {
            iterations: 0,
            ..options()
        },
        Options {
            min_coverage: f64::NAN,
            ..options()
        },
        Options {
            min_margin: 1.1,
            ..options()
        },
    ] {
        assert!(compare(&fixtures(), &["shared".into()], &suite(), opts).is_err());
    }
    assert!(
        compare(
            &fixtures(),
            &["shared".into(), "shared".into()],
            &suite(),
            options()
        )
        .is_err()
    );
    let daily = json!({"version":"daily","cases":[
        {"id":"daily","project":"daily","query":"","expected_topic":null}]});
    assert!(compare(&fixtures(), &["shared".into()], &daily, options()).is_err());
}

#[test]
fn false_selections_remain_visible_and_synthetic_suite_denominators_are_frozen() {
    let negative = json!({"version":"false-positive","cases":[
        {"id":"negative","project":"demo","query":"needleword","expected_topic":null}]});
    let report = compare(&fixtures(), &["shared".into()], &negative, options()).unwrap();
    assert_eq!(
        report["strategies"]["bm25"]["summary"]["false_selections"],
        1
    );
    assert_eq!(
        report["strategies"]["bm25"]["summary"]["negative_evaluated"],
        1
    );
    let docs: Documents =
        serde_json::from_str(include_str!("../examples/routing-lab/corpus.json")).unwrap();
    document::validate_all(&docs).unwrap();
    assert_eq!(docs.len(), 17); // Includes the private and archived isolation sentinels.
    let cases: Value =
        serde_json::from_str(include_str!("../examples/routing-lab/suite.json")).unwrap();
    let report = compare(
        &docs,
        &["shared".into(), "device".into()],
        &cases,
        options(),
    )
    .unwrap();
    assert_eq!(report["index"]["topics"], 11);
    let baseline = harness_server::routing_eval::evaluate(
        &docs,
        &["shared".into(), "device".into()],
        "shared",
        &cases,
    )
    .unwrap();
    assert_eq!(
        baseline["summary"],
        report["strategies"]["rules"]["summary"]
    );
    assert_eq!(baseline["cases"], report["strategies"]["rules"]["cases"]);
    assert_eq!(
        baseline["cases"],
        report["strategies"]["rules_candidate_order"]["cases"]
    );
    assert_eq!(
        report["strategies"]["rules"]["measurements"]["returned_characters"],
        report["strategies"]["rules_candidate_order"]["measurements"]["returned_characters"]
    );
    for strategy in ["rules", "bm25", "rules_bm25"] {
        let summary = &report["strategies"][strategy]["summary"];
        assert_eq!(summary["total"], 24);
        assert_eq!(summary["positive_evaluated"], 13);
        assert_eq!(summary["negative_evaluated"], 8);
        assert_eq!(summary["unavailable"], 3);
        for id in [
            "private-scope-excluded",
            "archived-excluded",
            "project-isolation",
        ] {
            assert_eq!(row(&report, strategy, id)["status"], "correct");
        }
    }
}
