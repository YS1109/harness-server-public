use super::*;

fn corpus() -> Documents {
    serde_json::from_str(include_str!("../../examples/routing-lab/corpus.json")).unwrap()
}

#[test]
fn promotion_moves_the_right_origin_and_nothing_else() {
    let scopes = vec!["shared".into(), "device".into()];
    let mut docs = corpus();
    docs.retain(|p, _| p.ends_with("/agent-home.md") || p.ends_with("/sync-receipts.md"));
    for (path, body) in &mut docs {
        if path.ends_with("/sync-receipts.md") {
            body.push_str(if path.starts_with("namespaces/device/") {
                "\nneedleword mutualword"
            } else {
                "\notherword mutualword"
            });
        }
    }
    let lab = Lab::build(&docs, &scopes, Options::default()).unwrap();
    let route = |strategy, scenario: &str| {
        lab.route(
            strategy,
            &docs,
            &scopes,
            &json!({"project":"agent-home","scenario":scenario}),
        )
        .unwrap()
    };
    // A very low-coverage query: rank within the existing page without fetching the topic.
    let query = "needleword one two three four five six";
    let mut expected = route("rules", query);
    assert_eq!(expected["topic_candidates"][0]["namespace"], "shared");
    assert_eq!(expected["topic_candidates"][1]["namespace"], "device");
    assert_eq!(expected["project_topics"], json!([]));
    expected["topic_candidates"]
        .as_array_mut()
        .unwrap()
        .swap(0, 1);
    assert_eq!(route(CANDIDATE_ONLY, query), expected);
    // The lexical tie, the BM25 tie and queries with discarded evidence all keep the page.
    for query in [
        "同步凭条 needleword",
        "mutualword",
        "zzz",
        "needleword只是背景",
        "不要 needleword",
        "",
    ] {
        assert_eq!(
            route(CANDIDATE_ONLY, query),
            route("rules", query),
            "{query}"
        );
    }
    let explicit = json!({"project":"agent-home","topic":"sync-receipts","topic_namespace":"device","scenario":query});
    assert_eq!(
        lab.route(CANDIDATE_ONLY, &docs, &scopes, &explicit)
            .unwrap(),
        lab.route("rules", &docs, &scopes, &explicit).unwrap()
    );
}

#[test]
fn winner_outside_current_page_is_never_inserted() {
    let docs = corpus();
    let scopes = vec!["shared".into()];
    let lab = Lab::build(&docs, &scopes, Options::default()).unwrap();
    let mut all = Vec::new();
    for offset in [0, 3, 6] {
        let req =
            json!({"project":"agent-home","scenario":"琥珀风筝回环","candidate_offset":offset});
        let baseline = lab.route("rules", &docs, &scopes, &req).unwrap();
        let ranked = lab.route(CANDIDATE_ONLY, &docs, &scopes, &req).unwrap();
        if offset == 0 {
            assert_eq!(baseline["route_outcome"], "fallback");
            assert!(
                baseline["topic_candidates"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|c| c["topic_id"] != "recovery-checkpoints")
            );
        } else {
            // Pagination is an explicit directory request, not a fallback.
            assert_eq!(baseline["route_outcome"], "candidates-only");
        }
        assert_eq!(ranked, baseline);
        all.extend(
            ranked["topic_candidates"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c["path"].as_str().unwrap().to_owned()),
        );
    }
    assert!(all.iter().any(|p| p.ends_with("/recovery-checkpoints.md")));
    assert_eq!(all.len(), all.iter().collect::<BTreeSet<_>>().len());
}
