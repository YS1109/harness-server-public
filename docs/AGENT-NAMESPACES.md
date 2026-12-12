# 空间管理与多 namespace 接入（v0.3–v0.7）

空间由服务端管理，Agent 只接入已有授权空间。每个 Agent 有稳定的 `agent_id`、多个读/写授权、最多 8 个默认读取空间，以及一个可选默认写入空间。每个租户内部适用于可信设备与机器人；空间内没有项目级ACL。v0.6多租户模式把不同租户的存储、授权和shared隔离，见[多租户指南](MULTI-TENANCY.md)。

## 1. 服务端配置

服务启动仍需配置至少一个静态凭据（旧版共享凭据或身份文件）和独立的管理登录方式，才能从后台添加新设备。服务器、客户端和备份工具须使用支持配对的数据格式；首次配对前先做好升级前备份。新设备无需改身份文件，直接看[一次性配对新设备](#一次性配对新设备)。

如需静态身份，复制 [身份模板](../examples/auth.example.json)，给每个长期 Agent 绑定不同的凭据环境变量与稳定 ID。新配置的读写列表留空；命名空间和授权在管理页面配置。客户端可先 `init --agent-id codex-example`，把这个非敏感 ID 提供给管理员绑定凭据。身份不能通过自报请求头冒用。

启动环境中另设独立 `HARNESS_ADMIN_TOKEN`（32–512 字、无空白，与所有 Agent token 不同）。实际值由私有部署环境注入，不填在 JSON、Git 或聊天里。身份文件只含环境变量名。

```sh
harness-server --data-dir /data serve --bind 127.0.0.1:8080 \
  --auth-config /etc/harness-server/auth.json
```

Docker 使用 [namespace 覆盖文件](../compose.namespaces.yaml)，私有 `.env` 分别注入 `HARNESS_ADMIN_TOKEN`、`HARNESS_CODEX_TOKEN`、`HARNESS_QQ_TOKEN`。复制模板到 `config/auth.json`，保证容器 UID10001 可读。保持已有卷、loopback 端口及 HTTPS 反向代理。基础 Compose 仍要求原 `HARNESS_TOKEN`；启用 auth-config 后，静态身份以身份文件为准，已配对设备使用独立的凭据。

```sh
# 使用 GitHub 构建发布的固定版本镜像；不在小型生产机编译。
docker compose -f compose.image.yaml -f compose.namespaces.yaml pull
docker compose -f compose.image.yaml -f compose.namespaces.yaml up -d
```

静态凭据的新增、移除和轮换仍需修改部署环境并重启；**配对、撤销和已有 Agent 的空间授权通过页面即时更新，不需要重启**。未配置管理员令牌或密码登录时，管理 API 返回 503，原业务 API 仍可使用。旧凭据模式继续仅访问 shared，不影响独立配对的设备。

## 2. 管理页面

打开同一服务地址的`/admin`，例如`https://your-harness.example/admin`。v0.6可使用账号密码登录并选择记住登录；多租户时填写所属租户ID。服务签发HttpOnly会话Cookie，刷新可恢复；不把密码或原始token放进URL、localStorage或导出包。独立管理员token保留为兼容入口；配置、会话有效期和注销见[后台登录](ADMIN-LOGIN.md)。

- **新建空间**：输入名称、说明；服务生成不可变 `ns-<UUID>`，客户端不能提交 ID。
- **Agent 接入 → 编辑权限**：给已有凭据绑定的身份分配多个读取/写入空间、默认读取范围及一个默认写入空间。写权限必须包含读权限；有读取权限时至少选一个默认读取空间。最多授权 16 个空间，默认检索最多 8 个。
- **内容**：分页查看原空间摘要与Markdown，不混入继承副本。v0.5起可从统一知识文档入口编辑项目、专题、流程和模板，保存前预览并校验；交接和执行记录使用专用流程。
- **成员与操作记录**：查看授权、最近 50 条管理审计；记录动作、时间和目标，不记录 token 或记忆正文。
- **归档**：保留文档、允许读取、停止写入，可恢复；shared 不可归档。归档不自动改 Agent 默认值，需要管理员按实际用途调整。

页面修改使用最新 SHA 和幂等键。409 后读取最新数据并重新审阅；网络超时或 5xx 保留原请求，显式重试沿用同一键和正文。退出页面会清除待重试请求；已发出的请求仍可能完成，重新连接后先查看服务状态。

## 3. 客户端接入

### 一次性配对新设备

1. 通过目标设备能访问的 HTTPS 地址登录 `/admin`，确认租户。回环 HTTP 只适用于同一台机器。在 **运行概览** 或 **Agent 接入** 点 **添加设备**。需要独立空间时先新建空间。
2. 填写便于识别的设备名称，勾选使用中的空间。写入自动包含读取；至少选一个可写空间。界面最多选择 8 个，默认写入空间排在读取范围首位。建议给设备空间读写，需要通用知识时另勾 `shared` 的**读取**，不要顺手勾共享写入。
3. 生成并复制接入码。在**目标机器的实际运行账号**下执行 `harness pair`，看到提示再粘贴。无需 `init`、`setup`、管理员令牌或 `HARNESS_TOKEN`。命令也接受标准输入；不建议使用位置参数，终端历史和进程列表可能留存。只使用自己从可信后台复制的码，勿发到聊天、AI、工单或日志，使用后清空剪贴板。
4. 返回 `paired` 后可用 `harness doctor` 检查；需要自动匹配项目时在项目根目录运行 `harness bind demo .`。回后台刷新，选择设备即可编辑权限或撤销。**已配对**表示凭据有效，不表示在线。修改权限即时生效，但不会远程重写本地已保存的默认选择。需要换空间时用 `harness --namespace <空间ID> --read-namespaces <空间ID>,shared connect`，只列出有权读取的空间。

同一台机器已有配置时，`pair` 不覆盖原文件。为新身份指定未使用的路径，如 `harness --config /path/to/new-client.json pair`，后续命令及机器人也要使用该路径（或 `HARNESS_CLIENT_CONFIG`）。不要与其他账号、租户或 Agent 共用该文件。设备凭据绑定服务地址、租户和设备 ID，独立保存在配置旁的 `<配置文件>.device` 中，**Unix 为 0600 私有明文文件，Windows 使用当前用户 DPAPI**。不要复制、提交或打包此文件；配置 JSON 和其备份不含令牌。凭据缺失或绑定不符时不会回退到环境令牌。

**失效和恢复**：接入码自签发起 10 分钟内限兑换一次，重启服务或取消配对也会失效；每租户最多 64 个有效待配对请求。关闭窗口只清除显示，仍可在待配对列表取消。若兑换过程中断、目标磁盘写入失败或遗失凭据，先刷新后台确认；若已配对则撤销该设备，若仍待配对则取消，再重新签发。撤销不删除知识、交接或历史审计，也不远程擦除本机文件。静态令牌不受此操作影响。

**接口边界**：管理端 `POST /admin/api/pairings` 按名称和授权签发，`POST /admin/api/pairings/{id}/revoke` 携带最新 `expected_sha256` 取消或撤销；均要求管理认证和 `Idempotency-Key`。同一签发请求仅在仍待配对时可原键重试。`GET /admin/api/overview` 仅返回待配对摘要及已配对设备状态，不返回码或令牌。客户端向 `POST /v1/pair`（多租户 `/v3/tenant/v1/pair` 和 `X-Harness-Tenant`）提交仅含 `code` 的 JSON，不带 Bearer 或 Cookie；服务一次性返回设备令牌及目录。反向代理须转发该路径，避免记录请求和响应正文。无公开自注册，客户端不能自定身份和权限。

### 从后台接入设备

以下为已有静态身份的兼容流程，不需要配对。

1. 登录目标服务的 `/admin`，在运行概览点击 **接入 Agent**。按身份名称、ID 或空间查找。**可接入**只表示配置中存在凭据和可写权限，不表示客户端在线。只有服务明确启用旧版共享凭据时才提供不带 Agent ID 的 `shared` 接入。
2. 没有可写空间时，在 **编辑权限** 中选择工作空间，点 **填入权限表** 核对后保存。也可先新建空间，或从空间的 **成员权限** 选择要添加的身份。快速设置增加该空间的读写、默认读取并设为默认写入；勾选额外读取 `shared` 不会额外授予共享写入，也不会撤销已有权限。创建空间和保存授权是两次独立操作；取消授权表单不会删除已建空间。
3. 回到接入页，核对本设备的写入空间和 1–8 个按顺序检索的空间。调整这里只改变待复制的命令，不会修改服务端授权或已接入的其他设备。多个可写空间没有默认值、默认值已失效时须手选；归档空间可以读取，不能写入。
4. 选择 **复制接入命令**，或用 **复制给 AI** 交给目标机器的 Agent。命令使用当前后台所在的服务地址，使用回环地址打开后台时只适合本机客户端。跨设备请通过实际 HTTPS 地址进入。项目 ID 可留空；填写后在目标项目根目录执行，`--project-root .` 会更新该项目的本机绑定。
5. 在目标运行环境单独注入该身份的 `HARNESS_TOKEN`，不是管理员令牌。生成的命令显式使用这个变量名；若已在使用自定义凭据变量，请先核对 `--token-env`。多身份或多租户请提前指定独立 `HARNESS_CLIENT_CONFIG`，不要复用其他身份的配置。确认地址无误后运行命令；`setup` 向服务重新核验，返回 `connected` 后用 `harness doctor` 检查实际运行环境。复制本身不执行连接，也不包含凭据。

### 手动配置

不同长期 Agent 使用独立配置文件。`init` 只保存自定义 ID 或一次生成的 `agent-<UUID>`，重复初始化复用，不生成 namespace、不注册服务、不读取凭据。显式指定旧 `--namespace` 仅保存未经核验的选择，推荐用 `connect`。

```sh
harness --config /path/to/client.json init --agent-id codex-example
harness --config /path/to/client.json identity
# 配好 URL/token_env 和凭据注入后，查询服务器已有授权。
harness --config /path/to/client.json namespaces
# 以下 ID 替换为管理页面实际创建、授权的 ID。
harness --config /path/to/client.json connect \
  --namespace ns-<实际UUID> --read-namespaces shared,ns-<实际UUID>
```

`connect`查询服务目录，验证身份与每个读取空间，原子合并配置，不创建空间。未授权或不存在的选择不保存。v0.6首次交互配置会展示已授权空间并保存选择；非交互时用明确参数接入，避免机器人等待输入。历史未指定的配置仍由服务决定有效默认值；已有本机选择不会被服务默认值覆盖。更换租户须重新核验，不能复用上一租户的同名空间作为授权证据。

```json
{
  "url": "https://your-harness.example",
  "agent_id": "codex-example",
  "namespace": null,
  "read_namespaces": null,
  "token_env": "HARNESS_CODEX_TOKEN",
  "projects": {}
}
```

CLI 参数 / `HARNESS_AGENT_ID`、`HARNESS_NAMESPACE`、`HARNESS_READ_NAMESPACES` 优先于配置；未选择 namespace 时由服务使用 Agent 默认写入空间（只读 Agent 可用首个默认读取空间）。未绑定身份的旧模式默认 shared。`--agent codex/pi` 是 Session 前缀，与长期 `--agent-id` 含义不同。

## 4. 多空间读取与单空间写入

```sh
harness route --project demo --scenario coding --content
harness --read-namespaces shared,ns-<实际UUID> route --project demo --scenario coding --content
harness --namespace ns-<实际UUID> start --agent pi --native-session-id '<原生任务ID>' \
  --project demo --title '<任务>' --content
```

route/start 对读取范围**统一排序和统一预算**：最多 1 个项目入口、2 份流程、1 个专题，未命中仅返回最多 3 条候选摘要。项目入口按读取空间顺序选首个 ACTIVE 入口；流程与专题全局排名。同逻辑路径跨空间保持独立来源，不拼接正文或默认为覆盖关系；并列首选专题不自动选择。重复专题 ID 须用 `route --topic <id> --topic-namespace <namespace>` 明确来源。返回的正文、候选和 `memory_sources` 都有 `namespace/path`；多空间的引用字段使用 `{namespace,path}`，单空间保留逻辑路径字符串。

显式 `--namespace` 且不带读取列表时，兼容读取本空间及获准的 shared 背景；严格只读一个空间时同时指定 `--read-namespaces <同一ID>`。get/list/health 仍使用单空间视图，获准的 shared 项目/流程可被继承，本空间同路径覆盖；其他空间的 Session、Workstream、日志和执行记录不继承。

每次写入只落到一个空间。用继承记忆的 SHA 更新只创建本空间覆盖，不修改 shared；公共增量需明确 `--namespace shared finish --mode log ...`。不要把专属 Session 的 finish 切到 shared。

记录 start 返回的 `identity.namespace`、Session ID、Workstream SHA 和执行组。未显式传 namespace 时，start 恢复 / finish / abort 会在当前可读取空间中定位已有 Session，并在原空间执行；默认值改变不搬迁任务。多个空间有相同 Session ID 时拒绝猜测，显式带 start 返回的 namespace。原空间已撤权或归档时保存失败，不能改投其他空间；执行记录接口始终显式使用所选工作流空间。

## 5. HTTP、存储和升级

- `GET /v1/namespaces`：返回当前凭据身份、授权空间与默认值；零授权 Agent 也可查询。
- `X-Harness-Namespace`：单次操作空间；`X-Harness-Agent-Id`：必须与凭据一致；route/start 可带逗号分隔 `X-Harness-Read-Namespaces`。
- 管理接口为 `/admin/api/overview`、`/namespaces`、`/namespaces/{id}`、`/agents/{id}`、`/documents`、`/document`；只接受独立管理员凭据，写入需 Idempotency-Key，更新需 expected_sha256。没有跨域授权或通配符权限。
- 文档 API 拒绝 `control/...` 和 `namespaces/...` 物理路径；授权在存储锁内再次核验。历史回执含已撤权空间时禁止重放正文。
- v1 scoped客户端写入前只读核验health，拒绝忽略空间头的旧服务。v0.4 connect/setup确认scoped-v2后，使用独立`/v2/scoped/start|finish|abort|documents`写入口，一次完成身份/授权与事务；不兼容服务失败时不改投v1写入。保留原配置则继续v1。详细口径见[运行指南](OPERATIONS.md)。

shared 继续沿用原逻辑路径，其他文档物理路径为 `namespaces/<id>/<逻辑路径>`。管理事实为 `control/namespaces/*.md`、`control/agents/*.md`、`control/audit/YYYY-MM.md`，与记忆、持久回执同一次原子 HEAD 提交和回滚；不增加数据库。

首次升级导入已有空间/旧授权一次，保持已有 ID 和 shared 数据不变。目录建立后，部署配置不会覆盖页面授权；新增凭据身份默认零授权，不自动新建空间。所有空间与管理记录合计沿用 4096 文档 / 32MiB 容量上限；monthly audit ≤2MiB，达到容量限制会明确报错，不删除历史。

v0.3 在线备份包含空间目录、授权、审计、记忆和回执，**不包含身份凭据、部署身份文件和客户端配置**，这些需独立安全管理。恢复后部署同一批身份绑定才能访问旧授权。产生 control 数据后旧服务/备份工具不兼容，降级须恢复升级前备份；先更新备份工具并在隔离目录演练。

本机实现和验证不等于已发布、部署或切换全局入口；上线使用 GitHub 构建产物，不在小型业务机编译。
