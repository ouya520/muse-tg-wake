# Security

## 密钥与配置
- 所有密钥（Bot token、webhook secret、queue secret、Resend key、CF API token、
  Admin Secret）只经 Cloudflare Secrets / 环境变量注入，绝不进仓库、聊天、
  日志、邮件正文或报警/自检输出。
- ACCOUNTS_JSON 只放非敏感字段；敏感值用 `NAME__SUFFIX` Secrets 按账号隔离。
- Muse 侧 queue-secret 本地文件权限 600；install.sh 支持 stdin/env/文件读取，
  参数方式会提醒暴露风险。

## 部署
- 已有生产 Worker 禁止 `wrangler deploy` / `npm run deploy`（模板 vars 会覆盖
  ACCOUNTS_JSON 清账号）。升级走 `scripts/safe-deploy.mjs`：先读线上 bindings，
  ACCOUNTS_JSON 读不到即中止，keep_bindings 保留 Secrets，只换代码模块，
  部署后核 /health。默认 dry-run，--apply 才上传。

## 接口防护
- Webhook secret fail-closed；广播 relay 标记 untrusted、DO 限流去重，
  其他 Bot 消息不当主人命令。
- Admin 须 Access JWT 或 Admin Secret，写操作校验 Origin/Sec-Fetch-Site/
  Content-Type；全站轻量限流（含 /health 120/min）+ 请求体上限。
- 报警与自检只含计数/时长/批次号，不含消息全文与密钥；self-check 需 admin 鉴权。

## 报告问题
发现安全问题请私下联系维护者，不要在公开 issue 里贴密钥或可利用细节。
疑似密钥泄露（含截图出现 token）应立即轮换并在文档标注已处理。
