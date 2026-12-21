import {
  SERVICE_NAME,
  VERSION,
  doNameForAccount,
  loadAccounts,
  loadConfig,
  resolveAccount,
} from "./config.js";
import { ACCOUNT_HEADER } from "./durable-object.js";
import { authorizeAdmin, getAdminAuthConfig } from "./admin.js";
import { hasAdminCredentials, loginResponse } from "./login.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      // 自包含页面：无脚本、无外部字体/图片/样式，禁止任何外链资源。
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 读取单个账号 DO 的自检状态。返回对象经过字段白名单过滤，
 * 即使 DO 端实现变更也不会把 text / message_ids / Secret 带进页面。
 */
export async function defaultGetAccountStatus(env, accountId) {
  const namespace = env?.WAKE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return { ok: false, error: "unavailable" };
  }
  try {
    const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
    const response = await stub.fetch(
      new Request("https://wake-do.internal/status", {
        method: "GET",
        headers: { [ACCOUNT_HEADER]: accountId },
      }),
    );
    if (!response.ok) {
      return { ok: false, error: `http_${response.status}` };
    }
    const data = await response.json();
    const batch = data?.last_batch;
    return {
      ok: data?.ok === true,
      last_presence_at:
        typeof data?.last_presence_at === "number" &&
        Number.isFinite(data.last_presence_at)
          ? data.last_presence_at
          : null,
      last_batch: batch && typeof batch === "object"
        ? {
            created_at: batch.created_at ?? null,
            created_ts:
              typeof batch.created_ts === "number" ? batch.created_ts : null,
            acked: Boolean(batch.acked),
            acked_at: batch.acked_at ?? null,
          }
        : null,
    };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

function describePresence(status, lastPresenceAt, now, presenceTtlMs) {
  if (!status.ok) {
    return { label: "不可用", online: false, tone: "na" };
  }
  if (
    typeof lastPresenceAt !== "number" ||
    !Number.isFinite(lastPresenceAt)
  ) {
    return { label: "离线（从未上报）", online: false, tone: "bad" };
  }
  const elapsedMs = Math.max(0, now - lastPresenceAt);
  const seconds = Math.floor(elapsedMs / 1000);
  const online = elapsedMs <= presenceTtlMs;
  return {
    label: online ? `在线（${seconds} 秒前）` : `离线（${seconds} 秒前上报）`,
    online,
    tone: online ? "ok" : "bad",
  };
}

function describeBatch(status, lastBatch) {
  if (!status.ok) {
    return { time: "不可用", ack: "不可用", tone: "na" };
  }
  if (!lastBatch) {
    return { time: "暂无批次", ack: "—", tone: "na" };
  }
  const parsedTs =
    typeof lastBatch.created_ts === "number"
      ? lastBatch.created_ts
      : Date.parse(lastBatch.created_at);
  const time = Number.isFinite(parsedTs)
    ? new Date(parsedTs).toISOString()
    : String(lastBatch.created_at ?? "未知时间");
  const acked = Boolean(lastBatch.acked);
  return { time, ack: acked ? "已 ack" : "未 ack", tone: acked ? "ok" : "bad" };
}

/**
 * 汇总自检数据。只产出可在页面展示的非敏感字段：
 * 布尔状态、account_id、邮箱地址、webhook 路径、时间与 ack 状态。
 * 任何 Secret 值、chat_id、user_id 都不会进入返回值。
 */
export async function buildSetupReport(
  env,
  { now = Date.now(), getAccountStatus = defaultGetAccountStatus } = {},
) {
  const authConfig = getAdminAuthConfig(env);
  const presenceTtlMs = loadConfig(env).presenceTtlMs;
  const accounts = loadAccounts(env).accounts;

  const items = await Promise.all(
    accounts.map(async (base) => {
      const account = resolveAccount(env, base.account_id) ?? base;
      const status = await getAccountStatus(env, base.account_id);
      const whitelistConfigured =
        Boolean(account.allowed_user_id) &&
        (account.allowed_chat_ids?.size ?? 0) > 0;
      return {
        account_id: base.account_id,
        enabled: Boolean(base.enabled),
        webhook_path: `/webhook/${base.account_id}`,
        wake_from: base.wake_from,
        wake_to: base.wake_to,
        mail_channel: base.mail_channel,
        whitelist_configured: whitelistConfigured,
        bot_token_configured: Boolean(account.bot_token),
        resend_key_configured: Boolean(account.resend_api_key),
        queue_secret_configured: Boolean(account.queue_fetch_secret),
        presence: describePresence(
          status,
          status.last_presence_at,
          now,
          presenceTtlMs,
        ),
        batch: describeBatch(status, status.last_batch),
      };
    }),
  );

  return {
    service: SERVICE_NAME,
    version: VERSION,
    generated_at: new Date(now).toISOString(),
    presence_ttl_ms: presenceTtlMs,
    auth: {
      team_domain_configured: authConfig.teamDomain.length > 0,
      aud_configured: authConfig.aud.length > 0,
      access_configured: authConfig.accessConfigured,
      admin_secret_configured: authConfig.secretConfigured,
    },
    accounts: items,
  };
}

function light(tone, text) {
  return `<span class="light ${tone}">● ${escapeHtml(text)}</span>`;
}

function renderAccountCard(account) {
  const fields = [
    ["enabled", light(account.enabled ? "ok" : "bad", account.enabled ? "已启用" : "已禁用")],
    ["webhook 路径", `<code>${escapeHtml(account.webhook_path)}</code>`],
    ["wake_from", `<code>${escapeHtml(account.wake_from)}</code>`],
    ["wake_to", `<code>${escapeHtml(account.wake_to)}</code>`],
    ["mail_channel", `<code>${escapeHtml(account.mail_channel)}</code>`],
    [
      "白名单",
      light(
        account.whitelist_configured ? "ok" : "bad",
        account.whitelist_configured ? "已配" : "未配",
      ),
    ],
    [
      "bot_token",
      light(
        account.bot_token_configured ? "ok" : "bad",
        account.bot_token_configured ? "已配" : "未配",
      ),
    ],
    [
      "resend_key",
      light(
        account.resend_key_configured ? "ok" : "bad",
        account.resend_key_configured ? "已配" : "未配",
      ),
    ],
    [
      "queue_secret",
      light(
        account.queue_secret_configured ? "ok" : "bad",
        account.queue_secret_configured ? "已配" : "未配",
      ),
    ],
    [
      "最近在线",
      light(account.presence.tone, account.presence.label),
    ],
    ["最近批次时间", `<code>${escapeHtml(account.batch.time)}</code>`],
    ["ack 状态", light(account.batch.tone, account.batch.ack)],
  ];
  const grid = fields
    .map(
      ([key, value]) =>
        `<div class="field"><span class="key">${escapeHtml(key)}</span><span class="value">${value}</span></div>`,
    )
    .join("\n");
  return `<article class="card">
  <h3>${escapeHtml(account.account_id)}</h3>
  <div class="grid">
${grid}
  </div>
</article>`;
}

export function renderSetupHtml(report) {
  const authItems = [
    [
      "CF_ACCESS_TEAM_DOMAIN",
      report.auth.team_domain_configured ? "ok" : "bad",
      report.auth.team_domain_configured ? "已配" : "未配",
    ],
    [
      "CF_ACCESS_AUD",
      report.auth.aud_configured ? "ok" : "bad",
      report.auth.aud_configured ? "已配" : "未配",
    ],
    [
      "Cloudflare Access（免密）",
      report.auth.access_configured ? "ok" : "bad",
      report.auth.access_configured ? "已启用" : "未启用",
    ],
    [
      "ADMIN_SECRET",
      report.auth.admin_secret_configured ? "ok" : "bad",
      report.auth.admin_secret_configured ? "已配" : "未配",
    ],
  ]
    .map(
      ([key, tone, text]) =>
        `<li><span class="key">${escapeHtml(key)}</span>${light(tone, text)}</li>`,
    )
    .join("\n");

  const accountCards =
    report.accounts.length > 0
      ? report.accounts.map(renderAccountCard).join("\n")
      : '<p class="muted">暂无账号。请先在 /admin 新增账号。</p>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>muse-tg-wake 自检</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.5; }
  main { max-width: 1000px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  h2 { font-size: 17px; margin: 24px 0 10px; }
  h3 { font-size: 15px; margin: 0 0 10px; }
  .muted { opacity: .72; font-size: 13px; }
  .card { border: 1px solid rgba(127,127,127,.35); border-radius: 8px; padding: 14px 16px; margin: 12px 0; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 16px; }
  .field, .lights li { display: flex; flex-direction: column; gap: 2px; }
  .key { font-size: 12px; opacity: .72; }
  .value { font-size: 14px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; font-size: 13px; }
  .light { font-size: 14px; white-space: nowrap; }
  .light.ok { color: #15803d; }
  .light.bad { color: #b91c1c; }
  .light.na { color: #6b7280; }
  .lights { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 16px; }
</style>
</head>
<body>
<main>
  <h1>muse-tg-wake 自检</h1>
  <p class="muted">服务 ${escapeHtml(report.service)} v${escapeHtml(report.version)} · 生成于 ${escapeHtml(report.generated_at)} · 在线窗口 ${escapeHtml(report.presence_ttl_ms)}ms。本页只显示配置状态，不显示任何 Secret 值、chat_id 或 user_id。</p>
  <section>
    <h2>管理鉴权自检</h2>
    <ul class="lights">
${authItems}
    </ul>
  </section>
  <section>
    <h2>账号状态（${report.accounts.length}）</h2>
${accountCards}
  </section>
</main>
</body>
</html>`;
}

/**
 * GET /setup：鉴权与 /admin 完全一致（Access JWT 或 X-Admin-Secret；
 * 两者都未配置时由 authorizeAdmin 返回 503）。
 */
export async function handleSetupPage(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) {
    // v2.6：与 /admin 一致，无凭证时返回 HTML 登录页；凭证错误仍为 JSON。
    if (auth.status === 401 && !hasAdminCredentials(request)) {
      return loginResponse("/setup", auth.status);
    }
    return json({ ok: false, error: auth.error }, auth.status);
  }
  const report = await buildSetupReport(env, { now });
  return html(renderSetupHtml(report));
}
