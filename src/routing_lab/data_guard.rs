use regex::Regex;
use std::sync::LazyLock;

static DATA_ONLY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)\A (?:我|请)? (?:只|仅仅?) (?:想|需(?:要)?|要|是)? (?:帮我)? \s*
        (?P<task>
            (?:盘点|清点|统计|汇总|清洗|去重|排序|筛选) (?:一下)? \s*
                (?:这[批份张些])? [\p{Han}a-z0-9]{1,4} (?:数量|数据|记录|条数)?
          | (?:对|做) \s* (?:这[批份张些])? [\p{Han}a-z0-9]{1,4} \s*
                (?:进行|做)? (?:去重|排序|清洗|筛选|汇总|统计)
          | (?:做)?数据处理
        ) \s*
        (?: [，,；;] \s* (?:不|不用|无需|不需要) (?:查阅|查询|查|看|解释) (?:业务)?规则 )?
        [。.]? \z",
    )
    .unwrap()
});

static OTHER_INTENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"不|别|无|否|吗|么|或|并|还|再|且|顺便|同时|然后|以及|规则|逻辑|口径|解释|说明|业务|代码|程序|脚本|接口|功能|开发|实现|改|修|新增|设计|需求|测试|定义",
    )
    .unwrap()
});

pub(super) fn is_data_only(scenario: &str) -> bool {
    DATA_ONLY
        .captures(scenario.trim())
        .is_some_and(|parts| !OTHER_INTENT.is_match(&parts["task"]))
}

#[cfg(test)]
mod tests {
    use super::super::{DATA_GUARD, Documents, Lab, Options, engine, json, routing_eval};

    #[test]
    fn only_false_auto_selections_change_to_the_original_candidate_page() {
        let docs: Documents = serde_json::from_str(include_str!(
            "../../examples/routing-lab/data-guard-corpus.json"
        ))
        .unwrap();
        let suite: routing_eval::Suite = serde_json::from_str(include_str!(
            "../../examples/routing-lab/data-guard-suite.json"
        ))
        .unwrap();
        let scopes = ["shared".into(), "bench".into()];
        let lab = Lab::build(&docs, &scopes, Options::default()).unwrap();
        for case in suite.cases {
            let mut request = json!({
                "project":case.project, "scenario":case.query, "topic":case.topic,
                "topic_namespace":case.expected_namespace, "content":true, "explain":true,
            });
            let actual = lab.route(DATA_GUARD, &docs, &scopes, &request).unwrap();
            let mut expected = engine::route_scoped(&docs, &scopes, &request).unwrap();
            if case.expected_topic.is_null() && expected["route_outcome"] == "auto" {
                request["candidates_only"] = json!(true);
                expected = engine::route_scoped(&docs, &scopes, &request).unwrap();
                assert_eq!(expected["candidate_remaining"], 1);
            }
            assert_eq!(actual, expected, "{}", case.id);
        }
    }
}
