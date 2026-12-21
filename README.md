# muse-tg-wake（多账号版 v2.5）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ouya520/muse-tg-wake)

> 按钮已指向公开仓库 `ouya520/muse-tg-wake`；若要部署自己的副本，请先 fork 并把链接**替换**为你自己的**仓库**地址再点击。

Telegram Webhook → 每账号独立 Durable Object 聚合/去重/冷却/重试 → 域名邮箱唤醒中继，供 Muse 账号被唤醒后通过 Bot API 回复。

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
│   ├── index.js                # Worker 入口：/webhook/:account_id、/health、/setup、/admin、/queue、/presence、鉴权与 DO 路由
│   ├── admin.js                # v2.2 管理页：Access JWT / Admin Secret 鉴权、表单、CF API 开通账号、setWebhook、回滚
│   ├── setup.js                # v2.5 自检页：每账号红绿灯、最近在线/批次 ack、字段白名单防泄露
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
    └── v25.test.js             # v2.5：/setup 鉴权与红绿灯、无 Secret 泄漏、Access 免密、voice 开关与 send_voice 规程
└── muse-side/
    └── install.sh              # v2.4 一键安装（v2.5 增加语音回复开关）：生成 hook / seen / secret / WAKE-HANDLING.md
```

## 路由与请求处理

| 方法与路径 | 行为 |
| --- | --- |
| `POST /webhook/:account_id` | 校验路径账号存在且 `enabled=true` → 校验该账号自己的 `X-Telegram-Bot-Api-Secret-Token`（恒定时间比较，不符 401 且不读 body、不调用 DO）→ 转发 update 到该账号独立 DO → 快速返回 200。 |
| `POST /presence/:account_id` | v2.3 在线上报，与队列接口共用 `Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>` 鉴权；写入该账号 DO 的 `last_presence_at=now`，返回 `{"ok":true,"account_id":"...","last_presence_at":<now>}`；鉴权失败 401，未知/禁用账号 404。 |
| `GET /queue/:account_id` | 队列拉取接口，需 `Authorization: Bearer <QUEUE_FETCH_SECRET__SUFFIX>`；返回该账号最近 20 个已聚合批次的 JSON 数组（含 `mail_skipped_presence`）；支持 `?since=<batch_id>` 只返回其后批次；鉴权失败 401，未知/禁用账号 404。 |
| `POST /queue/:account_id/ack` | 队列确认接口，同样 Bearer 鉴权；body `{"batch_id":"..."}`，幂等标记该批次已被拉取端处理；不改变邮件发送。 |
| `GET /setup` | v2.5 自检页（自包含 HTML，无外部资源）：鉴权同 `/admin`（Access JWT 或 `X-Admin-Secret`，未配置返回 503）。每账号红绿灯显示 `enabled`、webhook 路径、`wake_from`/`wake_to`、`mail_channel`、白名单是否已配、`bot_token`/`resend_key`/`queue_secret` 是否已配（只显示已配/未配）、最近在线（秒前/离线）、最近批次时间与 ack 状态；顶部显示 `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` 是否已配。**绝不显示任何 Secret 值、chat_id、user_id。** |
| `GET /admin` | 管理页（自包含 HTML，无外部资源）：需 Access JWT 或 `X-Admin-Secret`；列出现有账号的 `account_id` / `enabled` / `wake_from` / `wake_to`，提供新增账号表单；接入 Cloudflare Access 后不再显示 Admin Secret 输入框（免密提交）；未配置任何管理鉴权时返回 503。 |
| `POST /admin/accounts` | 管理接口（JSON）：同样鉴权；校验字段后依次写入该账号后缀 Secrets、更新 `ACCOUNTS_JSON`（保留其他账号与既有 vars/bindings，`keep_bindings: ["secret_text"]`）、调用 Telegram `setWebhook`；失败返回 `failed_step` 与回滚结果。成功时仅一次性返回生成的 `QUEUE_FETCH_SECRET`。 |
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

> 以下命令/地址全部是占位符。点击部署按钮前，先把顶部链接中的 `<YOUR_ORG>/<YOUR_REPO>` 替换为你自己的仓库。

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
   npm run deploy
   ```

   打开 `https://tg-wake.<YOUR_DOMAIN>/setup` 先做自检（红绿灯确认各账号配置状态），再打开 `/admin`，通过 Access 或 `X-Admin-Secret` 进入；此时账号列表为空，可开始加账号。推荐按下方“Cloudflare Access 应用创建”配置免密登录。详见“管理页首次配置（v2.2）”。

### 每个账号 3 步

1. **在 `/admin` 填表单**：填写 `account_id`、`wake_from`、`wake_to`、`mail_channel`、`allowed_user_id`、`allowed_chat_ids`、`bot_token`、`resend_api_key`、`enabled`。Worker 会按顺序写后缀 Secrets、更新 `ACCOUNTS_JSON`、调用 `setWebhook`；成功后页面**只显示一次** `QUEUE_FETCH_SECRET`，请立即保存到本地，其他 Secret 永不回显。

2. **验证 `wake_from` 与唤醒链路**：确认 `/health` 出现新账号；用白名单内身份给 Bot 发一条消息，检查唤醒邮件的发件人是否为表单里的 `wake_from`，主题是否带 `[TG唤醒][BRIDGE][<account_id>]`；若 Muse 已在线上报 presence，则邮件会被抑制、批次只出现在 `/queue`。

3. **跑 Muse 侧安装脚本**（需 `jq` 与 `curl`）：

   ```bash
   bash muse-side/install.sh \
     --account <account_id> \
     --queue-secret <刚保存的 QUEUE_FETCH_SECRET> \
     --worker-url https://tg-wake.<YOUR_DOMAIN> \
     [--chat-dir <Muse 本地会话目录>] \
     [--voice-reply | --no-voice-reply]
   ```

   `--voice-reply` 为默认：生成的 `WAKE-HANDLING.md` 会要求回复先发文字，再用 `tts` 合成中文语音转 ogg opus 放入 bridge `runtime/outbox`，由 helper `send_voice` 发语音条；长回复只语音读摘要；合成失败只发文字、不阻塞。若要关闭语音回复，传 `--no-voice-reply`。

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

5. 重新部署使变量生效：

   ```bash
   npm run deploy
   ```

6. 访问 `https://<WORKER_HOST>/admin`，确认能看到现有账号列表与新增表单；页面不会显示任何 Secret 值。

## 通过管理页新增账号（v2.2 推荐流程）

1. 打开 `https://<WORKER_HOST>/setup` 看红绿灯自检，再打开 `/admin`（Access 已配时免密；未接 Access 时在页面底部填入 `ADMIN_SECRET`）。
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

3. 重新部署使 `ACCOUNTS_JSON` 生效：

   ```bash
   npm run deploy
   ```

4. 用 `acct-b` 自己的 Bot Token 调用 `setWebhook`，`url` 填 `https://<WORKER_HOST>/webhook/acct-b`，`secret_token` 填 `TG_WEBHOOK_SECRET__ACCT_B` 的值，`allowed_updates` 仍为 `["message","callback_query"]`。

5. 检查 `GET /health` 出现 `{"account_id":"acct-b","enabled":true}`，并确认 `acct-b` 的邮件只发到 `muse-b@example.com`、主题带 `[acct-b]`。

6. 不需要改任何 `src/` 代码，也不会影响已有账号的 DO 队列、冷却、重试与去重状态（DO 名称按 `account_id` 派生：`muse-tg-wake:account:<account_id>`）。

> 停用账号：把 `ACCOUNTS_JSON` 中该项 `enabled` 改为 `false` 并重新部署即可。禁用后该路径直接丢弃且不发邮件；DO 内若还有旧队列，下一次 alarm 会清空并停止发送。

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
# tests 94
# pass 94
# fail 0
# cancelled 0
# skipped 0
```

覆盖范围包括原有全部 88 条回归用例（单账号/多账号、v2.1–v2.4 能力）无回归，v2.5 新增 6 条用例：`/setup` 未配置鉴权 503、错误 Secret 401 与方法 405、红绿灯字段与最近在线/批次 ack 且无 Secret/chat_id/user_id 泄漏、Access 已配时自检状态与有效 JWT 通过且 `/admin` 免密、install.sh 语音开关与 `send_voice` 规程、README 公开 Deploy 链接与 Access 自托管应用步骤。历史用例覆盖：单账号/多账号隔离、去抖/冷却/重试、队列与 typing、管理页开通与回滚、presence 抑制邮件、一键部署默认值与 install.sh 幂等等。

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
- 管理页只列出现有账号的 `account_id` / `enabled` / `wake_from` / `wake_to`；成功响应仅返回一次 `QUEUE_FETCH_SECRET`，其余 Secret 永不回显。
- `/setup` 通过字段白名单从 DO 只读取 `last_presence_at` 与最近批次的时间/ack；页面对 Secret、白名单、Token 只显示「已配/未配」，绝不输出值、chat_id 或 user_id；CSP 禁止任何外部资源与脚本。
- `/presence` 与 `/queue` 共用按账号隔离的 Bearer Secret；鉴权失败、未知或禁用账号都不写 DO 状态。
- `muse-side/install.sh` 把 Secret 写入权限 600 的本地 `queue-secret.txt`，生成的所有本地状态文件不应提交到仓库。
- 详细部署后自检与 Muse 侧改动建议见 `docs/MUSE_SIDE_NOTES.md`。
