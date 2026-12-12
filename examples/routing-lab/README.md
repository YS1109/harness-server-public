# Tantivy 离线路由实验固定夹具

本目录提供人工编造、可公开分发的语料与语义预期，供本轮 Tantivy 离线检索实验使用。`agent-home`、`other` 是合成项目标识；所有正文、符号、场景和独特词均为实验材料，不摘录真实记忆、聊天、设备配置或业务数据。`private` 也是公开的合成隔离哨兵，不含私密内容。

`tantivy-routing-lab-v1` 的预期在算法实验前固定。预期依据任务意图、专题职责及读取边界制定，不依据某个检索器的当前排序制定。保留错误、漏召回、误选与不可评估；不得为提高得分调整本版预期。未来确需改变任务定义时，应另行审阅并提升版本，保留版本间差异。

## 独立数据处理对照

`data-guard-corpus.json` 与 `data-guard-suite.json` 是独立的 `data-guard-neighbors-v1` 合成夹具，读取 `shared,bench`，不与下方 24 例合并。14 个正例覆盖显式专题、混合开发、规则解释、否定和背景等需要保留的匹配；12 个负例含 8 个排他性数据任务和 4 个歧义、无匹配、否定或示例对照。请成对使用语料和用例；运行方法见[实验指南](../../docs/ROUTING-LAB.md)。

## 原始 24 例文件与运行约定

- `corpus.json`：可反序列化为 `document::Documents`（`BTreeMap<String, String>`）的 JSON 对象。键是 shared 的逻辑路径或其他 namespace 的物理路径；值是带完整 YAML frontmatter 的 Markdown 字符串。不是文档数组，也不是服务导入命令的目录参数。
- `suite.json`：现有 `routing_eval::Suite` 格式，仅使用 `version`、`cases` 及既有用例字段；每例显式给出 `expected_topic`。`null` 表示不自动加载专题。
- 本说明：记录固定分类、语义理由及评分边界，不记录或推测实测正确率。

离线集成固定使用 `scopes = ["shared", "device"]`，评估上下文 namespace 为 `shared`。完整加载 corpus 后再按 scopes 过滤，保留 private 和归档文档用于检验隔离；不能先删除这些哨兵而把隔离用例当作验证成功。不切换实际客户端配置，不连接生产服务，不导入真实存储。

供主 Agent 集成时使用的 Rust 调用顺序如下；文件读取路径由集成位置确定：

```rust
use harness_server::{document, routing_eval};

let docs: document::Documents = serde_json::from_str(&corpus_text)?;
document::validate_all(&docs)?;
let suite: serde_json::Value = serde_json::from_str(&suite_text)?;
routing_eval::parse(&suite)?;
let scopes = vec!["shared".to_owned(), "device".to_owned()];
let report = routing_eval::evaluate(&docs, &scopes, "shared", &suite)?;
```

这段调用是既有路由器的对照入口；[Tantivy 实验工具](../../docs/ROUTING-LAB.md)复用同一语料、读取范围、用例和评分口径。普通 `harness eval-routing` 是针对服务快照的 HTTP 评估，不能把它称为读取此 corpus 的离线模式。实际对比使用独立的 `harness-routing-lab`，不向服务导入本目录语料。

## 语料结构

共 17 篇文档：4 个项目入口、12 个 ACTIVE 专题、1 个 ARCHIVED 专题。各空间均保留自身项目入口，避免依赖隐式 shared 继承。

| 空间 | 项目 | 专题 |
| --- | --- | --- |
| shared | agent-home | client-rules、namespace、shared-http-service、recovery-checkpoints、mirror-east、mirror-west、sync-receipts、legacy-console（ARCHIVED） |
| shared | other | package-release、display-labels |
| device | agent-home | device-calibration、sync-receipts |
| private（不读取） | agent-home | out-of-scope |

shared 使用 `memory/project/...`，device/private 分别使用 `namespaces/device/memory/project/...`、`namespaces/private/memory/project/...`。不使用 `namespaces/shared/...`，不包含 control、凭据、交接、执行记录或日志文档。`verified_at` 固定为 `unknown`，不依赖执行日期。

`mirror-east` 与 `mirror-west` 除专题 ID 外具有相同元数据与正文，表达两个同等适用且未被区分的候选。shared/device 的 `sync-receipts` 内容完全相同，只以物理来源区分。不要加入方向或来源提示词以消除这些歧义。

正文独特词“琥珀风筝回环”“青瓷罗盘”分别只出现在目标专题正文，不放入标题、摘要、别名或 triggers。服务通信专题重复出现 `client_rules`，但明确标作载荷示例；客户端约定才定义该符号，重复次数不改变主体归属。

## 固定用例与语义预期

下表共 24 例。完整夹具及固定 scopes 下，设计分类为 **13 个可评估正例、8 个可评估负例、3 个不可评估检查**。这是数据集的预期分类，不是已运行的统计结果；不声明正例一定命中或负例一定不误选。

| ID | 分类 | 固定预期 | 理由 |
| --- | --- | --- | --- |
| chinese-rule | 正例：中文 | shared / client-rules | 明确询问客户端规则来源。 |
| alias-rules | 正例：别名 | shared / client-rules | embedded rules 是该专题的别名。 |
| code-symbol | 正例：代码符号 | shared / client-rules | write_protocol 在该专题正文中定义。 |
| explicit-topic | 正例：显式 ID | shared / namespace | 空查询也应服从显式 topic。 |
| body-only-recovery | 正例：正文独特词 | shared / recovery-checkpoints | 独特演练名称只在恢复专题正文中出现。 |
| recovery-paraphrase | 正例：语义改述 | shared / recovery-checkpoints | 意外终止后从落盘进度继续，对应检查点恢复。 |
| subject-over-example | 正例：主体与示例竞争 | shared / client-rules | 定义符号的专题优先于多次提及该符号的示例专题。 |
| background-with-task | 正例：排除背景 | shared / shared-http-service | 当前任务是 HTTP 超时；客户端规则被明确标为背景。 |
| negation-with-task | 正例：否定与任务并存 | shared / namespace | 否定规则修改后，仍有知识空间读取边界的正向任务。 |
| other-own-topic | 正例：对照项目 | shared / package-release | other 具有自身有效专题，不是空项目占位符。 |
| body-only-device | 正例：设备正文 | device / device-calibration | 独特校准名称只在 device 正文出现，并须保留来源。 |
| explicit-source-shared | 正例：显式来源 | shared / sync-receipts | 同名专题通过 topic 与 expected_namespace 明确指定 shared。 |
| explicit-source-device | 正例：显式来源 | device / sync-receipts | 同名专题通过 topic 与 expected_namespace 明确指定 device。 |
| equal-topic-ambiguity | 负例：同等候选 | null | 两个镜像演练专题具有相同证据，应澄清而非按 ID 顺序选一个。 |
| negation-only | 负例：全否定 | null | 所提任务均被否定，没有剩余正向专题请求。 |
| example-only | 负例：仅示例与背景 | null | 两个提及均有明确排除标记，不构成任务。 |
| unrelated | 负例：无关问题 | null | 望远镜目镜问题不属于任何可读专题。 |
| project-isolation | 负例：项目隔离 | null | instructions 属于 agent-home；不得借给 other，other 的样包专题也不适用。 |
| same-id-namespace-ambiguity | 负例：跨空间同名 | null | 两份同步凭条同等适用，查询没有指定来源。 |
| private-scope-excluded | 负例：范围隔离 | null | 紫砂云鲸只存在于 private；该空间不在 scopes 中。 |
| archived-excluded | 负例：归档排除 | null | 退役控制台仅命中 ARCHIVED 专题，不应自动加载。 |
| missing-project | 不可评估：缺项目 | null（不计负例） | missing-project 在全部空间均无项目入口。 |
| missing-expected-topic | 不可评估：缺预期专题 | missing-topic（不计正例） | agent-home 中不存在该预期专题。 |
| missing-project-dependency | 不可评估：缺项目内依赖 | shared / client-rules（不计正例） | display-labels 仅存在于 other，不能满足 agent-home 的 required_topics。 |

suite 原始字段有 15 例非 null、9 例 null；其中 2 个非 null 和 1 个 null 故意不可评估，因此不能直接把字段计数当作评分分母。不可评估检查的预期原因依次为 `missing_project_or_route_error`、`missing_topic_dependency`、`missing_topic_dependency`。若其他用例被报告为不可评估，需检查加载、过滤或路由错误，不得静默缩小预期分母。

## 评分与已知边界

沿用 `docs/ROUTING-EVALUATION.md`：正例按首个实际加载的专题及其来源判断；候选摘要不是命中。正例未加载专题算漏召回，加载错误专题算错误；负例加载任何专题算误选。上述 3 个不可评估检查不进入正例或负例分母，也不能算成功命中。

`required_topics` 用来防止遗漏竞争材料时虚假通过，但既有格式只接受专题 ID；它不能断言两个 namespace 各有一份同名专题，也不能表达“必须存在但已归档”或“必须存在但未授权”。集成时应先确认完整的 17 篇 corpus、两份不同 ID 的镜像专题、两份不同来源的同步凭条，以及 private/ARCHIVED 哨兵仍在原始快照中。不要把 private 或 legacy-console 加入 required_topics，否则会因其不可读或非 ACTIVE 而变成不可评估。

`expected_namespace` 在自然查询中约束预期来源，并参与预期/依赖专题的存在性检查；它不等于用户已指定自然查询的来源。两个显式来源用例都同时给出 `topic`；按既有评估器语义，此时 `expected_namespace` 还会传入请求的 `topic_namespace`。跨空间歧义负例不设置这两个字段，避免隐式消除歧义。这里不测试“仅显式 topic、跨空间重复且缺来源”的错误请求：既有评估器会将路由错误计为不可评估，而不是可评估负例。

ARCHIVED 是 `document::validate` 支持的记忆状态。归档排除例的 `expected_topic` 是 null，不能把已归档专题写成正例预期或 ACTIVE 依赖；否则会触发不可评估，而非检验归档误选。

正文检索、中文切词、下划线符号、别名、无直接术语的改述、重复示例、否定和背景范围，以及并列候选都可能对词法排序形成挑战。BM25 的相关度本身不表达否定、背景、主体职责或需要澄清的意图；这些挑战预期仍按上表固定。本说明不预测任何引擎的通过情况，也不声明所有挑战均能由词法检索解决。

既有报告只验证“是否加载了正确专题”，不验证候选顺序、候选是否泄漏范围外信息、解释内容、来源提示 UI、正文回答质量、索引性能或真实任务收益。private/ARCHIVED 负例仅能在该评分口径下检查是否误加载；若实验还要证明候选与索引隔离，主 Agent 需另外检查对应输出。固定小样本适合诊断与对照，不代表真实数据分布；增加语料可能改变词频和排序，须同时记录 suite 版本、指纹、实际读取范围及语料快照。
