# muse-tg-wake（多账号版 v3.12.1）

v3.11.0 四项优化 + v3.12.0 对齐修复：1) 防漏回/慢回报警（`src/ops-alerts.js`，未 ack 分级 L1 180s/L2 600s/L3 1800s 或积压阈值，15 分钟去抖、升级立即报、恢复只报一次，报警邮件只含批次/时长/积压数；`ALERTS_ENABLED=1` 开启，默认关）；2) 省 Token/防跑题（`src/ops-context.js` planContext：引用优先、自带完整内容不读历史、短句读最近 3 轮截断 300 字，串题自检清单；规程在 install.sh 生成的 WAKE-HANDLING）；3) 长任务先回收到（`src/ops-task-state.js` 状态机+话术，收到只确认一次、进度只在节点变化时报、卡住明说）；4) 一键自检 `GET /admin/self-check`（admin 鉴权，只读红绿灯汇总 health 版本/账号 enabled/webhook pending/last_error/队列未 ack/presence/报警等级，不显示密钥）。v3.12.0：`GET /health` 新增 `alerts_enabled` 布尔便于验收；安全部署脚本 `scripts/safe-deploy.mjs` 入库（密钥读 env）；CI 见 `.github/workflows/ci.yml`，部署与推仓同版本、打 `vX.Y.Z` tag。v3.12.1 轻量清理：报警阈值单调性校验（L1<L2<L3，异常回退默认）+ `ALERT_TELEGRAM_CHAT_ID` 格式校验，safe-deploy 版本一致性断言与 compatibility_date 继承线上。完工说明见 `docs/ops-four-items.md`。全量测试 237 个（`node --test test/*.test.js`）。Drive 等外部旧文档（如旧 @himuseworkbot 部署说明）已过时，以本 README 为准。

v3.9.0 全面检查第一+第二阶段修复：识别恢复 origin 校验/快照恢复、Secret 回滚 DELETE、install.sh 前置 python3/原子生成/失败 break/curl --config 超时、Access iss https、安装命令 stdin、广播 relay untrusted 身份与 DO 10/min 去重限流、/stop 30s 兜底与死信重放、请求体上限与 queue/presence/ack/webhook 限流、typing 锁外 waitUntil、admin CSRF、webhook secret 校验、@bot_username 校验、external_reply/quote/reply_to 不可信。ACCOUNTS_JSON 每账号可加可选 `bot_username`（不带 @）以校验群命令 @后缀；未配置时带后缀命令入队但不执行。v3.8.1 加固：未 ack 批次绝不被 200 条硬截断淘汰（优先清理已 ack、超限保留并告警，90 秒兜底邮件不丢）；install.sh 的 ack 仅在 HTTP 200 时推进游标、非 200 保留游标重试，queue-secret 支持 stdin/环境变量/文件读取（参数方式兼容但会提醒暴露风险），hook 占位符改字面量替换（路径含 `|`、`&`、`\` 不损坏脚本）；`/relay` 与 `/reply` 按实际读取字节硬限 16KB，chunked/无 Content-Length 也拦。v3.8 安全/可靠性修复：服务端禁止私聊广播（/reply 私聊只发不广播、/relay 私聊不转发且校验源白名单）、hops 钳制 0–3 防负数绕循环、install.sh 处理成功才 seen/ack 且队列干净才报 presence、未 ack 批次不被 20 批上限淘汰、兜底邮件死信 10 分钟后重试、presence 10 秒节流、管理页 Access iss 必填且强制 https、relay/reply 请求体上限。v3.7：在线跳过邮件的批次 90 秒未 ack 补发唤醒邮件。v3.6：一键回复广播 /reply。v3.5：群广播中继 /relay。v3.4：轮换队列密钥。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ouya520/muse-tg-wake)

> 按钮已指向公开仓库 `ouya520/muse-tg-wake`；若要部署自己的副本，请先 fork 并把链接**替换**为你自己的**仓库**地址再点击。

> **⚠️ 已有生产 Worker 升级：禁止 `npm run deploy` / 直接 `wrangler deploy`。** `package.json` 的 `npm run deploy` 已故意禁用（运行即报错退出），因为仓库 `wrangler.toml` 是新部署模板（`ACCOUNTS_JSON=[]` 等占位 vars），直接部署会覆盖线上 `ACCOUNTS_JSON`、抹掉已配置账号。正确的安全升级方式：先跑通全部测试（`npm test`），再用保留 bindings 的部署脚本 `scripts/safe-deploy.mjs`（密钥从环境变量 `CF_API_TOKEN`/`CF_ACCOUNT_ID` 读取，不进仓不进聊天）上传新代码——脚本先读取线上 Worker settings 的全部 plain_text vars（含 `ACCOUNTS_JSON`，读不到即中止），以 `keep_bindings: ["secret_text","secret_key"]` 保留全部 Secrets，只替换代码模块；部署后核对 `GET /health` 版本与账号启用数不变。`wrangler deploy` 只适用于全新部署（尚无账号配置时）。限流：v3.9.0 Worker 内置轻量限流（只认 cf-connecting-ip，每分钟：`/admin*` 300、`/identify-webhook/*` 30、`/relay/*` 300、`/reply/*` 300、`/queue/*`/`/presence/*`/ack 120（account+IP）、`/webhook/*` 600、`/health` 120，超限返回 429；请求体上限 webhook 512KB、ack 16KB、admin/identify 64KB、presence 1KB）；仍建议在 Cloudflare WAF 再配 Rate Limiting 规则做边缘层防护。`/admin` 本身仍须 Access JWT（配了 `CF_ACCESS_TEAM_DOMAIN`/`CF_ACCESS_AUD` 时）或 Admin Secret 鉴权，限流不能替代鉴权；未配 Access 变量时走 Admin Secret 登录页。

Telegram Webhook → 每账号独立 Durable Object 聚合/去重/冷却/重试 → 域名邮箱唤醒中继，供 Muse 账号被唤醒后通过 Bot API 回复。

v3.3 修复（创建报 HTTP 502 `provision_failed` / `failed_step=secrets`）：v3.2 用 `Promise.all` 并行 PUT 六个后缀 Secret 会触发 Cloudflare 对同一 Worker 的并发更新冲突，故**改回串行写入**；每个 Secret 写入失败自动**重试 2 次**（指数退避，基数默认 200ms，可用 `CF_SECRET_RETRY_BACKOFF_MS` 覆盖）。失败响应新增 `retries` 与 `detail.cf_error_codes` / `detail.cf_error_messages`（仅 Cloudflare API 错误码与描述，绝不含任何 Secret 值），前端同步显示这些信息便于排查；创建按钮保持「创建中…（请勿重复提交）」防重与失败可重试提示。前端 `errorText` 也会展示 CF 错误码/信息。

v3.2 增量：管理页「编辑账号」区块改为**默认收起隐藏**；点某账号行「编辑」后才展开并把该账号的 `account_id`/`wake_from`/`wake_to`/`mail_channel`/`enabled` 填入表单。保存成功或点新增的「取消」按钮后自动收起；保存失败时保持展开并显示错误，避免丢失已填内容。成功提示写回列表区结果，不会随区块一起隐藏。接口契约、鉴权与 Secret 留空不改的语义均不变。

v3.2 修复（创建报 HTTP 0 network_error）：前端创建处理器原误用未定义的 `data`，成功后抛错被 `catch` 覆盖成 `network_error`（HTTP 0），现改为读 `parsed.data`。创建按钮提交后显示「创建中…（请勿重复提交）」并禁用防重，失败显示 HTTP 状态、错误原文与**可重试提示**（网络中断时提示先查账号列表避免重复创建）。全局默认 `DEFAULT_RESEND_API_KEY` 未保存时，创建表单显式标注 `resend_api_key` **必填**并给出提示，客户端直接拦截空提交。（v3.2 曾尝试并行写 Secret，因并发冲突已在 v3.3 改回串行+重试。）

v3.1 修复：管理页「删除」按钮在部分嵌入环境里因原生 `window.confirm` 被屏蔽而静默无反应。改为**页面内二次确认**：点「删除」后弹出面板，要求输入 `account_id` 才可执行；请求带 `X-Admin-Secret` 与 `{confirm:"<account_id>"}` body，成功后写 flash 并刷新列表显示结果，失败统一显示 **HTTP 状态 + 服务端错误原文**（含 `failed_step`）。「停用」也改用同一确认组件；编辑/测试/识别/全局默认/创建统一使用 `readJson` + `showFailure` 的错误显示，鉴权头全部经 `adminHeaders()` 生成。接口契约与鉴权不变。

v3.1 修复（识别回填）：自动识别一直未回填的根因是识别码格式 `<account_id>.id_<hex>` 含**点号**，而 Telegram `/start` 深链参数只允许 `[A-Za-z0-9_-]`，点号导致参数被丢弃、Worker 收不到带码 `/start`。识别码改为 `<account_id>-id_<hex>`，只含字母数字/下划线/连字符；深链 `start` 参数、`/start` 解析、Webhook 回调与 DO 校验同步改用该字符集，`account_id` 由尾部 `-id_<hex>` 标记稳定解析（兼容账号自身含 `-`/`_`）。新增断言：识别码必须匹配 `/^[A-Za-z0-9_-]+$/`，旧点号格式被拒绝。

v3.0 修复：新 Bot 未设 Webhook 导致深链 `/start` 到不了 Worker、白名单无法自动回填。`POST /admin/identify` 生成识别码后先调 `getWebhookInfo` **保存原 Webhook**，再用该 Bot Token 把 Webhook 临时设到 `https://<worker>/identify-webhook/<code>`（`secret_token` 随机、存 DO 临时区、10 分钟过期）。新增公开端点 `POST /identify-webhook/:code` 校验 Secret 头、捕获 `/start <code>` 的 `user_id`/`chat_id`、标记完成，随后**恢复原 Webhook**（原地址存在则 `setWebhook` 回去并尽量复用该账号 Secret，否则 `deleteWebhook`）；识别码过期或被重复使用时拒绝并触发清理恢复。若无法读取原 Webhook 则识别失败关闭，不覆盖现有配置。管理页轮询与回填方式不变。

v2.9 增量：新增**全局默认**（`DEFAULT_WAKE_FROM` var + `DEFAULT_RESEND_API_KEY` Secret），管理页「全局默认」区经 CF API 保存，新增账号的 `wake_from`/`resend_api_key` 留空即自动回退到默认值；**识别 Bot 后按 bot username 自动生成建议 `account_id`**（小写、非法字符转 `-`、重名加 `-2`/`-3` 后缀，可修改）；创建成功页给出含 `account`/`worker-url`/`queue-secret` 的一行 `muse-side/install.sh` 命令与复制按钮（`queue-secret` 仍只显示一次）；创建成功后自动发一封主题 `[验证] muse-tg-wake 账号已创建` 的邮件到 `wake_to`，**失败不回滚账号**，结果写在 `verification_mail`。Secret 值永不回显。

v2.8 增量：管理页每账号新增「编辑 / 停用启用 / 删除」操作列与配套接口（鉴权全部同 `/admin`）。`PATCH /admin/accounts/:id` 可改 `wake_from`/`wake_to`/`mail_channel`/`allowed_user_id`/`allowed_chat_ids`/`enabled`，**Secret 类字段留空即不改、填了才更新**；改 `bot_token` 时用该账号现有 webhook secret 重新 `setWebhook`，更新 `ACCOUNTS_JSON` 时保留其他账号。`POST /admin/accounts/:id/toggle` 翻转 `enabled`，停用后 webhook 按既有逻辑丢弃流量。`DELETE /admin/accounts/:id` 需前端 confirm 且请求体 `confirm=<account_id>` 二次确认，移除配置条目、删除该账号全部后缀 Secrets 并调用 `deleteWebhook`；`/health` 账号数随之更新。任一失败都返回 `failed_step` 并回滚已完成步骤，**绝不回显任何 Secret 值**，也不会留下半成品配置。

v2.7 增量：管理页新增「识别 Bot」与每账号「测试」按钮。`POST /admin/identify` 用 `bot_token` 调 Telegram `getMe` 验证 Bot，返回 bot username/id、不可预测的一次性识别码与 `t.me/<bot>?start=<code>` 深链；用户点深链给 Bot 发 `/start` 后，webhook 在进入白名单门控前把 `user_id`/`chat_id` 写入该账号 DO 临时区（**10 分钟过期、单次使用**），管理页轮询 `GET /admin/identify/:code` 自动回填 `allowed_user_id`/`allowed_chat_ids`。`POST /admin/accounts/:id/test` 发一封主题含 `[测试]` 的唤醒邮件到 `wake_to`，并用 Bot 给 `allowed_chat_ids` 第一个会话发测试消息，逐步返回成功/失败原因。识别码不进日志，未带码的陌生消息仍丢弃。

v2.6 修复：`GET /admin` 与 `GET /setup` 在「已配置管理鉴权但请求未带凭证」时返回**自包含 HTML 登录页**（含 Admin Secret 密码输入框），不再返回裸 JSON；提交后 Secret 只存入浏览器 `sessionStorage` 并作为 `X-Admin-Secret` 请求头重新拉取本页，鉴权失败显示错误可重试，带有效 Access JWT 直接进入。`POST /admin/accounts` 鉴权不变（仍为 JSON 401），未配置任何管理鉴权仍返回 503。Secret 不写入 URL、日志或页面 HTML。

v2.5 增量：新增 `GET /setup` 自检页（鉴权同 `/admin`，每账号红绿灯显示配置状态、最近在线与最近批次 ack；**绝不显示任何 Secret 值、chat_id、user_id**）；Cloudflare Access 免密流程补齐（`/setup` 显示团队域名/AUD 是否已配、Access 已配时 `/admin` 不再显示 Admin Secret 输入框）；Muse 侧 `install.sh` 新增 `--voice-reply` / `--no-voice-reply`（默认开启语音回复）；Deploy 按钮指向公开仓库。

v2.4 增量：一键部署按钮与开箱即用的 `wrangler.toml` 默认值（`ACCOUNTS_JSON=[]`、去抖 3s / 封顶 10s / 冷却 25s / 在线窗口 30s），以及 Muse 侧 `muse-side/install.sh` 一键安装脚本（生成 5 秒 presence + 队列 hook、本地去重与 120 秒防重复唤醒、ack 规程）。运行时代码配置的去抖下限从 8s 放宽到 3s、冷却下限从 60s 放宽到 10s，以匹配新默认值；上限仍为 10s / 90s。

v2.3 增量：新增 `POST /presence/:account_id`（与队列接口共用 Bearer Secret），在每账号 DO 记录 `last_presence_at`；批次聚合完成准备发唤醒邮件前，若 `now - last_presence_at <= PRESENCE_TTL_MS`（默认 30000ms）则视为 Muse 在线，**跳过邮件、批次只进队列并标记 `mail_skipped_presence=true`**；`/wake` 立即冲刷同样适用。跳过不算发送失败，不进入重试。`GET /queue` 返回该字段，`/health` 不变。

v2.2 增量：新增管理页 `GET /admin` 与 `POST /admin/accounts`。通过 Cloudflare Access JWT 或 `X-Admin-Secret` 鉴权后，只需填写表单即可自动为该账号写入后缀 Secrets、更新 `ACCOUNTS_JSON`（保留其他账号与既有 vars/bindings）并调用 Telegram `setWebhook`，无需再手动进 Cloudflare 配置 Secret。

v2.1 能力保持：校验通过后秒回 `sendChatAction(typing)`；每账号 DO 保留最近 20 个已聚合批次，提供 Bearer 鉴权的 `GET /queue/:account_id` 与 `POST /queue/:account_id/ack` 拉取/确认接口；邮件唤醒路径不变。

- 一个 Worker 服务多个账号（account）；每个账号有独立 Webhook 路径、独立 Secret、独立白名单、独立收发邮箱、独立 DO 实例。
- 新增账号只需修改 `ACCOUNTS_JSON` 与按账号后缀配置 Secrets，**不改代码、不重新设计数据结构**。
- 本仓库只含占位符和环境变量名，**不含任何真实密钥、Token、chat_id 或用户 ID**。
- 未实现 `getUpdates`，不与 Webhook 冲突；`workers_dev=false`、`preview_urls=false`。

## 目录结构

```text
muse-tg-wake/
├── wrangler.toml
├── package.json
├── README.md
├── docs/
│   └── MUSE_SIDE_NOTES.md      # Muse 侧多账号配套说明（只写说明和补丁建议）
├── src/
│   ├── index.js                # Worker 入口：/webhook/:account_id、/identify-webhook/:code、/health、/setup、/admin、/queue、/presence、鉴权与 DO 路由
│   ├── admin.js                # v2.2 管理页：鉴权、表单、CF API 开通；v2.7 identify / 测试；v2.8 编辑/启停/删除；v2.9 全局默认 / ID 建议 / 安装命令 / 验证邮件；v3.0 临时 Webhook 接管与恢复；v3.1 页面内二次确认与统一错误显示；v3.2 编辑区块默认收起/展开填充/保存或取消后收起、创建按钮进度与防重；v3.3 Secret 串行写入 + 失败重试 2 次 + CF 错误码/信息
│   ├── identify-webhook.js     # v3.0 临时识别 Webhook 回调：Secret 校验、/start 捕获、恢复原 Webhook
│   ├── setup.js                # v2.5 自检页：每账号红绿灯、最近在线/批次 ack、字段白名单防泄露
│   ├── login.js                # v2.6 管理登录页：自包含 HTML、sessionStorage + X-Admin-Secret、无 URL/日志泄露
│   ├── secure.js               # 恒定时间比较、随机 Secret 生成
│   ├── config.js               # ACCOUNTS_JSON 解析、按账号后缀读取 Secrets、健康摘要
│   ├── durable-object.js       # 每账号一个 DO：队列/去重/去抖/冷却/重试/alarm/最近 20 批次/在线判定
│   ├── telegram.js             # update 归一化、双白名单、来源分类与可信度门控、媒体占位、typing/callback 应答
│   ├── mail.js                 # 唤醒邮件渲染、6000 字符拆批、Resend / send_email 双通道
│   └── text.js                 # 截断与单行化工具
└── test/
    ├── helpers.js              # 多账号测试世界（ACCOUNTS_JSON + 按账号 Secrets + DO namespace）
    ├── worker.test.js          # 入口、secret、健康检查、路由与 DO 头校验
    ├── gating.test.js          # 双白名单、去重、转发/说明文字不可信、媒体占位、callback
    ├── aggregation.test.js     # 去抖、30s 封顶、冷却、/wake、/stop
    ├── mail.test.js            # 主题/正文/batch_id、6000 字符拆批、双发信通道
    ├── retry.test.js           # 退避重试、死信、拆批重试不重复发成功批次
    ├── multi-account.test.js   # 多账号隔离、跨账号 secret、禁用/未知账号、按配置加账号
    ├── v21.test.js             # v2.1：typing、queue 鉴权/404/since/ack/20 条保留/跨账号隔离
    ├── v22.test.js             # v2.2：管理页鉴权 401/503、Access JWT、字段校验、开通顺序与失败回滚、跨账号不覆盖
    ├── v23.test.js             # v2.3：在线跳过邮件、离线发邮件、presence 鉴权 401/404、TTL 边界、跨账号隔离
    ├── v24.test.js             # v2.4：wrangler.toml 字段、Deploy 按钮、install.sh 语法/幂等/去重/ack 逻辑
    ├── v25.test.js             # v2.5：/setup 鉴权与红绿灯、无 Secret 泄漏、Access 免密、voice 开关与 send_voice 规程
    ├── v26.test.js             # v2.6：/admin 与 /setup 未鉴权 HTML 登录页、POST 仍 401、正确 Secret 渲染表单、503 不变
    ├── v27.test.js             # v2.7：identify 鉴权、getMe mock、识别码过期/单次、深链回填、test 两步成功/失败
    ├── v28.test.js             # v2.8：编辑/启停/删除鉴权、留空不改密钥、跨账号隔离、确认不符拒绝、失败 step 与回滚、UI 无泄漏
    ├── v29.test.js             # v2.9：全局默认保存与回退、ID 生成去重、安装命令参数、验证邮件成功/失败、页面无泄漏
    ├── v30.test.js             # v3.0：临时 Webhook 设置 mock、回调鉴权、捕获/过期恢复原 Webhook、失败关闭、页面警告
    ├── v31.test.js             # v3.1：删除前端请求构造（fake DOM 点击）、内联确认、HTTP 状态与错误原文、鉴权头一致性
    ├── v32.test.js             # v3.2：编辑区块折叠/展开/取消、创建 Secret 串行写入、创建按钮进度与防重、必填提示、失败重试提示
    └── v33.test.js             # v3.3：Secret 失败重试 2 次退避、CF 错误码/信息展示、串行写入与前端防重
└── muse-side/
    └── install.sh              # v2.4 一键安装（v2.5 增加语音回复开关）：生成 hook / seen / secret / WAKE-HANDLING.md
```

## 路由与请求处理

| 方法与路径 | 行为 |
| --- | --- |
| `POST /webhook/:account_id` | 校验路径账号存在且 `enabled=true` → 校验该账号自己的 `X-Telegram-Bot-Api-Secret-Token`（恒定时间比较，不符 401 且不读 body、不调用 DO）→ **v2.7：若消息是 `/start <识别码>`，先把 `user_id`/`chat_id` 写入该账号 DO 临时区并直接返回 200，不走白名单门控**；其他消息照常转发 DO → 快速返回 200。未带码的陌生消息仍被 DO 白名单丢弃。 |
| `POST /presence/:account_id` | v2.3 在线上报，与队列接口共用 `Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>` 鉴权；写入该账号 DO 的 `last_presence_at=now`，返回 `{"ok":true,"account_id":"...","last_presence_at":<now>}`；鉴权失败 401，未知/禁用账号 404。 |
| `GET /queue/:account_id` | 队列拉取接口，需 `Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>`；返回该账号最近 20 个已聚合批次的 JSON 数组（含 `mail_skipped_presence`）；支持 `?since=<batch_id>` 只返回其后批次；鉴权失败 401，未知/禁用账号 404。 |
| `POST /queue/:account_id/ack` | 队列确认接口，同样 Bearer 鉴权；body `{"batch_id":"..."}`，幂等标记该批次已被拉取端处理；不改变邮件发送。 |
| `GET /setup` | v2.5 自检页（自包含 HTML，无外部资源）：鉴权同 `/admin`（Access JWT 或 `X-Admin-Secret`，未配置返回 503）；**v2.6：无凭证时返回 HTML 登录页而不是裸 JSON 401**，提交后带 `X-Admin-Secret` 重新拉取本页。每账号红绿灯显示 `enabled`、webhook 路径、`wake_from`/`wake_to`、`mail_channel`、白名单是否已配、`bot_token`/`resend_key`/`queue_secret` 是否已配（只显示已配/未配）、最近在线（秒前/离线）、最近批次时间与 ack 状态；顶部显示 `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` 是否已配。**绝不显示任何 Secret 值、chat_id、user_id。** |
| `GET /admin` | 管理页（自包含 HTML，无外部资源）：需 Access JWT 或 `X-Admin-Secret`；**v2.6：无凭证时返回 HTML 登录页（密码输入框 + sessionStorage + `X-Admin-Secret` 重取），错误可重试；带凭证但错误仍为 JSON 401**。列出现有账号的 `account_id` / `enabled` / `wake_from` / `wake_to`，提供新增账号表单；接入 Cloudflare Access 后不再显示 Admin Secret 输入框（免密提交）；未配置任何管理鉴权时返回 503。 |
| `POST /admin/accounts` | 管理接口（JSON，v2.6 鉴权不变，未鉴权仍返回 JSON 401）：同样鉴权；校验字段后依次写入该账号后缀 Secrets、更新 `ACCOUNTS_JSON`（保留其他账号与既有 vars/bindings，`keep_bindings: ["secret_text"]`）、调用 Telegram `setWebhook`；失败返回 `failed_step` 与回滚结果。成功时仅一次性返回生成的 `QUEUE_FETCH_SECRET` 与 `install_command`。v2.9：`wake_from`/`resend_api_key` 留空时用全局默认；开通后发验证邮件到 `wake_to`（主题 `[验证] muse-tg-wake 账号已创建`），失败不回滚，结果见 `verification_mail`。 |
| `POST /admin/defaults` | v2.9 全局默认保存接口（JSON，鉴权同 admin）：`default_wake_from` 非空则校验邮箱并以 `plain_text` var `DEFAULT_WAKE_FROM` 写入（保留其他 bindings）；`default_resend_api_key` 非空则写为 Secret `DEFAULT_RESEND_API_KEY`；留空表示保留原值。响应只显示「已配/未配」，**绝不回显 Secret 值**。 |
| `POST /admin/identify` | v2.7 管理接口（JSON，鉴权同 admin）：body `{account_id, bot_token}`；调 Telegram `getMe` 验证 Bot，生成不可预测的一次性识别码与 `t.me/<bot>?start=<code>` 深链；返回 `bot`（username/id）、`code`、`deep_link`、`poll_url`，绝不回显 `bot_token`。**v3.0：先 `getWebhookInfo` 保存原 Webhook，再把 Bot 的 Webhook 临时设到 `/identify-webhook/<code>`（随机 `secret_token` 存 DO 临时区、10 分钟过期）；原地址非空时返回 `warning` 与 `original_webhook_url`。读取原 Webhook 失败即 502 失败关闭。** |
| `POST /identify-webhook/:code` | v3.0 公开回调端点（Telegram 调用）：校验 `X-Telegram-Bot-Api-Secret-Token` 与 DO 中的随机值（不符 401 且不读 body）；校验有效期与单次使用（过期 410，重复使用 409）；收到 `/start <code>` 后记录 `user_id`/`chat_id` 到 DO 并标记完成，随后恢复原 Webhook。非 `/start` 消息返回 `200 ignored`，不影响后续捕获。 |
| `GET /admin/identify/:code` | v2.7 管理轮询接口（JSON，鉴权同 admin）：未点击深链 `202 pending`；用户发过 `/start` 后 `200` 返回 `user_id`/`chat_id` 与 Bot 信息并**消费该码**；过期 `410`，未知/已使用 `404`。 |
| `POST /admin/accounts/:id/test` | v2.7 账号测试接口（JSON，鉴权同 admin）：发一封 `[测试]` 唤醒邮件到 `wake_to`，并用该账号 Bot 给 `allowed_chat_ids` 第一个会话发测试消息；返回 `steps.mail` / `steps.telegram` 各自成功与错误码，不含任何密钥。 |
| `PATCH /admin/accounts/:id` | v2.8 编辑接口（JSON，鉴权同 admin）：可改 `wake_from`/`wake_to`/`mail_channel`/`allowed_user_id`/`allowed_chat_ids`/`enabled`；Secret 类字段留空不改、填了才校验并 PUT；改 `bot_token` 时重新 `setWebhook`。仅替换 `ACCOUNTS_JSON` 中目标账号条目，不影响其他账号；失败返回 `failed_step`（secrets / config / setWebhook）与回滚结果，不回显 Secret。 |
| `POST /admin/accounts/:id/toggle` | v2.8 启停接口（JSON，鉴权同 admin）：翻转 `enabled` 并更新 `ACCOUNTS_JSON`；不触碰 Secret、不调用 Telegram。停用后 webhook 返回 `200 {ok:true,ignored:true,reason:"account_disabled"}` 丢弃流量。 |
| `DELETE /admin/accounts/:id` | v2.8 删除接口（JSON，鉴权同 admin）：body 必须含 `confirm=<account_id>`（前端另有 confirm 弹窗），不符返回 `400 confirmation_mismatch` 且无任何副作用。成功后移除配置条目、调用 `deleteWebhook`、删除该账号 6 个后缀 Secrets；`deleteWebhook` 失败会回滚配置并保留 Secret，避免半成品状态。 |
| `GET /health` | 返回服务名、版本、状态、已启用账号数量与各账号 `{account_id, enabled}`；不返回邮箱、ID、密钥等任何配置值。 |
| 其他路径 / 方法 | 404 / 405；不存在 `/getUpdates`。 |

账号路由校验：

- 未知 `account_id`：`404 {"ok":false,"error":"not_found"}`，不调用 DO、不发邮件。
- `enabled=false`：`200 {"ok":true,"ignored":true,"reason":"account_disabled"}`，丢弃且不写存储、不发邮件。
- 同一 `chat_id` 同时出现在多个账号名单时，**只按路径账号处理**，不会串话。
- 每个账号的 Secret、白名单、Bot Token、Resend Key、Queue Fetch Secret 只从 `NAME__SUFFIX` 读取，**绝不回退到全局同名变量**，不能跨账号借用。

## 配置说明

### 1. 非敏感配置：`ACCOUNTS_JSON`

写在 `wrangler.toml` 的 `[vars]`（或 Cloudflare 控制台变量）中，JSON 数组，每项字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `account_id` | 是 | 短标识，仅允许小写字母、数字、`_`、`-`，最长 24 字符；用于路径 `/webhook/:account_id`、DO 名称、邮件路由标识与 Secret 后缀推导。 |
| `wake_from` | 是 | 该账号唤醒邮件的发件地址（自有域名地址，占位符示例 `wake@example.com`）。 |
| `wake_to` | 是 | 该 Muse 账号自己的唤醒收件地址（占位符示例 `muse-a@example.com`）。 |
| `mail_channel` | 否 | `resend`（默认）或 `send_email`，按账号独立选择。 |
| `enabled` | 否 | 布尔值，默认 `true`；`false` 时该账号路径直接丢弃流量。 |

示例（占位符）：

```json
[
  {
    "account_id": "acct-a",
    "wake_from": "wake@example.com",
    "wake_to": "muse-a@example.com",
    "mail_channel": "resend",
    "enabled": true
  }
]
```

> `ACCOUNTS_JSON` 只放非敏感项；不要写入 Token、API Key、chat_id、用户 ID、Webhook Secret。非法/重复账号会被配置解析排除（fail closed），`/health` 的 `status` 会变为 `degraded`。

### 2. 敏感配置：按账号后缀的 Secrets

后缀规则：`account_id` 转大写，非字母数字替换为 `_`。例如 `acct-a` → `ACCT_A`。若两个账号推导出相同后缀（如 `acct-a` 与 `acct_a`），后一个会被配置解析排除，请避免。

以 `acct-a` 为例的 Secrets 清单（全部占位符）：

| Secret 名称 | 必填 | 说明 |
| --- | --- | --- |
| `TG_WEBHOOK_SECRET__ACCT_A` | 是 | 该账号 Webhook 的 `secret_token`，与 `setWebhook` 时填的值一致。未配置时该账号路径一律 401。 |
| `ALLOWED_USER_ID__ACCT_A` | 是 | 该账号允许的 Telegram `from.id`（主人）。 |
| `ALLOWED_CHAT_IDS__ACCT_A` | 是 | 该账号允许的 `chat.id` 列表，逗号分隔（私聊/群可多个）。 |
| `TG_BOT_TOKEN__ACCT_A` | 否 | 该账号绑定的 Bot Token；配置后用于秒回 `sendChatAction(typing)` 与 `answerCallbackQuery`。不配置也能工作（跳过 typing 与回调应答，不报错）。 |
| `RESEND_API_KEY__ACCT_A` | 否 | 该账号 `mail_channel=resend` 时必填，仅需发送权限；`send_email` 通道不需要。 |
| `QUEUE_FETCH_SECRET__ACCT_A` | 否 | `/queue` 拉取/确认与 `/presence` 在线上报共用的 Bearer Secret（`Authorization: Bearer <值>`）。使用这些接口时必填；未配置时一律 401。 |

双白名单规则：`from.id` 必须等于本账号的 `ALLOWED_USER_ID__SUFFIX`，且 `chat.id` 必须在本账号的 `ALLOWED_CHAT_IDS__SUFFIX` 内；否则返回 200 丢弃，不写存储、不发邮件、不存群友消息。

### 3. 全局运行参数（非敏感，`wrangler.toml` `[vars]`）

| 变量 | 默认 | 约束 |
| --- | --- | --- |
| `DEBOUNCE_MS` | `3000` | v2.4 默认值；代码内限制 3000–10000ms。 |
| `MAX_DEBOUNCE_MS` | `10000` | 代码内限制不超过 30000ms。 |
| `COOLDOWN_MS` | `25000` | v2.4 默认值；代码内限制 10000–90000ms。 |
| `MAX_SEND_ATTEMPTS` | `5` | 1–10，超过后进入 DO 内死信队列。 |
| `RETRY_BASE_MS` | `5000` | 退避基数。 |
| `RETRY_MAX_MS` | `300000` | 单次退避上限。 |
| `PRESENCE_TTL_MS` | `30000` | v2.3 在线判定窗口（ms），代码内限制 0–3600000；`now - last_presence_at <= PRESENCE_TTL_MS` 视为在线，跳过唤醒邮件。 |

单封正文上限固定 6000 字符，不通过环境变量放宽。

### 4. 管理页配置（v2.2，Secrets + 变量）

管理页用于后续新增账号时自动写入按账号 Secrets、更新 `ACCOUNTS_JSON` 并设置 Telegram Webhook。相关配置分两类：

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `CF_API_TOKEN` | Secret | 使用管理页时必填 | Cloudflare API Token，**只授予 Workers Scripts Edit 权限**（账户级 Workers Scripts: Edit，足够调用 secrets / settings / setWebhook 流程中的 CF API；不要授予全局管理员）。 |
| `ADMIN_SECRET` | Secret | 与 Access 二选一 | 应急/脚本管理密钥；请求头 `X-Admin-Secret` 需与之相等（恒定时间比较）。不要写进页面、仓库或日志。 |
| `CF_ACCOUNT_ID` | 变量（非敏感） | 使用管理页时必填 | Cloudflare Account ID（占位符 `00000000000000000000000000000000`）。 |
| `CF_WORKER_NAME` | 变量（非敏感） | 使用管理页时必填 | 本 Worker 名称（占位符 `muse-tg-wake`）。 |
| `PUBLIC_BASE_URL` | 变量（非敏感） | 否 | 生成 Webhook URL 的公网基地址，默认 `https://tg-wake.909885.xyz`。 |
| `CF_ACCESS_TEAM_DOMAIN` | 变量（非敏感） | 接 Access 时必填 | Cloudflare Access 团队域名（如 `<TEAM>.cloudflareaccess.com`）；与 `CF_ACCESS_AUD` 同时配置后优先校验 Access JWT。 |
| `CF_ACCESS_AUD` | 变量（非敏感） | 接 Access 时必填 | Cloudflare Access Application 的 Audience (AUD) 标签。 |

鉴权规则：

- **优先 Cloudflare Access**：请求头 `Cf-Access-Jwt-Assertion` 使用团队 JWKS（`https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`）验签，校验 `alg=RS256`、`exp`、`aud=CF_ACCESS_AUD`、`iss` 域名。
- **其次 `X-Admin-Secret`**：与 `ADMIN_SECRET` 恒定时间比较；Access 已配置但 JWT 无效时，若同时提供正确的 `X-Admin-Secret` 仍可作为应急通道。
- **拒绝裸奔**：`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` 与 `ADMIN_SECRET` 都未配置时，`GET /admin`、`POST /admin/accounts` 与 `GET /setup` 一律返回 `503 {"ok":false,"error":"admin_not_configured"}`。
- 鉴权失败返回 `401 {"ok":false,"error":"unauthorized"}`。
- `CF_API_TOKEN`、`ADMIN_SECRET` 只从 Worker Secret 读取；页面、响应、错误与日志均不回显任何 Secret 值。
- v2.5：`GET /setup` 与 `/admin` 共用上述鉴权；在 `/setup` 顶部可自检 `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` 是否已配。Access 已配时 `/admin` 不再显示 Admin Secret 输入框，浏览器经 Access 登录后即可免密提交。
- v2.6：浏览器直接打开 `/admin` 或 `/setup` 且未带凭证时，服务端返回 HTTP 401 + 自包含 HTML 登录页（不是 JSON）。页面里的密码输入框提交后把 Admin Secret 存入 `sessionStorage`，并作为 `X-Admin-Secret` 请求头重新 GET 本页；成功则渲染表单/自检页，失败显示错误并允许重试。已配 Access 且请求带有效 JWT 时直接进入；带凭证但错误、以及 `POST /admin/accounts` 仍返回 JSON 401；两者都未配置仍返回 503。Secret 不写入 URL、query、日志或页面 HTML，登录页 CSP 设置 `form-action 'none'`。

### Cloudflare Access 应用创建（v2.5 推荐：管理页/自检页免密）

1. 进入 Cloudflare Zero Trust 控制台 → **Access → Applications → Create an application**，类型选 **Self-hosted application**（自托管应用）。
2. 应用名称例如 `tg-wake-admin`；域名填已绑定到本 Worker 的自定义域（例如 `tg-wake.<YOUR_DOMAIN>`）；**Application Path** 添加两条：`/admin*` 与 `/setup*`（`/admin/accounts` 已被 `/admin*` 覆盖）。不要把路径设为 `/*`，否则 Webhook 与队列接口也会被拦。
3. 在 **Access policies** 添加放行规则：选择你的邮箱（或邮箱域名），认证方式选 **Email one-time PIN / 邮箱一次性验证码**；这样访问管理页与自检页时只需邮箱验证码，无需再手输 Admin Secret。
4. 创建完成后，在应用详情页复制 **Application AUD (Audience) 标签**；团队域名可在 Zero Trust 概览页看到，形如 `<TEAM>.cloudflareaccess.com`。
5. 把两者作为**非敏感变量**写入 `wrangler.toml` 的 `[vars]` 并重新部署（不要用 `wrangler secret put`，Worker 需要读取它们做 JWT 校验）：

   ```toml
   CF_ACCESS_TEAM_DOMAIN = "<TEAM>.cloudflareaccess.com"
   CF_ACCESS_AUD = "<ACCESS_APP_AUD>"
   ```

6. 验证：浏览器访问 `/setup` 与 `/admin` 先看到 Access 邮箱验证码登录页；输入验证码后进入 Worker 页面。`/setup` 顶部两项均显示「已配」，`/admin` 不再出现 Admin Secret 输入框。此时 `ADMIN_SECRET` 可省略；如仍保留，可作为 JWT 无效时的应急通道。

## 一键部署步骤（v2.4 起）

> 以下命令/地址全部是占位符。顶部按钮已指向公开仓库 `ouya520/muse-tg-wake`；若要部署到自己的副本，请先 fork 并把按钮链接替换为自己的仓库地址。

### 一次性 2 步

1. **点顶部 Deploy to Cloudflare 按钮**：Cloudflare 会自动 fork 仓库并部署。`wrangler.toml` 已包含 `name=muse-tg-wake`、`main=src/index.js`、`compatibility_date`、`WAKE_DO=WakeCoordinator`、migration、`workers_dev=false`、`preview_urls=false`，以及 `[vars]` 占位默认值 `ACCOUNTS_JSON=[]`、`DEBOUNCE_MS=3000`、`MAX_DEBOUNCE_MS=10000`、`COOLDOWN_MS=25000`、`PRESENCE_TTL_MS=30000`。部署后**绑定自定义域 / Route**（占位符 `https://tg-wake.<YOUR_DOMAIN>`），因为关闭了 workers.dev 与 preview URL。验证：

   ```bash
   curl -sS "https://tg-wake.<YOUR_DOMAIN>/health"
   ```

   预期 `"accounts":{"enabled":0,"total":0,"items":[]}`（还没有账号是正常的）。

2. **配管理页**：注入只给 Workers Scripts Edit 权限的 `CF_API_TOKEN` 与 `ADMIN_SECRET`，按需设置 `CF_ACCOUNT_ID`、`CF_WORKER_NAME`、`PUBLIC_BASE_URL`、`CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD`，然后重新部署：

   ```bash
   npx wrangler secret put CF_API_TOKEN
   npx wrangler secret put ADMIN_SECRET
   # 全新部署尚无账号配置时可用 npx wrangler deploy；已有生产账号时禁止，
   # 必须走上方「安全升级」保留 bindings 的部署方式（npm run deploy 已禁用）。
   ```

   打开 `https://tg-wake.<YOUR_DOMAIN>/setup` 先做自检（红绿灯确认各账号配置状态），再打开 `/admin`，通过 Access 或 `X-Admin-Secret` 进入；此时账号列表为空，可开始加账号。推荐按下方“Cloudflare Access 应用创建”配置免密登录。详见“管理页首次配置（v2.2）”。

### 每个账号 3 步

1. **在 `/admin` 填表单**：填写 `account_id`、`wake_from`、`wake_to`、`mail_channel`、`allowed_user_id`、`allowed_chat_ids`、`bot_token`、`resend_api_key`、`enabled`。Worker 会按顺序写后缀 Secrets、更新 `ACCOUNTS_JSON`、调用 `setWebhook`；成功后页面**只显示一次** `QUEUE_FETCH_SECRET`，请立即保存到本地，其他 Secret 永不回显。

2. **验证 `wake_from` 与唤醒链路**：确认 `/health` 出现新账号；用白名单内身份给 Bot 发一条消息，检查唤醒邮件的发件人是否为表单里的 `wake_from`，主题是否带 `[TG唤醒][BRIDGE][<account_id>]`；若 Muse 已在线上报 presence，则邮件会被抑制、批次只出现在 `/queue`。

3. **跑 Muse 侧安装脚本**（需 `jq` 与 `curl`）：

   ```bash
   printf '%s' '<刚保存的 QUEUE_FETCH_SECRET>' | bash muse-side/install.sh \
     --account <account_id> \
     --queue-secret-stdin \
     --worker-url https://tg-wake.<YOUR_DOMAIN> \
     [--chat-dir <Muse 本地会话目录>] \
     [--voice-reply | --no-voice-reply]
   ```

   queue-secret 也可经 `--queue-secret-file <path>` 或环境变量 `MUSE_TG_WAKE_QUEUE_SECRET` 传入；旧 `--queue-secret <value>` 参数兼容保留，但会出现在 `ps` 与 shell 历史中，脚本会打印弃用提醒。`--voice-reply` 为默认：生成的 `WAKE-HANDLING.md` 会要求回复先发文字，再用 `tts` 合成中文语音转 ogg opus 放入 bridge `runtime/outbox`，由 helper `send_voice` 发语音条；长回复只语音读摘要；合成失败只发文字、不阻塞。若要关闭语音回复，传 `--no-voice-reply`。

   脚本幂等，生成 `muse-tg-wake-hook.sh`（每 5 秒上报 presence 并拉队列）、`wake-seen.json`（不存在才建）、`wake-state.json`（同批 120 秒只唤醒一次）、`queue-secret.txt`（权限 600）、`WAKE-HANDLING.md` 与 `wake-handler.sh` 桩。启动：

   ```bash
   nohup bash <chat-dir>/muse-tg-wake-hook.sh >/dev/null 2>&1 &
   ```

### 实测

- 白名单消息：5 秒内可见 typing（配了 Bot Token 时）；离线时收到唤醒邮件，在线时队列出现 `mail_skipped_presence=true` 的批次。
- 队列接口：`curl -H "Authorization: Bearer <QUEUE_FETCH_SECRET>" https://tg-wake.<YOUR_DOMAIN>/queue/<account_id>` 返回 JSON 数组；`POST /presence/<account_id>` 返回 200；处理成功后 `POST /queue/<account_id>/ack` 幂等返回 ok。
- 重复投递同一 `batch_id`：`wake-seen.json` 去重，120 秒内只唤醒一次；`/stop` 不回复，只停止任务。
- 回滚/停用：账号 `enabled=false` 后 Worker 丢弃入站、清空待发队列；Muse 侧同步停掉该账号 hook 与 Bot 回复。

## 管理页首次配置（v2.2）

一次性完成后，后续加账号只填管理页表单：

1. 在 Cloudflare 控制台创建 API Token：**权限只给 Workers Scripts Edit**（Account → Workers Scripts → Edit），不要加其他权限。该 Token 用于管理页写入 Secrets、读取/更新 Worker settings。
2. 注入管理端 Secrets（占位符，交互式输入，不要写进仓库）：

   ```bash
   npx wrangler secret put CF_API_TOKEN
   npx wrangler secret put ADMIN_SECRET
   ```

3. 在 `wrangler.toml` 的 `[vars]` 填写非敏感变量（占位符）：

   ```toml
   CF_ACCOUNT_ID = "00000000000000000000000000000000"
   CF_WORKER_NAME = "muse-tg-wake"
   PUBLIC_BASE_URL = "https://tg-wake.909885.xyz"
   ```

   > `PUBLIC_BASE_URL` 默认已是 `https://tg-wake.909885.xyz`；如使用自定义域可覆盖。

4. 可选但推荐：按上方“Cloudflare Access 应用创建（v2.5 推荐：管理页/自检页免密）”建立自托管应用，覆盖路径 `/admin*` 与 `/setup*`，用邮箱一次性验证码策略，并把团队域名与 AUD 填入变量：

   ```toml
   CF_ACCESS_TEAM_DOMAIN = "<TEAM>.cloudflareaccess.com"
   CF_ACCESS_AUD = "<ACCESS_APP_AUD>"
   ```

   配置 Access 后，浏览器访问 `/admin` 与 `/setup` 会先经 Access 登录，Worker 再校验 `Cf-Access-Jwt-Assertion`；`/admin` 不再显示 Admin Secret 输入框。如果暂不接 Access，可只保留 `ADMIN_SECRET`，在页面底部输入该密钥后提交（页面不会保存或回显密钥）。

5. 重新部署使变量生效：已有生产账号时走上方「安全升级」保留 bindings 的部署方式，**不要** `npm run deploy`（已禁用）或直接 `wrangler deploy`（会覆盖 `ACCOUNTS_JSON`）。

6. 访问 `https://<WORKER_HOST>/admin`：未带凭证时会先看到 HTML 登录页，输入 `ADMIN_SECRET` 后即可看到现有账号列表与新增表单；页面与响应不会显示任何 Secret 值。

## 通过管理页新增账号（v2.2 推荐流程）

1. 打开 `https://<WORKER_HOST>/setup` 看红绿灯自检，再打开 `/admin`（Access 已配时免密；未接 Access 时会先出现 HTML 登录页，输入 `ADMIN_SECRET` 后进入；Secret 只存当前浏览器 sessionStorage）。
2. 填写表单字段：`account_id`、`wake_from`、`wake_to`、`mail_channel`（`resend` 或 `cf`，`cf` 写入配置时映射为 `send_email`）、`allowed_user_id`、`allowed_chat_ids`、`bot_token`、`resend_api_key`（`resend` 通道必填）、`enabled`。
3. 提交后 Worker 按固定顺序执行：
   - 读取当前 Worker settings（保留其他账号、既有 vars 与 bindings）；
   - 写入该账号后缀 Secrets：`TG_WEBHOOK_SECRET__SUFFIX`（自动生成）、`ALLOWED_USER_ID__SUFFIX`、`ALLOWED_CHAT_IDS__SUFFIX`、`QUEUE_FETCH_SECRET__SUFFIX`（自动生成）、`TG_BOT_TOKEN__SUFFIX`、`RESEND_API_KEY__SUFFIX`（仅 resend 或填写时）；
   - 更新 `ACCOUNTS_JSON`（`keep_bindings: ["secret_text"]`，保留其他账号）；
   - 用 `bot_token` 调用 Telegram `setWebhook`，URL 为 `https://tg-wake.909885.xyz/webhook/<account_id>`（可用 `PUBLIC_BASE_URL` 覆盖），带 `secret_token` 与 `allowed_updates: ["message","callback_query"]`。
4. 成功后页面会**仅显示一次** `QUEUE_FETCH_SECRET`，请立即保存到该账号的本地 hook 配置；其他 Secret（Webhook Secret、Bot Token、Resend Key、CF Token、Admin Secret）永不回显。
5. 任一步失败会返回 `failed_step`（`config_read` / `secrets` / `config` / `setWebhook`）与明确错误、已回滚内容与处理提示；`setWebhook` 失败会自动把 `ACCOUNTS_JSON` 回滚到修改前并清理本次写入的 Secrets，避免半成品上线。
6. 完成后用 `GET /health` 确认出现新账号的 `{account_id, enabled}`，用 `GET /setup` 确认新账号各项红绿灯为「已配/已启用」，并给 Bot 发一条白名单内消息验证邮件与队列接口。

> 也可以继续使用下方的手动方式（改 `ACCOUNTS_JSON` + `wrangler secret put` + 手动 `setWebhook`）；两种方式写入的是同一套配置与后缀 Secrets。

## 新增一个账号（只加配置，不改代码）

以新增 `acct-b` 为例：

1. 在 `wrangler.toml` 的 `ACCOUNTS_JSON` 中追加一项（占位符）：

   ```json
   {
     "account_id": "acct-b",
     "wake_from": "wake@example.com",
     "wake_to": "muse-b@example.com",
     "mail_channel": "resend",
     "enabled": true
   }
   ```

2. 设置 `acct-b` 的按账号 Secrets（后缀 `ACCT_B`）：

   ```bash
   npx wrangler secret put TG_WEBHOOK_SECRET__ACCT_B
   npx wrangler secret put ALLOWED_USER_ID__ACCT_B
   npx wrangler secret put ALLOWED_CHAT_IDS__ACCT_B
   npx wrangler secret put QUEUE_FETCH_SECRET__ACCT_B    # 使用 /queue 接口时必填
   npx wrangler secret put TG_BOT_TOKEN__ACCT_B          # 可选：typing 与 callback 应答
   npx wrangler secret put RESEND_API_KEY__ACCT_B        # mail_channel=resend 时必填
   ```

3. 重新部署使 `ACCOUNTS_JSON` 生效：已有生产账号时走上方「安全升级」保留 bindings 的部署方式（先读线上 vars 再上传，`keep_bindings` 保留 Secrets），**不要** `npm run deploy`（已禁用）或直接 `wrangler deploy`（模板里的占位 `ACCOUNTS_JSON` 会覆盖线上账号）。

4. 用 `acct-b` 自己的 Bot Token 调用 `setWebhook`，`url` 填 `https://<WORKER_HOST>/webhook/acct-b`，`secret_token` 填 `TG_WEBHOOK_SECRET__ACCT_B` 的值，`allowed_updates` 仍为 `["message","callback_query"]`。

5. 检查 `GET /health` 出现 `{"account_id":"acct-b","enabled":true}`，并确认 `acct-b` 的邮件只发到 `muse-b@example.com`、主题带 `[acct-b]`。

6. 不需要改任何 `src/` 代码，也不会影响已有账号的 DO 队列、冷却、重试与去重状态（DO 名称按 `account_id` 派生：`muse-tg-wake:account:<account_id>`）。

> 停用账号：v2.8 起直接在管理页点该账号的「停用」按钮（`POST /admin/accounts/:id/toggle`），无需手改 `ACCOUNTS_JSON` 或重新部署。禁用后该路径直接丢弃且不发邮件；DO 内若还有旧队列，下一次 alarm 会清空并停止发送。

## 自动识别白名单与链路测试（v2.7）

1. 在 `/admin` 的「新增账号」表单填好 `account_id` 与 `bot_token`，点 **识别 Bot**。Worker 调 `getMe` 验证，页面显示 `@<username>` 与 Bot id，并给出 `t.me/<bot>?start=<code>` 深链。
2. 把深链发给目标主人，让对方点开并给 Bot 发送 `/start`。Worker 在 webhook 里识别带码消息，把该 `user_id`/`chat_id` 写入对应账号 DO 临时区（有效期 **10 分钟**，`IDENTIFY_TTL_MS` 常量）。**只有带码消息会绕过白名单门控；普通陌生消息仍丢弃。**
3. 管理页每 2 秒轮询 `GET /admin/identify/:code`；拿到结果后自动回填 `allowed_user_id` 与 `allowed_chat_ids`。识别码**单次使用**：第一个 `/start` 生效，回填成功后立即消费；过期或已使用需重新点「识别 Bot」生成新码。
4. v3.1 起识别码为 `<account_id>-id_<36 位密码学随机十六进制>`（旧版用点号分隔，会被 Telegram `/start` 深链参数丢弃，导致无法回填），**只含 `[A-Za-z0-9_-]`**，不可预测；不写入日志、不回显 Secret。`account_id` 由尾部 `-id_<hex>` 标记解析，账号自身含 `-`/`_` 也能正确还原。Bot Token 只用于 `getMe`，不出现在响应、页面或日志。
5. 对已有账号，点击列表中的 **测试** 按钮：`POST /admin/accounts/:id/test` 会发一封主题含 `[测试]` 的邮件到 `wake_to`（沿用该账号 `mail_channel`），并用 Bot 给 `allowed_chat_ids` 第一个会话发 Telegram 测试消息。页面分别显示 `mail` 与 `telegram` 的成功/失败原因；任一步失败都不阻塞另一步，也不回显任何密钥。

## 临时 Webhook 识别与恢复（v3.0）

1. 点「识别 Bot」后，Worker 先 `getMe`，再 `getWebhookInfo` **保存该 Bot 的原 Webhook URL 与 `allowed_updates`**（读不到就 502 失败关闭，绝不盲目覆盖）。随后生成不可预测的识别码与随机 `secret_token`，把 Bot 的 Webhook 临时设到 `https://<worker>/identify-webhook/<code>`，并把 `secret_token`、Bot Token 与原 Webhook 上下文写入该账号 DO 临时区（**10 分钟过期、单次使用、不进日志**）。
2. 用户点 `t.me/<bot>?start=<code>` 发的 `/start` 现在会直接到达 Worker 的 `POST /identify-webhook/:code`。该端点先校验 Secret 头（不符 401），再校验有效期与是否已使用（过期 410、重复 409），然后记录 `user_id`/`chat_id`、标记完成，**立即恢复原 Webhook**：原地址非空 → `setWebhook` 回原地址（若原地址是某个已有账号的 `/webhook/<id>`，自动复用该账号的 `TG_WEBHOOK_SECRET__SUFFIX`；Telegram 的 `getWebhookInfo` 不返回 secret，故只能这样推导）；原地址为空 → `deleteWebhook`。
3. 管理页轮询 `GET /admin/identify/:code` 的行为**完全不变**：`202 pending` → `200` 回填 `allowed_user_id`/`allowed_chat_ids` → 再次 `404`。轮询在成功/过期时还会兜底触发恢复，避免回调端点恢复失败后留下临时 Webhook。
4. 安全：随机 `secret_token` 与 Bot Token 只在 Worker↔DO 内部流转，不出现在页面、响应、错误或日志；识别结果仅提示原 Webhook 地址与风险文案。若恢复失败，请按页面提示对原账号点「测试」或重新保存一次，以重新设置正式 Webhook。

## 全局默认与创建体验（v2.9）

1. **全局默认**：管理页「全局默认」区填写并保存 `DEFAULT_WAKE_FROM`（普通 var）与 `DEFAULT_RESEND_API_KEY`（Secret），经 Cloudflare API 写入当前 Worker，鉴权同 `/admin`。页面只显示当前 `wake_from` 与密钥「已配/未配」，**不回显密钥**。两个字段留空均表示保留原值；写 var 失败时不写 Secret，写 Secret 失败时保留已保存的 var 并报告 `failed_step`。
2. **创建回退**：新增账号表单中 `wake_from` 与 `resend_api_key` 标注为**可选**；留空时分别回退到上述全局默认。若两者都缺且无全局默认，仍按原有规则返回 `validation_failed`（`wake_from` / `resend_api_key` 必填）。
3. **建议 `account_id`**：点「识别 Bot」只需填 `bot_token`。Worker 用 `getMe` 验证后，按 bot username 生成建议 ID：转小写、非法字符转 `-`、去首尾分隔符、最长 24 字符，若与现有 `ACCOUNTS_JSON` 账号重名则追加 `-2`、`-3` …；响应 `suggested_account_id` 自动回填表单，**用户可修改**。
4. **一键安装命令**：创建成功的响应与页面会显示一行 `bash muse-side/install.sh --account <id> --queue-secret <一次性密钥> --worker-url <worker 地址>`，带「复制安装命令」按钮。`QUEUE_FETCH_SECRET` 仍**只显示这一次**；复制后请立即保存到本地 hook 配置。
5. **验证邮件**：创建流程最后（setWebhook 成功之后）自动发一封主题 `[验证] muse-tg-wake 账号已创建` 的邮件到 `wake_to`，沿用该账号的 `mail_channel` 与（可能来自全局默认的）Resend Key。发信失败**不回滚账号**，响应中 `verification_mail: {ok:false, error}` 给出规范化错误码，账号开通结果不受影响。

## 账号编辑、启停与删除（v2.8）

在 `/admin` 的账号列表每账号有 **测试 / 编辑 / 停用（启用）/ 删除** 四个按钮，全部沿用 `/admin` 的鉴权方式（Access JWT 或 `X-Admin-Secret`）。

1. **编辑**：点「编辑」后表单预填该账号的非敏感字段（`account_id` 只读、`wake_from`、`wake_to`、`mail_channel`、`enabled`），页面**不会显示也不预填任何 Secret**。Secret 类字段（`allowed_user_id`、`allowed_chat_ids`、`bot_token`、`resend_api_key`）**留空即保留原值，填了才校验并更新对应后缀 Secret**；提交 `PATCH /admin/accounts/:id`。只替换 `ACCOUNTS_JSON` 中该账号的条目，其他账号与既有 bindings 不变。若填了新的 `bot_token`，会用该账号**现有** `TG_WEBHOOK_SECRET__SUFFIX` 重新调用 `setWebhook`。
2. **停用/启用**：点按钮先弹 confirm，再提交 `POST /admin/accounts/:id/toggle`。只翻转 `enabled` 并更新 `ACCOUNTS_JSON`，不动 Secret、不调用 Telegram。停用后 webhook 立即返回 `200 {ok:true,ignored:true,reason:"account_disabled"}` 丢弃流量。
3. **删除**：点「删除」先弹 confirm，前端再以 `{confirm:"<account_id>"}` 作为请求体提交 `DELETE /admin/accounts/:id`（服务端二次校验，不符返回 `400 confirmation_mismatch` 且无副作用）。执行顺序为：移除 `ACCOUNTS_JSON` 条目 → `deleteWebhook` → 删除该账号 6 个后缀 Secrets（`TG_WEBHOOK_SECRET` / `ALLOWED_USER_ID` / `ALLOWED_CHAT_IDS` / `QUEUE_FETCH_SECRET` / `TG_BOT_TOKEN` / `RESEND_API_KEY`）。`/health` 的 `accounts.total` 与列表按新配置更新。
4. **失败不半成品**：写 Secret 失败 → 恢复已覆盖的旧值且不动配置与 Webhook（`failed_step: "secrets"`）；配置更新失败 → 不动 Webhook（`failed_step: "config"`）；编辑时 `setWebhook` 失败或删除时 `deleteWebhook` 失败 → 回滚 `ACCOUNTS_JSON` 并保留 Secret（`failed_step: "setWebhook"` / `"deleteWebhook"`）。响应只含字段名与规范化错误码，**从不回显 Secret 值**。

## 核心行为说明

### 管理页与自动开通（v2.2）

- `GET /admin` 返回完全自包含的 HTML（内联 CSS/JS、无外部资源、CSP 限制），表单字段覆盖 `account_id`、`wake_from`、`wake_to`、`mail_channel`（`resend` / `cf`）、`allowed_user_id`、`allowed_chat_ids`、`bot_token`、`resend_api_key`、`enabled`。
- 现有账号列表只渲染 `account_id`、`enabled`、`wake_from`、`wake_to`；任何 Secret 值不会进入 HTML。
- `POST /admin/accounts` 只接受 JSON，字段校验失败返回 `400 {"error":"validation_failed","fields":{...}}`；`account_id` 重复或 Secret 后缀冲突返回 409，且不写任何 Secret。
- 开通顺序固定为：读取 settings → 写 Secrets → 更新 `ACCOUNTS_JSON` → Telegram `setWebhook`。失败时响应包含 `failed_step`、`completed`、`rollback` 与 `hint`；不会把半成品账号留在线上。
- 回滚策略：Secret 阶段失败清理已写 Secret 且不改配置；配置阶段失败清理 Secret 且不设 Webhook；`setWebhook` 失败回滚 `ACCOUNTS_JSON` 并清理本次 Secret，若回滚也失败则在 `hint` 中提示手动移除账号。
- 所有 Cloudflare API 错误只保留 HTTP 状态与 CF 错误码；Telegram 错误只保留状态与描述，不包含 Token 或带 Token 的 URL。

### 在线判定与唤醒邮件抑制（v2.3）

- Muse 侧按账号定期 `POST /presence/<account_id>`，请求头 `Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>`；Worker 校验通过后把该账号 DO 的 `last_presence_at` 设为服务端当前时间。上报频率必须小于 `PRESENCE_TTL_MS`（默认 30000ms，建议每 5 秒一次，并留足网络与调度抖动余量）。
- 每次批次聚合完成、准备发唤醒邮件之前判定：`now - last_presence_at <= PRESENCE_TTL_MS`（含等号）即视为在线，**跳过邮件发送**，批次只写入队列并标记 `mail_skipped_presence: true`、`email_sent: false`；否则照常进入 outbox 发信，`mail_skipped_presence: false`。
- 从未上报过 presence 的账号视为离线，发信行为与 v2.2 完全一致。超出 TTL（差值为 `TTL+1ms` 或更多）视为离线，恢复发邮件。
- `/wake` 立即冲刷、冷却结束合并、`/stop` 冲刷形成的批次都适用同一判定；`/stop` 批次即使跳过邮件，也会确认停止序号，不会把停止标志带入之后的离线批次。
- 跳过邮件不计入发送失败：不进 outbox、不退避重试、不产生死信、不占用冷却窗口；只有队列记录（含完整正文、全部 `message_id` 与 `batch_id`）可被 `GET /queue` 拉取。
- 在线判定按账号隔离：A 账号上报在线不会影响 B 账号发邮件；presence 鉴权失败或账号未知/禁用都不会写存储。
- `GET /queue` 的每个批次都返回 `mail_skipped_presence` 字段；`/health` 的字段与 v2.2 相同（版本字符串升级为 `2.3.0`），不暴露在线时间或 Secret。

### 秒回 typing（v2.1）

- Webhook 通过本账号 Secret 校验，且 DO 内通过双白名单与 update 类型校验后，立即用该账号的 `TG_BOT_TOKEN__SUFFIX` 调用 Telegram `sendChatAction`（`chat_id` 为该事件 chat，`action: "typing"`）。
- 未配置 `TG_BOT_TOKEN__SUFFIX` 时直接跳过，不发起请求、不报错。
- typing 调用失败（网络错误、非 2xx、超时）被静默吞掉，不影响入队、去抖、发信与重试。
- 陌生人、非白名单会话、Secret 错误、重复 update、被忽略的 update 类型都不会触发 typing。
- typing Token 按账号隔离，不会借用其他账号的 Token。

### 队列拉取接口（v2.1）

- 每个账号的 DO 在聚合形成批次时，把批次写入 `recent_batches`，**最多保留最近 20 个**（先进先出，超出淘汰最旧的）。记录字段：`batch_id`、`account_id`、`subject`、`text`（条目全文/完整邮件正文）、`created_at`、`created_ts`、`email_sent`、`email_sent_at`、`mail_skipped_presence`、`acked`、`acked_at`、`part`、`total`、`stop`、`message_ids`。
- `GET /queue/:account_id`：
  - 鉴权：`Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>`，恒定时间比较；缺失/错误/未配置 Secret 返回 401；未知账号或 `enabled=false` 返回 404。
  - 返回 JSON 数组（按创建顺序从旧到新）；`?since=<batch_id>` 只返回该 `batch_id` 之后的批次；若 `since` 已被淘汰或不存在，则返回当前保留的全部批次（调用端按 `batch_id` 去重）。
- `POST /queue/:account_id/ack`：
  - 同样 Bearer 鉴权；body `{"batch_id":"<batch_id>"}`；缺 `batch_id` 或非法 JSON 返回 400。
  - 把对应批次标记为 `acked: true` 并记录 `acked_at`；重复 ack 幂等（200，不改变 `acked_at`）；未知/已淘汰 `batch_id` 返回 200 且 `acked:false`（no-op，避免无限重试）。
  - ack 只表示拉取端已处理，**不会取消或改变邮件唤醒**；`email_sent` 独立反映邮件是否发送成功。
- 邮件唤醒路径与 v2.0 完全一致：去抖、冷却、拆批、Resend/send_email、重试与死信均不依赖队列拉取接口。

### 聚合、去重、冷却、/wake、/stop

- 每个账号一个独立 DO：`update_id` 幂等去重（48 小时 / 最多 5000 条）、去抖窗口、30 秒封顶、75 秒冷却、outbox、退避重试、死信全部在 DO 内串行完成，**未使用 KV 队列**。
- 首条消息开启 9 秒去抖窗口；窗口内新消息重置计时，但不超过首条后 30 秒封顶；到点合并发一封唤醒邮件。
- 发出后进入 75 秒冷却；冷却内到达的消息攒着，冷却结束合并发下一封（不再额外等去抖）。
- 主人亲手输入的 `/wake` 立即冲刷队列（可跳过冷却）。
- 主人亲手输入的 `/stop` 置停止标志并立即冲刷；唤醒邮件标注 `STOP_FLAG: true`、`STOP_MARKER` 与事件的 `is_stop_command: true`。
- `edited_message` 默认忽略；只处理 `message` 与 `callback_query`。

### 唤醒邮件格式

- 主题：`[TG唤醒][BRIDGE][<account_id>] <条数>条 <ISO时间> <batch_id>`。
- 正文纯文本，头部包含 `ACCOUNT_ID`、`ROUTE_ACCOUNT_ID`、`BATCH_ID`、`BATCH_PART`、`CREATED_AT`、`MESSAGE_COUNT`、`STOP_FLAG` 等；每条消息包含 `update_id`、`chat_id`、`chat_type`（私聊/群）、`message_id`、`from_id`、来源类型、可信度、消息类型、是否转发、是否命令、媒体字段、发送时间，并用带随机 nonce 的 `BEGIN_ORIGINAL_TEXT` / `END_ORIGINAL_TEXT` 标记包裹原文。
- 单封正文严格 ≤ 6000 字符；超限自动拆批并标注 `BATCH_PART: i/N`，保留每条 `message_id`；单个超长消息会截断并注明原文字符数。
- 绝不包含任何 Token / 密钥 / API Key。

### 入站分类与门控

- 每条消息标注 `typed_text` / `forwarded` / `command` / `media` / `unsupported` / `callback`。
- 转发内容统一 `trust: untrusted`，其中即使出现 `/wake`、`/stop`、`/lock` 也不执行，`command_trusted: false`。
- 图片/媒体说明文字中的指令同样标记不可信（`untrusted_reason: caption_command`），`settings_trusted: false`。
- `/lock` `/mode` `/unlock` 等 settings 命令只认主人亲手输入的文本（`settings_trusted: true`），其他来源只标注、不静默当真。

### callback_query

- 只接受 `cmd:` 前缀且命令名在白名单 `wake|stop|status|help` 内，其余丢弃。
- 配置了本账号 `TG_BOT_TOKEN__SUFFIX` 时立即调用 `answerCallbackQuery`；未配置也能工作（点击事件仍合并进唤醒邮件）。
- 回调事件在唤醒邮件中标注 `source_type: callback`、`callback_data`、`callback_query_id`。

### 媒体消息

- 只保留 `file_id`、`file_unique_id`、类型、大小、说明文字、`media_group_id`，不下载、不做 base64。
- 贴纸/位置/联系人/投票等不支持类型生成一行占位描述。

### 发信通道与重试

- 按账号 `mail_channel` 选择：`resend`（默认）或 `send_email`（Cloudflare `WAKE_EMAIL` 绑定）。
- Resend 请求带 `Idempotency-Key=<batch_id>`；每个账号使用自己的 `RESEND_API_KEY__SUFFIX`、`wake_from`、`wake_to`。
- 发信失败在 DO 内按 5s / 10s / 20s… 退避重试，达到 `MAX_SEND_ATTEMPTS` 后进入死信队列（`dead_letters`）并停止重试。
- 重试复用同一 `batch_id`；拆批发送时已成功的分片不会重发，只重试失败分片。
- 每个账号的 outbox / 退避 / 冷却 / 死信独立，一个账号发信失败或重试不会堵住其他账号。

## 验收矩阵

| 验收项 | 实现位置 | 自动化测试 |
| --- | --- | --- |
| Secret 不符/缺失返回 401 且不调用 DO | `src/index.js` | `worker.test.js` |
| 双白名单丢弃（陌生人/非白名单会话）且零存储零邮件 | `src/index.js` + `src/telegram.js` | `gating.test.js` |
| `update_id` 幂等去重 | `src/durable-object.js` | `gating.test.js` |
| 去抖合并、重置、30 秒封顶 | `src/durable-object.js` | `aggregation.test.js` |
| 冷却合并、冷却期到达消息处理 | `src/durable-object.js` | `aggregation.test.js` |
| `/wake` 立即冲刷（含跳过冷却） | `src/durable-object.js` | `aggregation.test.js` |
| `/stop` 停止标志与邮件标注 | `src/durable-object.js` + `src/mail.js` | `aggregation.test.js` |
| 6000 字符截断与拆批、保留 `message_id` | `src/mail.js` + `src/text.js` | `mail.test.js` |
| `batch_id` 唯一、主题含 `account_id`/时间戳/条数 | `src/mail.js` | `mail.test.js` + `multi-account.test.js` |
| 发信失败退避重试、上限死信、成功分片不重发 | `src/durable-object.js` + `src/mail.js` | `retry.test.js` |
| Resend 默认通道、`Idempotency-Key`、`send_email` 通道 | `src/mail.js` | `mail.test.js` + `multi-account.test.js` |
| callback `cmd:` 白名单、有/无 Bot Token | `src/telegram.js` + `src/durable-object.js` | `gating.test.js` + `multi-account.test.js` |
| 媒体元数据与不支持类型单行占位 | `src/telegram.js` | `gating.test.js` |
| 转发内容/说明文字指令不可信、settings 仅主人文本可信 | `src/telegram.js` | `gating.test.js` |
| 双账号并行入站互不串扰 | `src/config.js` + `src/durable-object.js` + `src/index.js` | `multi-account.test.js` |
| A 账号 Secret 不能通过 B 路径 | `src/index.js` + `src/config.js` | `multi-account.test.js` |
| A 账号冷却/失败重试不影响 B | 独立 DO 实例 | `multi-account.test.js` |
| 禁用账号丢弃、未知 `account_id` 丢弃 | `src/index.js` | `multi-account.test.js` |
| 邮件带正确 `account_id` 与各账号 `wake_to` | `src/mail.js` + `src/config.js` | `multi-account.test.js` |
| 新增账号只加配置即可用 | `ACCOUNTS_JSON` + 后缀 Secrets | `multi-account.test.js` |
| 健康检查只报账号状态、不泄露配置值 | `src/index.js` + `src/config.js` | `worker.test.js` + `multi-account.test.js` |
| 无 `getUpdates`、路由与方法守卫 | `src/index.js` | `worker.test.js` |
| 秒回 typing（白名单后触发、无 Token 跳过、失败不影响入队/发信、陌生人/未授权不发） | `src/durable-object.js` + `src/telegram.js` | `v21.test.js` |
| 队列接口鉴权 401、未知/禁用账号 404 | `src/index.js` | `v21.test.js` |
| 队列保留最近 20 个已聚合批次、字段完整、`?since` 过滤 | `src/durable-object.js` + `src/index.js` | `v21.test.js` |
| ack 幂等、不取消邮件重试 | `src/durable-object.js` + `src/index.js` | `v21.test.js` |
| typing token 与 queue secret 跨账号隔离 | `src/config.js` + `src/durable-object.js` + `src/index.js` | `v21.test.js` |
| 管理页鉴权：未配置返回 503、错误 Secret 401、正确 Secret / 有效 Access JWT 通过 | `src/admin.js` + `src/index.js` | `v22.test.js` |
| 管理页自包含 HTML、表单字段完整、不泄露任何 Secret 值 | `src/admin.js` | `v22.test.js` |
| 管理页字段校验（缺失/格式错误/重复账号/后端未配置） | `src/admin.js` | `v22.test.js` |
| 开通顺序：读配置 → 写后缀 Secrets → 更新 `ACCOUNTS_JSON`（保留其他账号/vars/bindings、`keep_bindings`）→ `setWebhook` | `src/admin.js` | `v22.test.js` |
| 失败回滚与提示：Secrets/配置/`setWebhook` 各阶段失败不半成品上线 | `src/admin.js` | `v22.test.js` |
| 成功响应仅一次性返回 `QUEUE_FETCH_SECRET`，其余 Secret 不回显 | `src/admin.js` | `v22.test.js` |
| 跨账号不覆盖（保留既有账号、vars 与 bindings） | `src/admin.js` | `v22.test.js` |
| presence 鉴权 401/404、写入 `last_presence_at`、跨账号隔离 | `src/index.js` + `src/durable-object.js` | `v23.test.js` |
| 在线跳过邮件、批次只进队列且 `mail_skipped_presence=true`、不重试不占冷却 | `src/durable-object.js` | `v23.test.js` |
| 离线发邮件、`mail_skipped_presence=false` | `src/durable-object.js` | `v23.test.js` |
| TTL 边界（恰好 TTL 跳过、TTL+1ms 发送）与 `PRESENCE_TTL_MS` 变量覆盖 | `src/config.js` + `src/durable-object.js` | `v23.test.js` |
| `/wake` 与 `/stop` 冲刷同样应用在线判定 | `src/durable-object.js` | `v23.test.js` |
| `/health` 字段不变、版本升级 | `src/index.js` + `src/config.js` | `v23.test.js` |
| 一键部署 wrangler.toml 关键字段与占位默认值 | `wrangler.toml` + `src/config.js` | `v24.test.js` |
| Deploy to Cloudflare 按钮与占位仓库地址 | `README.md` | `v24.test.js` |
| Muse 侧 install.sh 语法、幂等、600 权限、去重/120 秒防重复唤醒/ack/presence 逻辑 | `muse-side/install.sh` | `v24.test.js` |
| v3.2 编辑区块默认收起、点编辑展开并填入该账号、取消收起、保存成功收起且提示写回列表区、失败保持展开并显示错误 | `src/admin.js` | `v32.test.js` |
| v3.3 Secret 串行写入（同时在途数=1）、单步失败重试 2 次指数退避、持续失败回滚串行前缀、失败响应带 `retries` 与 CF 错误码/信息且不泄漏 Secret | `src/admin.js` | `v33.test.js` + `v22.test.js` |
| v3.3 创建失败前端显示 `cf_error_codes` / `cf_error_messages` 与重试提示，按钮保持进行中防重 | `src/admin.js` | `v33.test.js` |
| v3.2 创建时 Secret 串行写入、失败清理已写入 Secret | `src/admin.js` | `v32.test.js` + `v22.test.js` |
| v3.2 创建按钮进度文案与防重复提交、成功不被误判 network_error、网络失败重试提示、resend_api_key 必填拦截 | `src/admin.js` | `v32.test.js` |
| v3.1 删除按钮页面内二次确认、DELETE 请求构造（鉴权头 + confirm body）、成功刷新与 HTTP 状态/错误原文显示、编辑/停用/测试错误显示一致 | `src/admin.js` | `v31.test.js` |
| v3.0 临时 Webhook 设置前保存原地址、随机 secret 存 DO、回调 Secret 鉴权 401、捕获/过期恢复原 Webhook、重复 409、读不到原配置则失败关闭 | `src/admin.js` + `src/identify-webhook.js` + `src/durable-object.js` + `src/telegram.js` | `v30.test.js` |
| v2.9 全局默认保存鉴权/校验、CF var+Secret 写入且不回显密钥、创建时 wake_from/resend_api_key 回退 | `src/admin.js` + `src/index.js` | `v29.test.js` |
| v2.9 按 bot username 生成建议 ID（小写/非法字符转 `-`/重名加后缀）、识别后自动回填 | `src/admin.js` | `v29.test.js` |
| v2.9 安装命令含 account/worker-url/queue-secret、验证邮件成功与失败不回滚、页面无 Secret 泄漏 | `src/admin.js` + `src/mail.js` | `v29.test.js` |
| v2.8 编辑/启停/删除鉴权（401/405）、Secret 留空不改、填了才 PUT 且改 token 重设 Webhook | `src/admin.js` + `src/telegram.js` + `src/index.js` | `v28.test.js` |
| v2.8 跨账号隔离、删除确认不符拒绝、失败 step 与回滚、停用后 webhook 丢流量、`/health` 账号数更新、页面无 Secret 泄漏 | `src/admin.js` + `src/index.js` | `v28.test.js` |
| v2.7 识别：`getMe` 验证 Bot、不可预测一次性码与深链、10 分钟过期、单次使用、深链回填、带码消息不进日志 | `src/admin.js` + `src/durable-object.js` + `src/index.js` | `v27.test.js` |
| v2.7 测试按钮：测试邮件（主题含 `[测试]`）与 Telegram 测试消息逐步成功/失败，Secret 不回显 | `src/admin.js` + `src/mail.js` + `src/telegram.js` | `v27.test.js` |
| `GET /admin` / `GET /setup` 无凭证：HTTP 401 + 自包含 HTML 登录页（密码框、sessionStorage、`X-Admin-Secret` 重取、错误可重试），无 Secret 入 URL/HTML | `src/login.js` + `src/admin.js` + `src/setup.js` | `v26.test.js` |
| `POST /admin/accounts` 无凭证仍 JSON 401；正确 Secret 渲染表单；双未配仍 503；提供错误 Secret 仍 JSON 401 | `src/admin.js` + `src/setup.js` | `v26.test.js` |
| `GET /setup` 鉴权：未配置 503、错误 Secret 401、正确 Secret / 有效 Access JWT 通过、方法错误 405 | `src/setup.js` + `src/index.js` | `v25.test.js` |
| `/setup` 每账号红绿灯字段齐全、白名单/Secret 只显示已配未配、最近在线与批次 ack；无 Secret / chat_id / user_id 泄漏 | `src/setup.js` + `src/durable-object.js` | `v25.test.js` |
| Access 已配时 `/admin` 不显示 Admin Secret 输入框；`/setup` 显示团队域名/AUD 已配状态 | `src/admin.js` + `src/setup.js` | `v25.test.js` |
| Muse 侧 `install.sh` 语音开关（默认开/可关）与文字→tts→ogg opus→`send_voice`、长回复摘要、失败降级规程 | `muse-side/install.sh` | `v25.test.js` |
| Deploy 按钮指向公开仓库 `ouya520/muse-tg-wake` | `README.md` | `v25.test.js` |
| Muse 侧多账号配套说明（含 hook、在线上报、一键安装与语音回复规程） | `docs/MUSE_SIDE_NOTES.md` | 文档评审 |

## 测试命令与结果

无需安装任何依赖即可运行（Node.js 内置测试运行器）：

```bash
cd muse-tg-wake
npm test
```

实际运行结果（Node.js v22.22.3）：

```text
# tests 180
# pass 180
# fail 0
# cancelled 0
# skipped 0
```

覆盖范围包括原有全部 149 条回归用例（单账号/多账号、v2.1–v3.2 能力）无回归（仅同步版本号断言与串行/回滚断言），v3.3 新增 4 条用例：Secret 瞬时失败重试 1 次后创建成功、持续失败重试 2 次并返回 CF 错误码/信息且回滚串行前缀（响应不含任何 Secret）、重试退避逐次增大、创建失败前端展示 CF 错误码/信息并保持进行中防重。v3.2 新增 9 条用例：编辑区块 HTML 默认 `hidden` 且含取消按钮、fake DOM 点「编辑」展开并填入账号后点「取消」收起、保存成功后收起且列表区显示成功提示、保存失败保持展开并显示 HTTP 状态与错误原文；创建时 Secret 串行写入（断言同时在途数=1）、全局默认缺失时表单标注 `resend_api_key` 必填并拦截空提交、创建按钮显示进行中且防重复提交并在失败时给可重试提示、网络失败提示先查列表避免重复创建、创建成功后不再被误判为 `network_error`。v3.1 新增 6 条用例：DELETE 接口鉴权/确认契约、管理页无原生 confirm 且含内联确认与统一错误显示、fake DOM 点击删除后带 `X-Admin-Secret` 与 `{confirm:id}` 发 DELETE 并在成功后刷新、失败显示 HTTP 500 与错误原文/failed_step、编辑/停用/测试按钮鉴权头与错误显示一致、识别码只含 `[A-Za-z0-9_-]` 且 `account_id` 可从尾部标记稳定还原（旧点号格式被拒绝）。识别码格式断言同时同步到 v2.7/v2.9/v3.0 的历史用例。历史用例覆盖：临时 Webhook 接管与恢复、全局默认与回退、ID 建议与安装命令、编辑/启停/删除回滚、HTML 登录页、红绿灯无 Secret 泄漏、Access 免密与 JWT、识别码与测试按钮、语音开关与 `send_voice`、队列/typing/去抖/冷却/重试、presence 抑制邮件等。

## 回滚步骤（deleteWebhook + 恢复 poller）

1. 如需先止血：把 `ACCOUNTS_JSON` 中对应账号 `enabled` 改为 `false` 并部署（或直接删除其 Webhook），确保不再产生新唤醒邮件。
2. 对每个已迁移账号调用 `deleteWebhook`（占位符）：

   ```bash
   curl -sS -X POST "https://api.telegram.org/bot<BOT_TOKEN>/deleteWebhook" \
     -H "Content-Type: application/json" \
     -d '{"drop_pending_updates": false}'
   ```

3. 用 `getWebhookInfo` 确认 `"url": ""`，避免旧 Webhook 与 poller 抢更新（Telegram 同时存在 Webhook 与 `getUpdates` 会返回 409）。
4. 恢复原 poller 桥并确认其正常拉取 `getUpdates`；此时 Worker 不再收到 Telegram 推送。
5. 可选清理：确认不再需要后删除自定义域/Route，或执行 `npx wrangler delete` 删除 Worker（会同时删除各账号 DO 内的队列与幂等记录，请确认后再执行）。
6. 回滚不会影响 Telegram 侧任何消息数据；`drop_pending_updates` 建议保持 `false`，避免丢弃回滚窗口内尚未处理的消息。

## 安全注意事项

- 代码、测试、README、示例配置中均无真实密钥/Token/chat_id；全部使用占位符或环境变量名。
- 不要将真实 Secret 写入 `ACCOUNTS_JSON`、仓库或邮件正文；只通过 `wrangler secret put` 注入。
- 日志与错误码不输出任何 Secret 值；发信错误仅保留规范化错误码。
- 一个 DO 实例只接受其派生 `account_id` 的内部请求，跨账号 header 会被 409 拒绝。
- `CF_API_TOKEN` 只授予 Workers Scripts Edit 权限；`ADMIN_SECRET` 与 Access 变量只从环境变量/Secret 读取，不写入代码、页面、响应或日志。
- 管理页接口在未配置 Access 与 `ADMIN_SECRET` 时返回 503；Access JWT 使用团队 JWKS 验签并校验 aud/exp/iss；`X-Admin-Secret` 使用恒定时间比较。
- v3.0 临时识别 Webhook 的 `secret_token` 与 Bot Token 只存 DO 临时区并在 Worker↔DO 内部流转；公开回调只校验头不回显任何值，页面仅提示原 Webhook 地址与风险文案。识别码 10 分钟过期、单次使用；`getWebhookInfo` 失败时失败关闭，绝不覆盖未知的原 Webhook。
- v2.9 全局默认页对 `DEFAULT_RESEND_API_KEY` 只提供空输入框与「已配/未配」状态，响应与页面均不回显密钥；创建成功页的 `queue-secret` 与安装命令仍只显示一次；验证邮件的正文不含任何 Token/Secret/chat_id。
- v2.8 编辑页对 Secret 字段只提供空输入框（留空不改），不预填、不回显任何 Secret、chat_id 或 user_id；删除同时要求前端 confirm 与请求体 `confirm=<account_id>`，服务端不匹配即拒绝且无副作用；所有写操作按步骤回滚，失败响应只含字段名与错误码。
- v3.1 识别码是 `<account_id>-id_<36 位随机十六进制>`，**只含 `[A-Za-z0-9_-]`**（点号会被 Telegram `/start` 深链参数丢弃）；不可预测、10 分钟过期、单次使用；只存 DO 临时区，不写日志、不进 URL 参数（`deep_link` 的 `start` 值除外）、不回显 Bot Token。`/start` 带码消息绕过的仅是白名单门控，不产生邮件与队列批次。
- v2.6 登录页的 Secret 只从输入框读入 `sessionStorage` 与 `X-Admin-Secret` 请求头；不写入 URL、query、日志、页面 HTML 或外部资源；`form-action 'none'` 保证脚本失效时也不会把 Secret 编码进 URL。
- 管理页只列出现有账号的 `account_id` / `enabled` / `wake_from` / `wake_to`；成功响应仅返回一次 `QUEUE_FETCH_SECRET`，其余 Secret 永不回显。
- `/setup` 通过字段白名单从 DO 只读取 `last_presence_at` 与最近批次的时间/ack；页面对 Secret、白名单、Token 只显示「已配/未配」，绝不输出值、chat_id 或 user_id；CSP 禁止任何外部资源与脚本。
- `/presence` 与 `/queue` 共用按账号隔离的 Bearer Secret；鉴权失败、未知或禁用账号都不写 DO 状态。
- `muse-side/install.sh` 把 Secret 写入权限 600 的本地 `queue-secret.txt`，生成的所有本地状态文件不应提交到仓库。
- 详细部署后自检与 Muse 侧改动建议见 `docs/MUSE_SIDE_NOTES.md`。
