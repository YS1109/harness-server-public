# Tantivy 离线检索实验

本实验把 Tantivy 接入独立的本地评测工具。报告 `tantivy-bm25-v3` 在原四种策略之外增加纯数据任务退回候选的对照。默认 HTTP 服务与客户端继续使用原路由。实验不提供在线路由开关，不安装本机客户端、不发布镜像、不部署服务，也不把合成材料写入真实记忆。

[验证记录](VALIDATION.md)保留了合成集、真实结构回归和独立业务用例的结果。11 月 30 日的业务样本没有复现合成集的补召回收益；继续使用线上原规则，不放宽自动加载阈值。

Tantivy 0.27.0 为 MIT 许可，声明最低 Rust 1.88，与本仓库一致。版本和传递依赖记录在 Cargo.lock；只有显式启用 `routing-lab` feature 才构建此依赖。使用内存索引，关闭 Tantivy 默认 feature，不引入向量库、Embedding API、模型下载或后台进程。

## 运行固定实验

在仓库根目录运行：

```sh
cargo build --release --locked --no-default-features \
  --features routing-lab --bin harness-routing-lab

./target/release/harness-routing-lab \
  --corpus examples/routing-lab/corpus.json \
  --suite examples/routing-lab/suite.json \
  --read-namespaces shared,device \
  --iterations 20 > routing-lab.local.json
```

Windows 使用 `.\target\release\harness-routing-lab.exe`，参数相同。以上只是可移植运行方式，本轮实际运行平台以验证记录为准。输出是 JSON，`*.local.json` 已被 Git 忽略。工具不读取客户端配置或 token，不访问网络；首次 Cargo 构建仍需获取 Rust 依赖。

语料是 `Documents` JSON 对象：键为受管 Markdown 路径，值为完整 frontmatter 与正文。shared 使用逻辑路径，其他空间使用 `namespaces/<id>/...`；显式 `--read-namespaces` 必填，限制为 1–16 个不重复 slug。语料文件最多 16MiB、2000 篇文档，用例最多 200 条。

用例格式沿用 [路由评测](ROUTING-EVALUATION.md)，[固定夹具说明](../examples/routing-lab/README.md)包含 24 例的语义预期和分母。读取前后不改变输入文件，不生成 Store、事务、回执、指标或持久索引。输出由调用方选择保存位置，不自动覆盖后台“最近一次评测”。

另有独立的 26 例数据处理对照，注意这套材料的第二个空间是 `bench`，不是 `device`：

```sh
./target/release/harness-routing-lab \
  --corpus examples/routing-lab/data-guard-corpus.json \
  --suite examples/routing-lab/data-guard-suite.json \
  --read-namespaces shared,bench \
  --iterations 20 > data-guard.local.json
```

## 比较策略

| 策略 | 行为 |
| --- | --- |
| `rules` | 调用现有路由器，作为基线 |
| `bm25` | 保留显式 topic、项目和来源校验；自然查询使用 BM25 选择专题 |
| `rules_bm25` | 保留现有规则选择；仅在规则返回 fallback 时尝试 BM25，不打破已有规则歧义 |
| `rules_candidate_order` | 正文与 `rules` 完全相同。仅在普通 fallback 且原页有至少两条摘要时，将页内符合条件的一条移到首位，其余相对顺序不变 |
| `rules_data_guard` | 限于明确只做数据处理的中文短句。原规则本会自动选专题时改为原生候选页，不改项目、流程或候选排序 |

`rules_data_guard` 不使用 BM25。它匹配完整的排他句式，如“只对 CSV 去重”，不是只要出现“统计”就拦截。显式 topic、混合开发或解释任务、原有歧义和普通 fallback 保持原行为。命中句式时多一次不带正文的进程内路由判断，其开销计入耗时。句式覆盖有限，在已见业务样本上没有减少误选，不能作为线上开关。客户端 `start '标题' --project-only` 是调用者直接选择不检索专题和流程，与此实验无关。

只重排摘要时，必须是本项目及读取空间内分数为正的唯一第一名，并达到 `--min-margin`（默认 0.15）；用 namespace 和路径确认它就在本页。同分、分差不足、无命中、第一名在页外均保留原顺序。不为摘要应用正文覆盖率门槛，也绝不把排序结果传给加载接口。显式指定、规则已选、规则歧义、显式浏览和翻页不参与。该策略不能把原来在第四位的正确专题移入第一页。

所有策略使用原路由器的否定/背景子句处理、项目别名解析、来源校验、读取预算和实际正文组装。最多返回 1 个项目入口、1 个专题、2 个流程；候选最多 3 条，不扩大普通任务上下文。

索引只包含选定空间中拥有同空间 ACTIVE 项目入口的 ACTIVE 专题。按规范项目 ID 分别建索引，其他项目的词频不影响 BM25；同项目的多个来源一起排序并保留来源。流程继续由原规则选择，不索引模板、交接、执行记录、日志或 control。输入必须是已经获准读取的单租户语料；这个本地过滤参数不是服务鉴权，工具不能访问另一租户。

英文/数字标识符按完整词保留，包括下划线和连字符；中文使用相邻双字切分，不声称理解语义或完整中文分词。不使用通用英文停用词表，也不解释用户查询里的 Tantivy 查询语法。词频保留，元数据（ID/标题/摘要/别名/triggers）权重 3，正文权重 1。

BM25 自动选取须同时满足：第一名有正分、覆盖查询词比例至少 0.6、相对第二名分差至少 0.15；同分始终弃选。覆盖率以去重查询词为分母，分差为 `(第一名分数−第二名分数)/第一名分数`，不是正确概率。可用 `--min-coverage`、`--min-margin` 显式做实验，参数进入报告；不得在同一用例集上调参后当作未见测试成绩。默认参数在首轮运行前固定，不因结果不好修改预期。

## 报告口径

每种策略复用原 `routing_eval` 的依赖校验和评分逻辑：正例正确数/可评估正例数、漏召回、负例误选数/可评估负例数，以及逐例结果。缺项目、缺 ACTIVE 依赖和路由错误为不可评估；不能计成功。suite/相关记忆快照指纹、版本和读取空间保留，比较时必须一致。

`measurements` 同时记录：

- `route_ms_p50/p90/total`：指定重复次数下的进程内完整路由耗时，含规则处理、BM25 查询及有界正文组装。分位数采用 nearest-rank；无样本为 null。
- `first_pass_route_ms_total` 和 `first_pass_cases`：首次逐例调用的耗时、返回字符、结果；BM25 分支附最多 3 个候选的 ID、来源、分数、覆盖率和拒选原因。错误只记录固定类别，不输出完整异常。
- `returned_characters`、`character_observed_cases`：每例首次执行实际返回的记忆字符之和及有观测的调用数，包含已返回空项目结果的调用；重复性能轮次不累加。全部未观测时字符数为 null。
- `route_calls/route_errors`：包含重复轮次中的实际路由调用与错误；缺依赖直接跳过，所以未必等于总用例数乘重复次数。
- `index.build_ms/projects/topics`：一次内存建索引的耗时和规模；策略与重复轮次复用，建索引成本不藏进查询指标。

各策略的 `candidate_metrics` 回答的是**没加载专题正文时，正确专题排在展示页的哪里**。正例首位和前三命中分别以 `positive_candidate_denominator` 为分母；负例展示候选以 `negative_candidate_denominator` 为分母。没有候选的可评估正例仍进分母；已加载、显式指定和不可评估用例不进入。分母为 0 表示无可比较样本，不是 0% 或 100%。逐例 `measurements.first_pass_cases.<id>.candidate_page` 只保留展示顺序的 ID 和来源，不保存标题和摘要原文。候选标题加摘要的字符数单列，不混入返回记忆正文字符数；不含路径、JSON 开销或 token。只在第一次执行计数。

BM25 两种策略另报 `deferred_bm25_candidates`，只看**实际执行 BM25 且放弃自动加载**的可评估用例，每例只计一次。`positive_unique_first_correct / positive_abstentions` 表示这些正例中有多少把正确专题排在唯一第一（指定来源时也要匹配）；无候选和并列都不算正确。`negative_with_candidates / negative_abstentions` 表示这些负例中有多少仍会展示候选，即潜在干扰。分母为 0 时不可解释为比率。原规则的歧义、显式指定和缺依赖都不算 BM25 弃选。候选不是已加载的记忆；这些计数不加进首选正确率、也不证明人会使用建议。

编译、进程启动、文件读取、语料验证、建索引、评分及报告输出不在 route 耗时内。策略执行顺序在每轮轮换，以减少固定顺序偏差；首轮仍包含初始化影响。质量每例计一次，重复执行只提供时延样本，不增加评估样本量。报告不保存原始问题、记忆正文、凭据或绝对文件路径；语料和用例里的 ID、version 也应脱敏。

返回字符不是 token、实际阅读量或回答质量，BM25 分数不是概率。没有线上任务对照时，真实省时、省 token 和净收益仍是“尚未测量”。固定合成材料及已看过的真实回归用例均不能充当未见业务评测。

## 引入线上前

先保留本轮结果和失败，用未参与调参的业务用例检查补召回是否增加误选。随后才考虑在线缓存、修订更新后的索引重建、租户/空间授权变更与索引一致性、CPU/内存成本及灰度开关。本工具每次运行重建内存索引，不代表已解决在线索引生命周期，也不把本地毫秒数外推为生产 SLO。
