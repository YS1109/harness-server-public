# v0.4–v0.7 运行与性能指南

本版源码版本为0.7.1；发布、安装和部署是独立步骤。先验证服务和客户端版本，再启用新能力。

## 日常调用预算

上下文齐备、无冲突时：简单任务零调用；仅检索一次route --content；仅稳定增量一次log-only finish；同一空间完整跟踪start --content和finish各一次。普通中间回复不重复生命周期操作。首次协议读取、额外扩读、409处理和多空间保存单独计数，不隐藏成本。

服务和客户端均支持v0.4时，`harness connect`或`setup`通过已有namespace目录接口确认`scoped-v2`，原子保存`write_protocol`。后续写入使用独立`/v2/scoped/start`、`finish`、`abort`和`documents`入口，授权、CAS、幂等和事务与v1共用，不重复请求health。服务不支持该路由时请求失败，不自动切到其他写入入口。既有配置默认v1，旧服务仍使用写前预检；配置回退可显式`--write-protocol v1`，回退旧二进制需恢复旧配置备份（旧客户端不识别新字段）。connect/setup不缓存授权，服务每次写入仍核验实时权限。

## 日常简写

以下简写由 v0.6.3 客户端解析，连接 v0.6.2 服务时不要求升级服务。先在本机 `harness start --help` 确认有 `[TASK]`；旧客户端继续用完整参数。目录已绑定时省略 `--project`，否则指明项目或用 `harness bind demo /path/to/demo` 一次绑定。

| 要做什么 | 示例 | 行为 |
| --- | --- | --- |
| 只读背景 | `harness route '重试策略'` | 等同于 `route --scenario '重试策略' --content`，不建 Session |
| 只看候选 | `harness route '重试策略' --candidates-only` | 默认不带正文，`--candidate-offset 3` 可翻页 |
| 跟踪任务 | `harness start '修复重试策略'` | 一次 start，标题同时作为检索词，返回有界正文 |
| 标题与检索重点不同 | `harness start '修复重试策略' --scenario 'coding retry_policy'` | 保存原标题，按指定场景检索 |
| 只要交接和项目入口 | `harness start '盘点设备' --project-only` | 等同于简写显式传空 `--scenario`，不选流程、专题或候选；不改变读写空间 |
| 一句进展 | `harness finish --session-id '<ID>' --sha '<SHA>' --group '<GROUP>' --current '已修复并验证'` | 等同于提交 `{"current":"已修复并验证"}`；交接状态默认 IDLE，旧列表不合并 |

`start '标题'` 只在两项身份参数均省略且 `CODEX_THREAD_ID` 是小写带连字符的非零 UUID 时使用 `codex` 和该原生 ID。Pi、机器人和其他执行器应显式成对传 `--agent pi --native-session-id '<任务ID>'`，即使父进程带有 Codex 环境变量。没有可用身份时本地拒绝，不用设备 `agent_id` 替代，不生成随机会话。标题最多 100 字、单行；`--workstream-id` 继续用于已确认的长期目标。旧 `start --title ...` 不自动带入场景或正文。

收尾使用原 `session_id`、`workstream_sha256` 和 `execution_group_id`，不从当前目录或最近任务猜测，不自动查询新 SHA。`--sha` 和 `--group` 是原长参数的别名。`--current` 与 `--result-file` 互斥；若需保留决策、阻塞、验证或下一步，把要保留的内容写入 JSON。命令行可能进入历史记录，只填写可公开的短摘要。简写不新增请求、不缓存交接；首次发现、旧服务预检和幂等重试仍按原规则。

### 完整参数

```sh
harness --timings start --agent codex --native-session-id '<原生任务ID>' --project demo --title '<目标>' --scenario '<场景>' --content
# 后续复用start返回的namespace、Session、Workstream SHA及执行组。
cat /path/to/result.json | harness finish --session-id '<ID>' --expected-workstream-sha256 '<SHA>' --execution-group-id '<GROUP>' --result-file -
harness --scope shared finish --mode log --project demo --result-file /path/to/knowledge.json
```

`--scope device`映射到已明确接入的本机空间；未配置或当前为shared时拒绝猜测。`--scope`是明确范围选择，不分析正文，不增加授权；跟踪收尾仍应复用原Session空间。`put --file -`也支持stdin，最多1MiB。stdin内存处理，不额外保存正文草稿或凭据。

`finish`自动在本地校验结果JSON，与服务端共用无状态校验器；类型、条数、长度或触发词等错误会指出字段、期望格式及实际类型/数量，不回显错误正文，也不发HTTP。无需增加手动校验步骤。最新SHA、授权、已有流程累计长度和最终交接预算仍由服务端检查；两端都不截断。不同客户端/服务版本可能有协议差异，客户端校验通过不保证保存成功。

**v0.6.3 正文超限提示**：跟踪收尾先用最短标题和目标估算下限，连这个下限都超过 600 字才在本地拒绝；不把 Session 限制套在 `--mode log` 上。服务返回 `saved:false` 的正文超限时，先看文档种类和超出量，不要一律去删专题。例如，`process` 已有正文加本次增量共 2,005 字时，优先精简 `result.process_learnings` 至少 5 字；交接则精简 `current` 或列表。月度日志以字节计，不按汉字数估算。确认未保存、修改结果后用新幂等键；超时或 5xx 结果未知时仍用原键和原正文重试，不按超限处理。

`--timings`只向stderr输出`http_requests`和`cli_elapsed_ms`。后者为参数解析后的进程内墙钟时间，含配置准备及HTTP，不含OS进程启动、启动器、模型思考与工具往返。服务端handler耗时与它不同，不能直接当成任务总耗时或节省比例。

## 接入与诊断

```sh
harness --url https://your-harness.example setup --token-env HARNESS_TOKEN --project demo --project-root /path/to/demo
harness bind demo /path/to/demo
harness doctor
```

setup在交互终端未指定URL时可输入，机器人用参数。需要有效的服务凭据及已绑定身份；空配置采用服务凭据已绑定的Agent ID，已有身份不自动改名；验证失败不覆盖现有配置。setup/bind/connect原子合并配置，已有配置保留同目录备份；凭据只引用环境变量名。bind只修改映射，不创造或切换Agent身份。doctor只读显示配置来源、本机选择与服务默认值、目录有效性、当前项目匹配及连接状态，不输出token。

项目推断仍选最长祖先目录，不猜项目ID；不存在的无关绝对路径不会阻塞当前匹配。当前目录自身的失效绑定、相对路径及歧义会明确失败。安装/诊断命令不加入日常调用路径。

v0.4.1的doctor、鉴权health和管理runtime含`build`：commit、dirty、built_at、target。doctor为本机客户端，health/runtime为服务，分别核对；没有Git来源时commit/dirty为null，不假称干净。构建时可显式提供`HARNESS_BUILD_COMMIT`、`HARNESS_BUILD_DIRTY`，`SOURCE_DATE_EPOCH`固定构建时间；这些是构建声明，不是运行时远程证明。正式镜像由CI注入并在原生runner核验提交，客户端解压测试同样核验。

## 后台工作台

`/admin`使用管理员身份；v0.6支持账号密码和HttpOnly会话Cookie恢复，独立管理员token保留兼容。密码与原始token不写浏览器存储；详见[后台登录](ADMIN-LOGIN.md)。下面的全局统计均指当前租户内部；多租户不跨库汇总。已有能力：

- 运行概览：版本、运行时间和全局内存文档/回执计数。概览不递归扫描磁盘；单独点击“读取磁盘容量”才访问容量API，缓存30秒，“重新扫描”显式绕过缓存。扫描释放业务锁后执行，容量为全局近似值，可能包含正在提交的修订；扫描失败不清空成本统计。
- 成本：7/30/90天窗口，可按namespace筛选；调用量、错误/幂等重放、handler中位数/P90、返回字符数、各命令分阶段P50/P90及样本数、协议和服务版本分布。没有采集时显示暂无数据，未观测值不伪造为零，净收益尚未测量。
- 最近交接：Session或Workstream按最近更新时间浏览，按空间、项目、状态、标题/路径筛选。
- 执行任务：按空间、状态、项目和任务标题/ID查询；只读查看任务摘要、结果、检查点和最近20条执行尝试的时间线，有剩余数量提示，原始JSON默认折叠。真实调度/取消/重试仍由机器人管理。

交接和执行任务分别保留筛选条件与页码；非凭据筛选保存在当前浏览器sessionStorage，刷新可恢复，退出清除。凭据始终仅存页面内存。断连保留上次快照并标记其真实空间、窗口和采样时间，过期响应和退出后的响应不覆盖当前页面。

管理API包括`GET /admin/api/runtime?days=30[&namespace=...]`、`/calls`、`/storage[?fresh=true]`、`/routing-evaluation[?namespace=...]`、`/executions?namespace=...`、`/execution?namespace=...&task_id=...`，路径均以`/admin/api`开头。只接受独立管理员凭据，查询不产生记忆事务或业务指标，不后台轮询。

路由评测为显式操作，不进入日常任务；最近一次结果随概览返回，没有评测显示暂无评测，损坏结果显示不可读取。使用及分母见[路由评测指南](ROUTING-EVALUATION.md)。

## 调用日志

登录管理工作台后选择 **调用日志**，按浏览器本地时间倒序查看。也可以从 **运行概览** 的调用、失败或幂等重放卡片进入，沿用卡片的时间范围、空间和用途。比如排查一次收尾失败：先点 **查看失败**，筛选命令 `finish`，展开一行查看错误码、校验类别和各阶段耗时；若带执行组，点 **查看同组** 可在同一时间范围内找到关联的 `start` 和重放。执行组由调用方关联，不等于完整对话。刷新获取最新记录，不自动轮询。

只读接口 `GET /admin/api/calls` 使用当前租户的管理会话或独立管理员 Bearer，不接受 Agent 凭据。可选参数：

| 参数 | 语义 |
| --- | --- |
| `days` | `1`（默认，滚动 24 小时）、`7`、`30` 或 `90` |
| `namespace`、`agent_id`、`project`、`command`、`execution_group_id` | 按 ID 或命令精确匹配，可组合；不筛选则省略 |
| `purpose` | `task`、`maintenance`、`diagnostic` 或 `unlabelled`（含未标记历史） |
| `outcome` | `success`（含幂等重放）、`failure` 或 `retry`（仅成功的幂等重放） |
| `limit`、`cursor` | 默认 25 条，最多 50 条；保持筛选条件不变，下一页传回 `next_cursor`，为空表示结束。游标保留首次采样时间，一小时后请刷新。 |

返回 `items`、`next_cursor`、`sample_at`、`window_start`、`window_days` 和 `coverage`。查询只读现有按日统计文件，找到下一页后不再扫描更早日期，不计算全量总数。损坏事件与不可读文件的提示仅覆盖本页扫描的日文件，丢弃数是当前进程累计值。旧记录、无身份的兼容凭据可能没有 Agent ID；后台文档保存由 `protocol=admin` 区分。缺少项目、阶段耗时等数据时不推测或补零。

这是业务调用明细，不是全量 HTTP 访问日志或安全审计。登录、配对、健康检查、统计查询、鉴权或 JSON 解析失败等不在其中。查看明细不产生新的调用事件，也不写入知识库。每日容量和保留策略与下方统计共用。

## 统计与维护

`harness stats --days 30 [--project demo]`仅返回当前空间；管理员可看全局。统计以UTC日文件保存于服务数据目录`.runtime/metrics/`，与Markdown和幂等事务独立，不进入备份、导入、路由或发布包。重启保留成功采集的事件；旧进程统计不补算。

仅记录事件ID、服务版本、协议、认证后的可选Agent ID、可选执行组ID、时间、空间/项目ID、固定命令、handler与分阶段耗时、成功/失败代码、幂等重放和已知返回字符数。不记录原始查询、正文、token、绝对项目路径或完整错误。daily、health、stats、路由评测、发现和管理读取不采集；鉴权/JSON解析失败不在handler指标内。追加使用非等待文件锁，采集失败不改变业务结果，报表披露损坏/不可读文件及本进程丢弃事件。损坏/不可读/丢弃计数为全局采集健康，无法分配到单个空间。单日最多约2MiB，超限停止采集并披露，不阻塞保存。

v0.4.1新增`validation_reasons`：field_format、body_budget、other_validation、unclassified（含历史/未知），按结构分类，不保留字段名、错误全文或猜测身份冲突。`route_results`仅计route/start：auto表示实际选择专题（含显式指定），candidates表示只返回候选，none表示两者皆无，unknown表示历史未知或请求失败；不表示检索正确率。成功get以完整content的Unicode字符数记录，失败为null，成功空正文为0；历史get仍未知。CLI与管理页面共用聚合口径，无需新增日常采集调用。

聚合按窗口/空间/项目缓存最多30秒，返回采样时间、缓存命中和缓存年龄；本进程新增事件或采集失败使旧缓存失效，外部文件改动最多延迟30秒反映。CLI stats与后台共用聚合逻辑，但查询范围不同。

耗时从服务业务处理线程实际开始计时：handler包含业务锁等待、逻辑/事务准备及提交，排除中间件鉴权/解析、执行队列等待、指标追加及响应传输。lock_wait是等待业务锁时间，operation包括身份/路由/事务准备及校验但排除commit，commit为实际提交尝试。各阶段独立计算分位数，不能相加；无阶段样本显示未观测。幂等重放计入请求数和处理成本，不新增commit样本。失败提交尝试也有commit耗时，不表示保存成功。返回字符和交接字符含重放结果，不能解读成新增写入量或实际阅读量。

关联覆盖为带执行组的调用数/观测调用数，执行组数仅为已观测的不同ID，不推断完整任务或收益。v1 health预检不在服务业务统计中；比较请求总数应查看客户端--timings，不能仅凭服务端协议分布推断往返成本。

不每轮扫描或自动删除。维护命令需离线持有store writer锁，默认只读预览；仅显式参数才清理90天窗口之前的统计日文件（保留边界日）：

```sh
harness-server --data-dir /path/to/store maintenance
harness-server --data-dir /path/to/store maintenance --prune-metrics
```

本版不删除记忆、旧修订或幂等回执，不改变备份/恢复语义。全量修订仍随写入增长，容量页用于观测后续GC需求。修订GC须另行设计与在线备份的协调。

v0.4.1仅在每次namespace完整校验时建立项目ID/别名及Workstream索引，避免二次扫描解析；每次重建，不跨请求缓存。单文档格式/预算/敏感内容、重复身份、别名歧义、跨项目与执行关联仍检查，SHA/事务/fsync/原子HEAD未改变。后续GC应先明确当前HEAD、在途备份固定修订和幂等回执保留，另做预览/恢复演练；本版没有自动清理。

## v0.5 用途观测补充

客户端可在已有业务命令增加`--purpose task|maintenance|diagnostic`，通过
`X-Harness-Purpose`固定枚举头传递，不改变请求正文、授权、事务或幂等身份。
不标注时为`unlabelled`；历史事件缺失字段也保持未标注，不反推历史任务。
旧服务可能忽略用途头，需升级服务才会采集。用途是调用方声明，不是独立核实的任务类型。

`harness stats --days 7 --purpose maintenance`过滤用途；不加筛选保留全部成本。
后台运行概览提供同样筛选和各用途调用/失败/耗时/字符表。没有关联信息的调用不推断任务数。
后台实际文档保存固定计为maintenance，显式预览、模板检查及后台路由诊断不计入业务调用统计；
这些统计不能代表全部管理或诊断成本。CLI `route --explain --purpose diagnostic`仍是已有route调用，会按标记计数。
