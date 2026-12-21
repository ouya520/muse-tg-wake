import {
  ACCOUNT_ID_RE,
  loadAccounts,
  secretSuffixFor,
} from "./config.js";
import { constantTimeEqual, randomToken } from "./secure.js";

export const DEFAULT_PUBLIC_BASE_URL = "https://tg-wake.909885.xyz";

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
export const ADMIN_SECRET_HEADER = "X-Admin-Secret";

const JWKS_TTL_MS = 5 * 60 * 1000;
const jwksCache = new Map();

/** 测试用：清空 JWKS 缓存。 */
export function clearJwksCache() {
  jwksCache.clear();
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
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
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeTeamDomain(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  return value.replace(/\/+$/g, "");
}

export function getAdminAuthConfig(env = {}) {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const aud =
    typeof env.CF_ACCESS_AUD === "string" ? env.CF_ACCESS_AUD.trim() : "";
  const adminSecret =
    typeof env.ADMIN_SECRET === "string" && env.ADMIN_SECRET.length > 0
      ? env.ADMIN_SECRET
      : "";
  return {
    teamDomain,
    aud,
    adminSecret,
    accessConfigured: Boolean(teamDomain && aud),
    secretConfigured: Boolean(adminSecret),
  };
}

function base64UrlToBytes(input) {
  const padded =
    input.length % 4 === 0 ? input : input + "=".repeat(4 - (input.length % 4));
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getJwks(teamDomain, fetchImpl, now) {
  const cached = jwksCache.get(teamDomain);
  if (cached && now - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.jwks;
  }
  const response = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, {
    method: "GET",
  });
  if (!response || !response.ok) {
    throw new Error("jwks_fetch_failed");
  }
  const jwks = await response.json();
  if (!jwks || !Array.isArray(jwks.keys)) {
    throw new Error("jwks_invalid");
  }
  jwksCache.set(teamDomain, { jwks, fetchedAt: now });
  return jwks;
}

/**
 * 校验 Cloudflare Access JWT：
 * - RS256 签名，使用团队 JWKS 公钥验签
 * - 校验 exp / nbf / aud / iss（团队域名）
 * 不记录、不返回 Token 原文。
 */
export async function verifyAccessJwt(
  token,
  { teamDomain, aud, fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  try {
    if (typeof token !== "string" || token.length === 0) {
      return { ok: false, error: "invalid_token" };
    }
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      return { ok: false, error: "invalid_token" };
    }

    const decoder = new TextDecoder();
    const header = JSON.parse(
      decoder.decode(base64UrlToBytes(parts[0])),
    );
    const payload = JSON.parse(
      decoder.decode(base64UrlToBytes(parts[1])),
    );
    if (!header || header.alg !== "RS256") {
      return { ok: false, error: "invalid_alg" };
    }

    const jwks = await getJwks(teamDomain, fetchImpl, now);
    const keys = jwks.keys.filter((key) => key && key.kty === "RSA");
    let jwk = keys.find((key) => header.kid && key.kid === header.kid);
    if (!jwk && keys.length === 1 && !header.kid) {
      jwk = keys[0];
    }
    if (!jwk) {
      return { ok: false, error: "unknown_key" };
    }

    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      {
        kty: jwk.kty,
        n: jwk.n,
        e: jwk.e,
        alg: "RS256",
        ext: true,
      },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = base64UrlToBytes(parts[2]);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      signature,
      data,
    );
    if (!valid) {
      return { ok: false, error: "bad_signature" };
    }

    const nowSec = Math.floor(now / 1000);
    if (typeof payload.exp !== "number" || nowSec >= payload.exp) {
      return { ok: false, error: "expired" };
    }
    if (typeof payload.nbf === "number" && nowSec + 30 < payload.nbf) {
      return { ok: false, error: "not_yet_valid" };
    }
    const audOk = Array.isArray(payload.aud)
      ? payload.aud.includes(aud)
      : payload.aud === aud;
    if (!audOk) {
      return { ok: false, error: "aud_mismatch" };
    }

    if (typeof payload.iss === "string" && payload.iss.length > 0) {
      let issuerHost = null;
      let teamHost = null;
      try {
        issuerHost = new URL(payload.iss).host;
        teamHost = new URL(teamDomain).host;
      } catch {
        issuerHost = null;
      }
      if (!issuerHost || !teamHost || issuerHost !== teamHost) {
        return { ok: false, error: "issuer_mismatch" };
      }
    }

    return { ok: true, payload };
  } catch {
    return { ok: false, error: "invalid_token" };
  }
}

/**
 * 管理端鉴权：
 * - 优先校验 Cloudflare Access JWT（Cf-Access-Jwt-Assertion，团队 JWKS 验签）
 * - 其次允许 X-Admin-Secret 与 ADMIN_SECRET 恒定时间比较
 * - 两者都未配置时返回 503，拒绝裸奔
 */
export async function authorizeAdmin(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const config = getAdminAuthConfig(env);
  if (!config.accessConfigured && !config.secretConfigured) {
    return { ok: false, status: 503, error: "admin_not_configured" };
  }

  const adminSecretHeader = request.headers.get(ADMIN_SECRET_HEADER);
  const secretMatches = async () => {
    if (!config.secretConfigured || !adminSecretHeader) return false;
    return constantTimeEqual(adminSecretHeader, config.adminSecret);
  };

  if (config.accessConfigured) {
    const jwt = request.headers.get(ACCESS_JWT_HEADER);
    if (jwt) {
      const result = await verifyAccessJwt(jwt, {
        teamDomain: config.teamDomain,
        aud: config.aud,
        fetchImpl,
        now,
      });
      if (result.ok) {
        return { ok: true, method: "access", payload: result.payload };
      }
      // Access 已配置但 JWT 无效：若同时配置了 ADMIN_SECRET 且匹配，允许作为应急通道。
      if (await secretMatches()) {
        return { ok: true, method: "admin_secret" };
      }
      return { ok: false, status: 401, error: "unauthorized" };
    }
    if (await secretMatches()) {
      return { ok: true, method: "admin_secret" };
    }
    return { ok: false, status: 401, error: "unauthorized" };
  }

  if (await secretMatches()) {
    return { ok: true, method: "admin_secret" };
  }
  return { ok: false, status: 401, error: "unauthorized" };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderAccountRows(accounts) {
  if (accounts.length === 0) {
    return '<tr><td colspan="4" class="muted">暂无账号</td></tr>';
  }
  return accounts
    .map(
      (account) => `<tr>
  <td>${escapeHtml(account.account_id)}</td>
  <td>${account.enabled ? "true" : "false"}</td>
  <td>${escapeHtml(account.wake_from)}</td>
  <td>${escapeHtml(account.wake_to)}</td>
</tr>`,
    )
    .join("\n");
}

function renderAdminPage(env) {
  // v2.5：接入 Cloudflare Access 后，页面不再显示 Admin Secret 输入框（免密）。
  const authConfig = getAdminAuthConfig(env);
  const accounts = loadAccounts(env).accounts.map((account) => ({
    account_id: account.account_id,
    enabled: account.enabled,
    wake_from: account.wake_from,
    wake_to: account.wake_to,
  }));
  const missingBackend = [];
  if (!nonEmptyString(env?.CF_API_TOKEN)) missingBackend.push("CF_API_TOKEN");
  if (!nonEmptyString(env?.CF_ACCOUNT_ID)) missingBackend.push("CF_ACCOUNT_ID");
  if (!nonEmptyString(env?.CF_WORKER_NAME)) missingBackend.push("CF_WORKER_NAME");
  const backendNotice =
    missingBackend.length > 0
      ? `<p class="warn">管理后端尚未配置完整，缺少：${escapeHtml(missingBackend.join("、"))}。提交创建会失败。</p>`
      : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>muse-tg-wake 账号管理</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.5; }
  main { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  h2 { font-size: 17px; margin: 24px 0 10px; }
  .muted { opacity: .72; font-size: 13px; }
  .warn { padding: 10px 12px; border: 1px solid #d97706; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid rgba(127,127,127,.35); word-break: break-all; }
  form { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px 16px; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
  input, select, button { font: inherit; padding: 8px; border-radius: 6px; border: 1px solid rgba(127,127,127,.55); background: transparent; color: inherit; }
  input[type="checkbox"] { width: 20px; height: 20px; }
  button { grid-column: 1 / -1; cursor: pointer; padding: 10px; border-color: #2563eb; }
  button[disabled] { opacity: .55; cursor: wait; }
  pre { padding: 12px; overflow-x: auto; border: 1px solid rgba(127,127,127,.35); border-radius: 6px; white-space: pre-wrap; word-break: break-all; }
  #result { margin-top: 16px; }
</style>
</head>
<body>
<main>
  <h1>muse-tg-wake 账号管理</h1>
  <p class="muted">新增账号只需填写表单：Worker 会写入该账号后缀 Secrets、更新 ACCOUNTS_JSON，并调用 Telegram setWebhook。任何 Secret 值都不会在页面回显。</p>
  ${backendNotice}
  <section>
    <h2>现有账号（仅显示非敏感字段）</h2>
    <table>
      <thead><tr><th>account_id</th><th>enabled</th><th>wake_from</th><th>wake_to</th></tr></thead>
      <tbody>
${renderAccountRows(accounts)}
      </tbody>
    </table>
  </section>
  <section>
    <h2>新增账号</h2>
    <form id="account-form" autocomplete="off">
      <label>account_id<input name="account_id" required maxlength="24" pattern="[a-z0-9][a-z0-9_-]{0,23}" placeholder="acct-b"></label>
      <label>wake_from<input name="wake_from" type="email" required placeholder="wake@example.com"></label>
      <label>wake_to<input name="wake_to" type="email" required placeholder="muse-b@example.com"></label>
      <label>mail_channel<select name="mail_channel">
        <option value="resend">resend</option>
        <option value="cf">cf（Cloudflare send_email 绑定）</option>
      </select></label>
      <label>allowed_user_id<input name="allowed_user_id" required inputmode="numeric" placeholder="123456789"></label>
      <label>allowed_chat_ids<input name="allowed_chat_ids" required placeholder="123456789,-1009876543210"></label>
      <label>bot_token<input name="bot_token" type="password" required autocomplete="off" placeholder="该账号 Bot Token"></label>
      <label>resend_api_key<input name="resend_api_key" type="password" autocomplete="off" placeholder="mail_channel=resend 时必填"></label>
      <label>enabled<input name="enabled" type="checkbox" checked></label>
      ${authConfig.accessConfigured ? '<p class="muted" id="admin-secret-note">已接入 Cloudflare Access，免密提交；无需填写 Admin Secret。</p>' : '<label>X-Admin-Secret（仅未接 Cloudflare Access 时需要）<input id="admin_secret" type="password" autocomplete="off" placeholder="ADMIN_SECRET"></label>'}
      <button type="submit" id="submit-btn">创建账号</button>
    </form>
    <p class="muted">提交后生成的 QUEUE_FETCH_SECRET 只显示一次，请立即保存到本地 hook 配置。</p>
    <div id="result" hidden></div>
  </section>
</main>
<script>
(function () {
  var form = document.getElementById("account-form");
  var button = document.getElementById("submit-btn");
  var result = document.getElementById("result");

  function addLine(parent, tag, text, className) {
    var el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    parent.appendChild(el);
    return el;
  }

  function renderResult(data, status) {
    result.hidden = false;
    result.replaceChildren();
    if (data && data.ok) {
      addLine(result, "h2", "创建成功");
      addLine(result, "p", "QUEUE_FETCH_SECRET 只显示这一次，请立即复制保存到本地 hook 配置：", "warn");
      addLine(result, "pre", data.queue_fetch_secret || "");
      addLine(result, "pre", "account_id: " + data.account.account_id + "\\nwebhook_url: " + data.webhook_url + "\\n" + (data.queue_fetch_secret_notice || ""));
      return;
    }
    addLine(result, "h2", "创建失败（HTTP " + status + "）");
    addLine(result, "pre", JSON.stringify(data, null, 2));
  }

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    button.disabled = true;
    result.hidden = true;
    try {
      var payload = {
        account_id: form.elements.account_id.value.trim(),
        wake_from: form.elements.wake_from.value.trim(),
        wake_to: form.elements.wake_to.value.trim(),
        mail_channel: form.elements.mail_channel.value,
        allowed_user_id: form.elements.allowed_user_id.value.trim(),
        allowed_chat_ids: form.elements.allowed_chat_ids.value.trim(),
        bot_token: form.elements.bot_token.value.trim(),
        resend_api_key: form.elements.resend_api_key.value.trim(),
        enabled: form.elements.enabled.checked
      };
      var headers = { "content-type": "application/json" };
      var adminSecretField = document.getElementById("admin_secret");
      if (adminSecretField && adminSecretField.value) {
        headers["X-Admin-Secret"] = adminSecretField.value;
      }
      var response = await fetch("/admin/accounts", {
        method: "POST",
        headers: headers,
        body: JSON.stringify(payload)
      });
      var data = null;
      try { data = await response.json(); } catch (e) { data = { ok: false, error: "bad_response" }; }
      renderResult(data, response.status);
      if (data && data.ok) {
        form.elements.bot_token.value = "";
        form.elements.resend_api_key.value = "";
      }
    } catch (e) {
      renderResult({ ok: false, error: "network_error" }, 0);
    } finally {
      button.disabled = false;
    }
  });
})();
</script>
</body>
</html>`;
}

export async function handleAdminPage(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) {
    return json({ ok: false, error: auth.error }, auth.status);
  }
  return html(renderAdminPage(env), 200);
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function normalizeChatIds(value) {
  let parts;
  if (Array.isArray(value)) {
    parts = value.map((part) => String(part).trim());
  } else if (typeof value === "string") {
    parts = value.split(",").map((part) => part.trim());
  } else {
    return null;
  }
  const result = [];
  for (const part of parts) {
    if (part === "") continue;
    if (!/^-?\d{1,20}$/.test(part)) return null;
    if (!result.includes(part)) result.push(part);
  }
  return result.length > 0 ? result.join(",") : null;
}

function normalizeMailChannel(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return "resend";
  }
  const channel = String(value).trim().toLowerCase();
  if (channel === "resend") return "resend";
  if (channel === "cf" || channel === "send_email") return "send_email";
  return null;
}

function normalizeEnabled(value) {
  if (value === undefined) return true;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

/**
 * 校验管理页提交字段。只返回字段级错误码，不回显任何 Secret 值。
 */
export function validateAccountPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: { body: "invalid_object" } };
  }
  const errors = {};

  const accountId =
    typeof body.account_id === "string" ? body.account_id.trim() : "";
  if (!accountId) errors.account_id = "required";
  else if (!ACCOUNT_ID_RE.test(accountId)) errors.account_id = "invalid_format";

  const wakeFrom =
    typeof body.wake_from === "string" ? body.wake_from.trim() : "";
  if (!wakeFrom) errors.wake_from = "required";
  else if (wakeFrom.length > 254 || !EMAIL_RE.test(wakeFrom)) {
    errors.wake_from = "invalid_email";
  }

  const wakeTo = typeof body.wake_to === "string" ? body.wake_to.trim() : "";
  if (!wakeTo) errors.wake_to = "required";
  else if (wakeTo.length > 254 || !EMAIL_RE.test(wakeTo)) {
    errors.wake_to = "invalid_email";
  }

  const mailChannel = normalizeMailChannel(body.mail_channel);
  if (mailChannel === null) errors.mail_channel = "invalid_channel";

  const rawUserId =
    typeof body.allowed_user_id === "number"
      ? String(body.allowed_user_id)
      : typeof body.allowed_user_id === "string"
        ? body.allowed_user_id.trim()
        : "";
  if (!rawUserId) errors.allowed_user_id = "required";
  else if (!/^\d{1,20}$/.test(rawUserId)) {
    errors.allowed_user_id = "invalid_user_id";
  }

  const allowedChatIds = normalizeChatIds(body.allowed_chat_ids);
  if (allowedChatIds === null) errors.allowed_chat_ids = "invalid_chat_ids";

  const botToken =
    typeof body.bot_token === "string" ? body.bot_token.trim() : "";
  if (!botToken) errors.bot_token = "required";
  else if (botToken.length > 512 || /\s/.test(botToken)) {
    errors.bot_token = "invalid_token";
  }

  const resendKey =
    typeof body.resend_api_key === "string"
      ? body.resend_api_key.trim()
      : "";
  if (mailChannel === "resend" && !resendKey) {
    errors.resend_api_key = "required";
  } else if (resendKey && (resendKey.length > 512 || /\s/.test(resendKey))) {
    errors.resend_api_key = "invalid_key";
  }

  const enabled = normalizeEnabled(body.enabled);
  if (enabled === null) errors.enabled = "invalid_boolean";

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      account_id: accountId,
      wake_from: wakeFrom,
      wake_to: wakeTo,
      mail_channel: mailChannel,
      allowed_user_id: rawUserId,
      allowed_chat_ids: allowedChatIds,
      bot_token: botToken,
      resend_api_key: resendKey,
      enabled,
    },
  };
}

function parseAccountsText(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, list: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return { ok: false };
  }
  if (Array.isArray(parsed)) return { ok: true, list: parsed };
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.accounts)) {
    return { ok: true, list: parsed.accounts };
  }
  return { ok: false };
}

function describeError(error) {
  if (!error || typeof error !== "object") {
    return { code: "request_failed" };
  }
  const detail = { code: error.message || "request_failed" };
  if (error.status !== undefined) detail.http_status = error.status;
  if (Array.isArray(error.codes) && error.codes.length > 0) {
    detail.cf_error_codes = error.codes;
  }
  return detail;
}

function cfBaseUrl(env) {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    env.CF_ACCOUNT_ID,
  )}/workers/scripts/${encodeURIComponent(env.CF_WORKER_NAME)}`;
}

async function cfRequest(fetchImpl, env, method, path, { jsonBody, formBody } = {}) {
  const headers = { Authorization: `Bearer ${env.CF_API_TOKEN}` };
  const init = { method, headers };
  if (jsonBody !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(jsonBody);
  } else if (formBody !== undefined) {
    init.body = formBody;
  }

  let response;
  try {
    response = await fetchImpl(`${cfBaseUrl(env)}${path}`, init);
  } catch {
    const error = new Error("cloudflare_request_failed");
    throw error;
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok || !payload || payload.success !== true) {
    const error = new Error("cloudflare_api_error");
    error.status = response.status;
    error.codes = Array.isArray(payload?.errors)
      ? payload.errors
          .map((item) => item && item.code)
          .filter((code) => code !== undefined && code !== null)
      : [];
    throw error;
  }
  return payload.result;
}

function filterPreservedBindings(bindings) {
  if (!Array.isArray(bindings)) return [];
  return bindings
    .filter(
      (binding) =>
        binding &&
        typeof binding === "object" &&
        binding.type !== "secret_text" &&
        binding.type !== "secret_key" &&
        !(binding.type === "plain_text" && binding.name === "ACCOUNTS_JSON"),
    )
    .map((binding) => ({ ...binding }));
}

async function patchAccountsConfig(fetchImpl, env, previousBindings, accountsText) {
  const bindings = [
    ...filterPreservedBindings(previousBindings),
    { type: "plain_text", name: "ACCOUNTS_JSON", text: accountsText },
  ];
  const form = new FormData();
  form.append(
    "settings",
    JSON.stringify({ bindings, keep_bindings: ["secret_text"] }),
  );
  await cfRequest(fetchImpl, env, "PATCH", "/settings", { formBody: form });
}

async function deleteSecrets(fetchImpl, env, names) {
  const deleted = [];
  for (const name of names) {
    try {
      await cfRequest(
        fetchImpl,
        env,
        "DELETE",
        `/secrets/${encodeURIComponent(name)}`,
      );
      deleted.push(name);
    } catch {
      // 回滚清理是 best-effort；失败不覆盖主错误。
    }
  }
  return deleted;
}

function buildSecrets(input, suffix) {
  const webhookSecret = randomToken("tgw_", 24);
  const queueFetchSecret = randomToken("qfs_", 24);
  const entries = [
    { name: `TG_WEBHOOK_SECRET__${suffix}`, value: webhookSecret },
    { name: `ALLOWED_USER_ID__${suffix}`, value: input.allowed_user_id },
    { name: `ALLOWED_CHAT_IDS__${suffix}`, value: input.allowed_chat_ids },
    { name: `QUEUE_FETCH_SECRET__${suffix}`, value: queueFetchSecret },
    { name: `TG_BOT_TOKEN__${suffix}`, value: input.bot_token },
  ];
  if (input.resend_api_key) {
    entries.push({
      name: `RESEND_API_KEY__${suffix}`,
      value: input.resend_api_key,
    });
  }
  return { entries, webhookSecret, queueFetchSecret };
}

function backendMissing(env) {
  const missing = [];
  if (!nonEmptyString(env?.CF_API_TOKEN)) missing.push("CF_API_TOKEN");
  if (!nonEmptyString(env?.CF_ACCOUNT_ID)) missing.push("CF_ACCOUNT_ID");
  if (!nonEmptyString(env?.CF_WORKER_NAME)) missing.push("CF_WORKER_NAME");
  return missing;
}

/**
 * 开通账号主流程（顺序固定）：
 *   0. 读取现有 Worker settings（保留既有 vars / bindings 与其他账号）
 *   1. 写入该账号后缀 Secrets（含自动生成的 Webhook / Queue Secret）
 *   2. 更新 ACCOUNTS_JSON 变量（keep_bindings: ["secret_text"]）
 *   3. 用 bot_token 调 Telegram setWebhook
 * 任一步失败立即停止并回滚已完成的步骤，响应只报告失败步骤与安全错误码。
 */
export async function provisionAccount(
  env,
  input,
  { fetchImpl = globalThis.fetch } = {},
) {
  const suffix = secretSuffixFor(input.account_id);
  const { entries, webhookSecret, queueFetchSecret } = buildSecrets(
    input,
    suffix,
  );

  // 0. 读取当前设置：失败时不产生任何副作用。
  let currentSettings;
  try {
    currentSettings = await cfRequest(fetchImpl, env, "GET", "/settings");
  } catch (error) {
    return {
      status: 502,
      body: {
        ok: false,
        error: "provision_failed",
        failed_step: "config_read",
        detail: describeError(error),
        completed: {
          secrets_written: [],
          config_updated: false,
          webhook_set: false,
        },
        hint: "读取 Worker 现有配置失败：未写入任何 Secret、未修改 ACCOUNTS_JSON、未设置 Webhook；请检查 CF_API_TOKEN 权限（Workers Scripts Edit）与 CF_ACCOUNT_ID / CF_WORKER_NAME。",
      },
    };
  }

  const previousBindings = Array.isArray(currentSettings?.bindings)
    ? currentSettings.bindings
    : [];
  const existingConfigBinding = previousBindings.find(
    (binding) =>
      binding &&
      binding.type === "plain_text" &&
      binding.name === "ACCOUNTS_JSON",
  );
  const originalAccountsText =
    existingConfigBinding && typeof existingConfigBinding.text === "string"
      ? existingConfigBinding.text
      : typeof env.ACCOUNTS_JSON === "string"
        ? env.ACCOUNTS_JSON
        : "";
  const parsedAccounts = parseAccountsText(originalAccountsText);
  if (!parsedAccounts.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        error: "accounts_config_invalid",
        failed_step: "config_read",
        completed: {
          secrets_written: [],
          config_updated: false,
          webhook_set: false,
        },
        hint: "现有 ACCOUNTS_JSON 不是合法 JSON 数组：未做任何修改，请先修复配置。",
      },
    };
  }

  if (
    parsedAccounts.list.some(
      (entry) => entry && entry.account_id === input.account_id,
    )
  ) {
    return {
      status: 409,
      body: {
        ok: false,
        error: "account_exists",
        account_id: input.account_id,
      },
    };
  }
  const suffixCollision = parsedAccounts.list.some(
    (entry) =>
      entry &&
      typeof entry.account_id === "string" &&
      entry.account_id !== input.account_id &&
      secretSuffixFor(entry.account_id) === suffix,
  );
  if (suffixCollision) {
    return {
      status: 409,
      body: {
        ok: false,
        error: "secret_suffix_collision",
        account_id: input.account_id,
      },
    };
  }

  // 1. 写入 Secrets。
  const written = [];
  for (const entry of entries) {
    try {
      await cfRequest(fetchImpl, env, "PUT", "/secrets", {
        jsonBody: { name: entry.name, text: entry.value, type: "secret_text" },
      });
      written.push(entry.name);
    } catch (error) {
      const deleted = await deleteSecrets(fetchImpl, env, written);
      return {
        status: 502,
        body: {
          ok: false,
          error: "provision_failed",
          failed_step: "secrets",
          failed_secret: entry.name,
          detail: describeError(error),
          completed: {
            secrets_written: written,
            config_updated: false,
            webhook_set: false,
          },
          rollback: { secrets_deleted: deleted },
          hint: "写入 Secret 阶段失败：ACCOUNTS_JSON 未修改、Webhook 未设置，账号未上线；已尝试删除本次已写入的 Secret，修复权限/网络后可直接重试。",
        },
      };
    }
  }

  // 2. 更新 ACCOUNTS_JSON（保留其他账号、既有 vars 与 bindings）。
  const nextEntry = {
    account_id: input.account_id,
    wake_from: input.wake_from,
    wake_to: input.wake_to,
    mail_channel: input.mail_channel,
    enabled: input.enabled,
  };
  const nextAccountsText = JSON.stringify([...parsedAccounts.list, nextEntry]);
  try {
    await patchAccountsConfig(
      fetchImpl,
      env,
      previousBindings,
      nextAccountsText,
    );
  } catch (error) {
    const deleted = await deleteSecrets(fetchImpl, env, written);
    return {
      status: 502,
      body: {
        ok: false,
        error: "provision_failed",
        failed_step: "config",
        detail: describeError(error),
        completed: {
          secrets_written: written,
          config_updated: false,
          webhook_set: false,
        },
        rollback: { secrets_deleted: deleted },
        hint: "更新 ACCOUNTS_JSON 阶段失败：Webhook 未设置，账号未上线；已尝试清理刚写入的 Secret。若 Cloudflare 侧可能已部分应用配置，请先在控制台确认 ACCOUNTS_JSON 不含该账号再重试。",
      },
    };
  }

  // 3. 调用 Telegram setWebhook。
  const baseUrl = (
    nonEmptyString(env?.PUBLIC_BASE_URL)
      ? env.PUBLIC_BASE_URL.trim()
      : DEFAULT_PUBLIC_BASE_URL
  ).replace(/\/+$/g, "");
  const webhookUrl = `${baseUrl}/webhook/${input.account_id}`;
  let telegramResponse = null;
  let telegramData = null;
  let telegramError = null;
  try {
    telegramResponse = await fetchImpl(
      `https://api.telegram.org/bot${input.bot_token}/setWebhook`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: webhookSecret,
          allowed_updates: ["message", "callback_query"],
        }),
      },
    );
    try {
      telegramData = await telegramResponse.json();
    } catch {
      telegramData = null;
    }
    if (
      !telegramResponse.ok ||
      !telegramData ||
      telegramData.ok !== true
    ) {
      telegramError = {
        code: "telegram_setwebhook_failed",
        http_status: telegramResponse.status,
        telegram_error_code:
          typeof telegramData?.error_code === "number"
            ? telegramData.error_code
            : null,
        telegram_description:
          typeof telegramData?.description === "string"
            ? telegramData.description.slice(0, 200)
            : null,
      };
    }
  } catch {
    telegramError = { code: "telegram_request_failed" };
  }

  if (telegramError) {
    let configRestored = false;
    try {
      await patchAccountsConfig(
        fetchImpl,
        env,
        previousBindings,
        originalAccountsText || "[]",
      );
      configRestored = true;
    } catch {
      configRestored = false;
    }
    const deleted = await deleteSecrets(fetchImpl, env, written);
    return {
      status: 502,
      body: {
        ok: false,
        error: "provision_failed",
        failed_step: "setWebhook",
        detail: telegramError,
        completed: {
          secrets_written: written,
          config_updated: true,
          webhook_set: false,
        },
        rollback: {
          config_restored: configRestored,
          secrets_deleted: deleted,
        },
        hint: configRestored
          ? "Telegram setWebhook 失败：已回滚 ACCOUNTS_JSON 并清理本次写入的 Secret，账号未上线；请检查 Bot Token 或网络后重试。"
          : "Telegram setWebhook 失败且自动回滚 ACCOUNTS_JSON 失败：账号可能已留在配置中。请立即在 Cloudflare 控制台从 ACCOUNTS_JSON 移除该账号并清理本次写入的 Secret，再重试。",
      },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      account: {
        account_id: nextEntry.account_id,
        wake_from: nextEntry.wake_from,
        wake_to: nextEntry.wake_to,
        mail_channel: nextEntry.mail_channel,
        enabled: nextEntry.enabled,
      },
      webhook_url: webhookUrl,
      queue_fetch_secret: queueFetchSecret,
      queue_fetch_secret_notice:
        "QUEUE_FETCH_SECRET 仅本次响应显示一次，请立即保存到本地 hook 配置；服务端不会再次返回。",
      steps: {
        secrets_written: written,
        config_updated: true,
        webhook_set: true,
      },
    },
  };
}

export async function handleAdminCreateAccount(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) {
    return json({ ok: false, error: auth.error }, auth.status);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const validation = validateAccountPayload(body);
  if (!validation.ok) {
    return json(
      { ok: false, error: "validation_failed", fields: validation.errors },
      400,
    );
  }

  const missing = backendMissing(env);
  if (missing.length > 0) {
    return json(
      { ok: false, error: "admin_backend_not_configured", missing },
      503,
    );
  }

  const result = await provisionAccount(env, validation.value, { fetchImpl });
  return json(result.body, result.status);
}
