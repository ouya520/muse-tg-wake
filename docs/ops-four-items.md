# 四项交付完工说明（基于 v3.10.0 / 18f0181；已随 v3.11.0 部署上线、报警已开，v3.11.1 为对齐修复包）

范围：只做 Telegram；微信未做。不部署、不改线上、不碰密钥、不重启
poller/旧 hook、不恢复每日巡检。现行机制（Webhook 入站、DO 队列、
5 秒 hook、presence、90 秒兜底邮件、180 秒 overdue、ack+wake-seen、
私聊 helper、群一键 /reply）未改动、未回退。

## 1. 防漏回/慢回报警

- 新增 `src/ops-alerts.js`：`evaluateBacklog` / `alertDecision` /
  `renderAlertText` / `nextAlertCheckAt`。
- 分级（与现行机制对齐，90 秒兜底邮件先行，报警从 180 秒起）：
  L1 未 ack ≥180 秒或积压 ≥5；L2 ≥600 秒或 ≥10；L3 ≥1800 秒或 ≥20。
- 去抖：同级同批次集合 15 分钟冷却；升级立即报；恢复只报一次。
  去抖状态持久化在 DO `state.alert_state`。
- 报警走现有唤醒邮件通道（`sendWakeMail` 合成批次），载荷只含
  账号/等级/未 ack 数/pending 数/最久时长/batch_ids，不带消息全文和密钥。
- 集成：`_processAlarm` 内评估+落盘+发送（发送失败不影响主链路）；
  `computeNextAlarm` 增加下一等级阈值唤醒；`ALERTS_ENABLED=1/true/on`
  显式开启（默认关，不改变现行行为；自检里的 alert_level 不受开关影响）。DO `/status` 新增 `unacked_count/pending_count/
  oldest_unacked_age_sec/alert_level`。
- 可调（v3.12.0 起，v3.12.1 补校验）：阈值经 env
  `ALERT_L1/L2/L3_AGE_SEC`、`ALERT_L1/L2/L3_BACKLOG`、`ALERT_COOLDOWN_MS`
  覆盖，未设用默认 L1 180s/5、L2 600s/10、L3 1800s/20；须满足
  L1 < L2 < L3（时长与积压两维严格递增），异常时整组回退默认并打日志，
  不崩溃。报警第二通道已支持：设 `ALERT_TELEGRAM_CHAT_ID`（整数 chat_id，
  私聊为正、群为负）后报警同时私聊该 chat（用本账号 bot_token 发送），
  格式异常时回退为不启用第二通道并打日志；不设则只有邮件。集成时 qq25
  要改：部署决定时设 env `ALERTS_ENABLED=1` 才真正发报警邮件。

## 2. 省 Token / 防跑题

- 新增 `src/ops-context.js`：`planContext` 判定（引用优先 → 自带完整
  内容不读历史 → 短句/指代读最近 3 轮、每条截断 300 字）、
  `estimateTokens`、`TOPIC_CHECKLIST` 串题自检清单、`topicShiftSuspected`。
- 规程写入 `muse-side/install.sh` 生成的 WAKE-HANDLING.md 新章节。
- Token 量估算（估算口径：中文 1 字≈1 token，英文 4 字符≈1 token；
  非实测）：假设改前每条唤醒读最近 20 轮日志、每轮平均 400 字中文
  ≈ 8000 token/条；改后自带完整内容/有引用 = 0，短句指代 =
  3 轮×300 字封顶 ≈ 900 token 上限。若 70% 消息自带完整内容或有引用、
  30% 短句，平均 ≈ 270 token/条，较改前约省 97%；即使全是短句，
  上限也从 8000 降到 900，约省 89%。实际比例取决于消息构成。
- 测试用例 5 个（含串题）：自带完整内容、引用优先、短句截断、
  换话题丢弃旧上文、token 估算口径，见 `test/ops-four-items.test.js`。
- 没做：Muse 侧实际读日志的代码不在本仓库，`planContext` 是判定逻辑
  与规程，接入点在各 Muse 的 WAKE-HANDLING 执行侧。集成时 qq25 要改：
  无代码改动；各账号重跑 install.sh 或手动同步 WAKE-HANDLING 新章节。

## 3. 长任务先回收到

- 新增 `src/ops-task-state.js`：状态机 received→working/blocked→
  done/failed/cancelled + 话术模板。收到只确认一次；进度只在节点
  变化时报，无新节点返回 null 不假报；blocked/failed 强制带 reason
  （缺失抛错）；终态不可推进。
- 规程写入 WAKE-HANDLING.md 新章节。
- 没做：任务状态不落 DO（这是 Muse 侧行为规程，不是 Worker 状态）；
  未接 Telegram 发送（话术由执行侧用现有 helper//reply 发）。
  集成时 qq25 要改：无。

## 4. 一键自检

- 新增 `src/ops-selfcheck.js`（`buildSelfCheck`/`renderSelfCheck` 纯判定）
  + `GET /admin/self-check`（admin 鉴权后，只读）：汇总 health 版本、
  账号 enabled 数、每账号 Webhook pending/last_error（getWebhookInfo）、
  DO 队列未 ack/pending/最久时长/报警等级、presence 年龄，红绿灯输出
  JSON + 文本。不显示密钥，不重启任何东西，数据拿不到标黄并注明。
- 输出样例：

```text
🟡 自检 yellow（2026-12-23T01:40:00.000Z）
🟢 health: version 3.10.0
🟢 accounts_enabled: 4/4 enabled
🟢 账号 acct-a（enabled）
  🟢 webhook_pending: pending=0
  🟢 webhook_last_error: 无 last_error
  🟡 queue_unacked: unacked=1 oldest_age_sec=95 pending=0
  🟢 presence: presence_age_sec=3
```

- 没做：admin 面板未加按钮（接口已就绪，面板加一个 GET 调用即可）；
  未做定时自检（已取消的每日巡检不恢复）。集成时 qq25 要改：
  面板按钮可选；部署后用 admin 鉴权访问 `/admin/self-check` 验证。

## 测试

- 新增 `test/ops-four-items.test.js` 13 个模拟测试：报警触发/分级/
  去抖/恢复、上下文 5 用例、长任务状态流转、自检全绿与红黄样例。
- 全量测试结果见交付消息（基线 + 新增）。
