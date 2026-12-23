# Changelog

## v3.12.1
- 轻量清理：ops-context 串题清单文字核实为干净中文（记忆中的旧状态先核实再用）；
  docs/ops-four-items 同步报警 env 阈值与 ALERT_TELEGRAM_CHAT_ID 第二通道说明。
- config 报警阈值单调性校验（L1 < L2 < L3，异常整组回退默认并打日志）；
  ALERT_TELEGRAM_CHAT_ID 基础格式校验（异常回退不启用并打日志，不崩溃、不打印值）。
- safe-deploy 版本一致性断言（config/package/README）与 compatibility_date/flags
  继承线上 settings；部署后 health 版本须与本地一致。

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
