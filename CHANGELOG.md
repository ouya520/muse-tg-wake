# Changelog

## v3.15.0
- 唤醒双通道：可选 GAS webhook（默认关）与 Resend 并行，任一成功即成功。

## v3.14.1
- 唤醒邮件正文顶部 ACTION_REQUIRED 执行指令 + DEDUP_RULE，主题 [需回复]/[STOP] 标记。

## v3.14.0
- 私聊快速通道默认开：立即成批不去抖不冷却，PRIVATE_FAST_LANE=0 关回旧参数；
  PRIVATE_FAST_LANE_MAX_PER_MIN 防滥用上限（默认 30，超限回落攒批）。
  health 加 private_fast_lane。

## v3.13.0
- 停群广播：GROUP_CHAT_ENABLED 默认关，群消息不入队/不唤醒/不广播，
  私聊不变，旧队列纯群批次过滤；设 =1 可恢复。health 加 group_chat_enabled。

## v3.12.0
- 自动换旁聊规程进 install.sh/WAKE-HANDLING 与 README（上下文 60% 开新旁聊带摘要通知主人）。
- planContext 强制判定：唤醒处理先判定 reason 再决定读不读日志。
- 报警阈值移 env（ALERT_L1/L2/L3_AGE_SEC、ALERT_L1/L2/L3_BACKLOG、ALERT_COOLDOWN_MS）；
  第二通道可选 ALERT_TELEGRAM_CHAT_ID 私聊报警。
- safe-deploy 快照断言测试；health 限流 120/min。
- CI 钉 Actions SHA、最小权限 contents:read、版本三校验（config/package/README，tag 再对齐）。
- 文档参数/测试数统一；新增 CHANGELOG / SECURITY。

## v3.11.1
- health 新增 alerts_enabled 布尔；README/wrangler 对齐四项与 ALERTS_ENABLED；
  安全部署脚本 scripts/safe-deploy.mjs 入库；过期文档标注；CI/tag 准备。

## v3.11.0
- 四项优化：防漏回/慢回报警（分级+去抖+恢复，ALERTS_ENABLED 开关）、
  省 Token/防跑题（planContext）、长任务先回收到（状态机+话术）、
  一键自检 GET /admin/self-check。

## v3.10.0
- 群权限自检、reply/quote 渲染与 thread、保留期清理。

更早版本见 README 各版增量说明与 Git 历史。
