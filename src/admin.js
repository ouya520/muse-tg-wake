import {
  ACCOUNT_ID_RE,
  IDENTIFY_CODE_RE,
  accountIdFromIdentifyCode,
  doNameForAccount,
  loadAccounts,
  makeIdentifyCode,
  readAccountSecret,
  resolveAccount,
  secretSuffixFor,
} from "./config.js";
import { ACCOUNT_HEADER } from "./durable-object.js";
import {
  deleteTelegramWebhook,
  getMe,
  getTelegramWebhookInfo,
  sendTextMessage,
  setTelegramWebhook,
} from "./telegram.js";
import { sanitizeMailError, sendWakeMail } from "./mail.js";
import { runGroupPermissionChecks } from "./group-permission-check.js";
import { buildSelfCheck, renderSelfCheck } from "./ops-selfcheck.js";
import { VERSION } from "./config.js";
import { readJsonLimited } from "./body.js";
import { constantTimeEqual, randomToken } from "./secure.js";
import {
  ADMIN_SECRET_SESSION_KEY,
  hasAdminCredentials,
  loginResponse,
} from "./login.js";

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

/** v3.9: PUBLIC_BASE_URL must be https origin; invalid falls back to default. */
export function publicBaseUrl(env) {
  const raw = nonEmptyString(env?.PUBLIC_BASE_URL) ? env.PUBLIC_BASE_URL.trim() : DEFAULT_PUBLIC_BASE_URL;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return u.origin;
  } catch {}
  return DEFAULT_PUBLIC_BASE_URL;
}
export function isValidWebhookSecret(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,512}$/.test(value.trim());
}
async function readAdminJson(request) {
  const parsed = await readJsonLimited(request, 64 * 1024);
  if (!parsed.ok) return { ok: false, status: parsed.status, error: parsed.status === 413 ? "payload_too_large" : "bad_json" };
  return { ok: true, body: parsed.body };
}
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function normalizeTeamDomain(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  value = value.replace(/^http:\/\//i, "https://");
  if (!/^https:\/\//i.test(value)) value = `https://${value}`;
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

    if (true) { // v3.8: iss is required
      let issuerUrl = null;
      let teamHost = null;
      try {
        issuerUrl = new URL(payload.iss);
        teamHost = new URL(teamDomain).host;
      } catch {
        issuerUrl = null;
      }
      if (!issuerUrl || issuerUrl.protocol !== "https:" || !teamHost || issuerUrl.host !== teamHost || !["", "/"].includes(issuerUrl.pathname)) {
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
    return '<tr><td colspan="5" class="muted">暂无账号</td></tr>';
  }
  return accounts
    .map(
      (account) => `<tr>
  <td>${escapeHtml(account.account_id)}</td>
  <td>${account.enabled ? "true" : "false"}</td>
  <td>${escapeHtml(account.wake_from)}</td>
  <td>${escapeHtml(account.wake_to)}</td>
  <td class="ops">
    <button type="button" class="test-btn" data-account="${escapeHtml(account.account_id)}">测试</button>
    <button type="button" class="edit-btn" data-account="${escapeHtml(account.account_id)}" data-enabled="${account.enabled ? "true" : "false"}" data-wake-from="${escapeHtml(account.wake_from)}" data-wake-to="${escapeHtml(account.wake_to)}" data-mail-channel="${escapeHtml(account.mail_channel || "resend")}">编辑</button>
    <button type="button" class="toggle-btn" data-account="${escapeHtml(account.account_id)}" data-enabled="${account.enabled ? "true" : "false"}">${account.enabled ? "停用" : "启用"}</button>
    <button type="button" class="rotate-btn" data-account="${escapeHtml(account.account_id)}">轮换队列密钥</button>
    <button type="button" class="delete-btn" data-account="${escapeHtml(account.account_id)}">删除</button>
  </td>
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
    mail_channel: account.mail_channel,
  }));
  const defaults = loadGlobalDefaults(env);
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
  #result, #test-result, #identify-result, #edit-result, #op-result, #defaults-result { margin-top: 12px; }
  .copy-btn { grid-column: auto; width: auto; padding: 6px 12px; margin-top: 6px; }
  .identify { grid-column: 1 / -1; border: 1px solid rgba(127,127,127,.35); border-radius: 6px; padding: 10px 12px; }
  .identify button { grid-column: auto; width: auto; padding: 8px 14px; }
  .ops button { grid-column: auto; width: auto; padding: 5px 10px; margin: 2px 4px 2px 0; cursor: pointer; }
  .test-btn { border-color: #2563eb; }
  .edit-btn { border-color: #2563eb; }
  .toggle-btn { border-color: #d97706; }
  .delete-btn { border-color: #dc2626; }
  .edit-panel { grid-column: 1 / -1; border: 1px solid rgba(127,127,127,.35); border-radius: 6px; padding: 10px 12px; }
  .edit-panel button { grid-column: auto; width: auto; padding: 8px 14px; }
  /* v3.2：编辑区块默认收起；保存/取消后收起，成功提示写回列表区结果。 */
  #edit-section[hidden] { display: none; }
  #edit-cancel { grid-column: auto; width: auto; padding: 8px 14px; border-color: #6b7280; }
  #confirm-panel { grid-column: 1 / -1; border: 1px solid #dc2626; border-radius: 6px; padding: 10px 12px; margin-top: 12px; }
  #confirm-panel button { grid-column: auto; width: auto; padding: 8px 14px; margin-right: 8px; }
  a { color: #2563eb; word-break: break-all; }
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
      <thead><tr><th>account_id</th><th>enabled</th><th>wake_from</th><th>wake_to</th><th>操作</th></tr></thead>
      <tbody>
${renderAccountRows(accounts)}
      </tbody>
    </table>
    <div id="test-result" hidden></div>
    <div id="op-result" hidden></div>
    <div id="confirm-panel" hidden>
      <h3 id="confirm-title">确认操作</h3>
      <p class="muted" id="confirm-desc"></p>
      <label>请输入 <code id="confirm-expected"></code> 以确认<input id="confirm-input" autocomplete="off" placeholder="在此输入账号 ID"></label>
      <button type="button" id="confirm-ok">确认</button>
      <button type="button" id="confirm-cancel">取消</button>
    </div>
  </section>
  <section id="edit-section" hidden>
    <h2>编辑账号</h2>
    <p class="muted">默认收起；点上方某账号「编辑」后才展开并填入该账号。Secret 类字段（allowed_user_id / allowed_chat_ids / bot_token / resend_api_key）留空即保留原值；页面永不回显 Secret 值。改 bot_token 会重新设置 Webhook。保存成功或点「取消」后自动收起。</p>
    <form id="edit-form" autocomplete="off">
      <label>account_id<input name="account_id" id="edit-account-id" readonly placeholder="点上方编辑按钮自动填入"></label>
      <label>wake_from<input name="wake_from" id="edit-wake-from" type="email" placeholder="留空不改"></label>
      <label>wake_to<input name="wake_to" id="edit-wake-to" type="email" placeholder="留空不改"></label>
      <label>mail_channel<select name="mail_channel" id="edit-mail-channel">
        <option value="">留空不改</option>
        <option value="resend">resend</option>
        <option value="cf">cf（send_email）</option>
      </select></label>
      <label>allowed_user_id<input name="allowed_user_id" type="text" inputmode="numeric" placeholder="留空不改"></label>
      <label>allowed_chat_ids<input name="allowed_chat_ids" type="text" placeholder="留空不改"></label>
      <label>bot_token<input name="bot_token" type="password" autocomplete="off" placeholder="留空不改，填了才更新"></label>
      <label>resend_api_key<input name="resend_api_key" type="password" autocomplete="off" placeholder="留空不改，填了才更新"></label>
      <label>enabled<input name="enabled" id="edit-enabled" type="checkbox"></label>
      <button type="submit" id="edit-submit">保存修改</button>
      <button type="button" id="edit-cancel">取消</button>
    </form>
    <div id="edit-result" hidden></div>
  </section>
  <section>
    <h2>全局默认（v2.9）</h2>
    <p class="muted">保存后，新增账号的 wake_from / resend_api_key 留空即自动使用这里的值。DEFAULT_WAKE_FROM 以普通变量保存；DEFAULT_RESEND_API_KEY 以 Secret 保存，只在下方显示「已配/未配」，<strong>绝不回显密钥</strong>。留空表示保留原值。</p>
    <form id="defaults-form" autocomplete="off">
      <label>DEFAULT_WAKE_FROM（当前：${defaults.wake_from_configured ? escapeHtml(defaults.wake_from) : "未配置"}）<input name="default_wake_from" type="email" placeholder="wake@example.com（留空不改）"></label>
      <label>DEFAULT_RESEND_API_KEY（当前：${defaults.resend_api_key_configured ? "已配" : "未配"}）<input name="default_resend_api_key" type="password" autocomplete="off" placeholder="留空不改"></label>
      <button type="submit" id="defaults-submit">保存全局默认</button>
    </form>
    <div id="defaults-result" hidden></div>
  </section>
  <section>
    <h2>新增账号</h2>
    <form id="account-form" autocomplete="off">
      <label>account_id<input name="account_id" required maxlength="24" pattern="[a-z0-9][a-z0-9_-]{0,23}" placeholder="识别 Bot 后自动生成，可修改"></label>
      <label>wake_from（可选，留空用全局默认）<input name="wake_from" type="email" placeholder="留空使用 DEFAULT_WAKE_FROM"></label>
      <label>wake_to<input name="wake_to" type="email" required placeholder="muse-b@example.com"></label>
      <label>mail_channel<select name="mail_channel">
        <option value="resend">resend</option>
        <option value="cf">cf（Cloudflare send_email 绑定）</option>
      </select></label>
      <label>allowed_user_id<input name="allowed_user_id" required inputmode="numeric" placeholder="123456789"></label>
      <label>allowed_chat_ids<input name="allowed_chat_ids" required placeholder="123456789,-1009876543210"></label>
      <label>bot_token<input name="bot_token" type="password" required autocomplete="off" placeholder="该账号 Bot Token"></label>
      <div class="identify">
        <button type="button" id="identify-btn">识别 Bot</button>
        <p class="muted">识别会临时接管该 Bot 的 Webhook（10 分钟有效）；完成后 Worker 自动恢复原地址。若该 Bot 原已有 Webhook，识别结果会给出风险提示。</p>
        <div id="identify-result" hidden></div>
      </div>
      <label>resend_api_key（${defaults.resend_api_key_configured ? "可选，留空用全局默认" : "必填：全局默认未配置"}）<input name="resend_api_key" type="password" autocomplete="off" placeholder="${defaults.resend_api_key_configured ? "留空使用 DEFAULT_RESEND_API_KEY" : "必须填写，或先保存全局默认"}"></label>
      ${defaults.resend_api_key_configured ? "" : '<p class="warn" id="resend-required-notice">DEFAULT_RESEND_API_KEY 未配置：请在上方填写本账号的 resend_api_key，或先到「全局默认」保存后再创建。</p>'}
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
  var KEY = ${JSON.stringify(ADMIN_SECRET_SESSION_KEY)};
  // v3.2：页面渲染时的全局默认状态，供创建表单做必填提示。
  var resendDefaultConfigured = ${defaults.resend_api_key_configured ? "true" : "false"};
  var form = document.getElementById("account-form");
  var button = document.getElementById("submit-btn");
  var result = document.getElementById("result");
  var adminSecretField = document.getElementById("admin_secret");
  var identifyBtn = document.getElementById("identify-btn");
  var identifyResult = document.getElementById("identify-result");
  var testResult = document.getElementById("test-result");
  var pollTimer = null;

  // v2.6：复用登录页存入 sessionStorage 的 Secret，避免每次操作都重输。
  try {
    var savedSecret = sessionStorage.getItem(KEY);
    if (savedSecret && adminSecretField) adminSecretField.value = savedSecret;
  } catch (e) {}

  function adminHeaders(extra) {
    var headers = Object.assign({}, extra || {});
    var secret = adminSecretField && adminSecretField.value ? adminSecretField.value : "";
    if (!secret) {
      try { secret = sessionStorage.getItem(KEY) || ""; } catch (e) {}
    }
    if (secret) headers["X-Admin-Secret"] = secret;
    return headers;
  }

  function addLine(parent, tag, text, className) {
    var el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    parent.appendChild(el);
    return el;
  }

  // v3.1：统一读取响应与显示错误（HTTP 状态 + 服务端错误原文）。
  var FLASH_KEY = "__TG_WAKE_ADMIN_FLASH__";
  async function readJson(resp) {
    var raw = await resp.text();
    var data = null;
    try { data = JSON.parse(raw); } catch (err) { data = { ok: false, error: "bad_response" }; }
    return { data: data, raw: raw };
  }
  function errorText(resp, parsed) {
    var parts = ["HTTP " + resp.status];
    if (parsed.data && parsed.data.error) parts.push(String(parsed.data.error));
    if (parsed.data && parsed.data.failed_step) parts.push("failed_step=" + String(parsed.data.failed_step));
    // v3.3：展示 Cloudflare 错误码/信息便于排查（响应不含任何 Secret 值）。
    var detail = parsed.data && parsed.data.detail;
    if (detail && typeof detail === "object") {
      if (Array.isArray(detail.cf_error_codes) && detail.cf_error_codes.length) {
        parts.push("cf_error_codes=" + detail.cf_error_codes.join(","));
      }
      if (Array.isArray(detail.cf_error_messages) && detail.cf_error_messages.length) {
        parts.push("cf_error_messages=" + detail.cf_error_messages.join("; "));
      }
      if (detail.http_status !== undefined && detail.http_status !== null) {
        parts.push("cf_http_status=" + String(detail.http_status));
      }
    }
    var raw = (parsed.raw || "").trim();
    if (raw && (!parsed.data || !parsed.data.error || Object.keys(parsed.data).length === 0)) {
      parts.push(raw.slice(0, 500));
    }
    return parts.join("：");
  }
  function showFailure(container, resp, parsed, prefix) {
    container.hidden = false;
    container.replaceChildren();
    addLine(container, "h3", (prefix || "操作失败") + "（HTTP " + resp.status + "）", "warn");
    addLine(container, "pre", errorText(resp, parsed));
  }
  function flashAndReload(text) {
    try { sessionStorage.setItem(FLASH_KEY, text); } catch (e) {}
    window.location.reload();
  }

  function renderResult(data, status, parsed) {
    result.hidden = false;
    result.replaceChildren();
    if (data && data.ok) {
      addLine(result, "h2", "创建成功");
      addLine(result, "p", "QUEUE_FETCH_SECRET 只显示这一次，请立即复制保存到本地 hook 配置：", "warn");
      addLine(result, "pre", data.queue_fetch_secret || "");
      addLine(result, "pre", "account_id: " + data.account.account_id + "\\nwebhook_url: " + data.webhook_url + "\\n" + (data.queue_fetch_secret_notice || ""));
      var verify = data.verification_mail;
      addLine(result, "p", "验证邮件：" + (verify ? (verify.ok ? "已发送到 wake_to" : "发送失败（" + (verify.error || "unknown") + "），不影响账号开通") : "未发送"));
      if (data.install_command) {
        addLine(result, "h3", "Muse 侧一键安装命令（含本次 queue-secret，仅显示一次）");
        addLine(result, "pre", data.install_command);
        var copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "copy-btn";
        copyBtn.textContent = "复制安装命令";
        copyBtn.addEventListener("click", async function () {
          var text = data.install_command;
          try {
            await navigator.clipboard.writeText(text);
            copyBtn.textContent = "已复制";
          } catch (e) {
            var ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand("copy"); copyBtn.textContent = "已复制"; }
            catch (err) { copyBtn.textContent = "复制失败，请手动选择"; }
            document.body.removeChild(ta);
          }
        });
        result.appendChild(copyBtn);
      }
      return;
    }
    showFailure(result, { status: status }, parsed || { data: data, raw: "" }, "创建失败");
    // v3.2：网络中断/超时可能只是浏览器断开，后台仍在写 Secret；先确认列表再重试。
    if (status === 0 || (data && data.error === "network_error")) {
      addLine(result, "p", "网络中断或请求超时：账号可能已在后台创建。请先到上方账号列表确认是否已存在，避免重复创建。", "warn");
    }
    addLine(result, "p", "可重试：确认列表没有同名账号后，修正错误并重新点「创建账号」。", "warn");
    if (data && data.fields && data.fields.resend_api_key) {
      addLine(result, "p", "resend_api_key 必填：请先到「全局默认」保存 DEFAULT_RESEND_API_KEY，或在上方表单为本账号填写。", "warn");
    }
  }

  function renderIdentifyError(text) {
    identifyResult.hidden = false;
    identifyResult.replaceChildren();
    addLine(identifyResult, "p", text, "warn");
  }

  function startIdentifyPoll(pollUrl) {
    if (pollTimer) clearInterval(pollTimer);
    var tries = 0;
    pollTimer = setInterval(async function () {
      tries += 1;
      if (tries > 300) {
        clearInterval(pollTimer);
        renderIdentifyError("等待超时（10 分钟），请重新识别。");
        return;
      }
      try {
        var resp = await fetch(pollUrl, {
          method: "GET",
          headers: adminHeaders(),
          cache: "no-store"
        });
        var data = null;
        try { data = await resp.json(); } catch (e) { data = {}; }
        if (resp.status === 200 && data.ok) {
          clearInterval(pollTimer);
          form.elements.allowed_user_id.value = data.user_id || "";
          form.elements.allowed_chat_ids.value = data.chat_id || "";
          identifyResult.replaceChildren();
          addLine(identifyResult, "p", "识别成功：已回填 allowed_user_id 与 allowed_chat_ids。");
        } else if (resp.status === 202) {
          // 用户还未点击深链发送 /start，继续轮询。
        } else if (resp.status === 401) {
          clearInterval(pollTimer);
          renderIdentifyError("鉴权失败，请重新登录管理页。");
        } else if (resp.status === 404 || resp.status === 410) {
          clearInterval(pollTimer);
          renderIdentifyError("识别码已失效或已被使用，请重新识别。");
        }
      } catch (e) {}
    }, 2000);
  }

  if (identifyBtn && identifyResult) {
    identifyBtn.addEventListener("click", async function () {
      var accountId = form.elements.account_id.value.trim();
      var botToken = form.elements.bot_token.value.trim();
      if (!botToken) {
        renderIdentifyError("请先填写 bot_token（account_id 可留空，识别后自动生成）。");
        return;
      }
      identifyBtn.disabled = true;
      identifyResult.hidden = false;
      identifyResult.replaceChildren();
      addLine(identifyResult, "p", "正在验证 Bot…", "muted");
      try {
        var resp = await fetch("/admin/identify", {
          method: "POST",
          headers: adminHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ account_id: accountId, bot_token: botToken })
        });
        var parsed = await readJson(resp);
        var data = parsed.data;
        identifyResult.replaceChildren();
        if (!resp.ok || !data.ok) {
          showFailure(identifyResult, resp, parsed, "识别失败");
          if (data.detail && data.detail.error) addLine(identifyResult, "pre", String(data.detail.error));
          return;
        }
        addLine(identifyResult, "p", "Bot 验证通过：@" + data.bot.username + "（id=" + data.bot.id + "）");
        if (data.warning) addLine(identifyResult, "p", data.warning, "warn");
        if (data.suggested_account_id) {
          form.elements.account_id.value = data.suggested_account_id;
          addLine(identifyResult, "p", "已按 Bot 名称生成建议 account_id：" + data.suggested_account_id + "（可修改；重名已自动加后缀）");
        }
        addLine(identifyResult, "p", "让用户点击下面的深链并给 Bot 发送 /start：");
        var link = document.createElement("a");
        link.href = data.deep_link;
        link.textContent = data.deep_link;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        identifyResult.appendChild(link);
        addLine(identifyResult, "p", "正在等待回填…（识别码 10 分钟内有效）", "muted");
        startIdentifyPoll(data.poll_url);
      } catch (e) {
        renderIdentifyError("网络错误，请重试。");
      } finally {
        identifyBtn.disabled = false;
      }
    });
  }

  var testButtons = document.querySelectorAll(".test-btn");
  for (var i = 0; i < testButtons.length; i += 1) {
    testButtons[i].addEventListener("click", async function (event) {
      var btn = event.currentTarget;
      var id = btn.getAttribute("data-account");
      btn.disabled = true;
      testResult.hidden = false;
      testResult.replaceChildren();
      addLine(testResult, "p", "正在测试 " + id + " …", "muted");
      try {
        var resp = await fetch("/admin/accounts/" + encodeURIComponent(id) + "/test", {
          method: "POST",
          headers: adminHeaders({ "content-type": "application/json" }),
          body: "{}"
        });
        var parsed = await readJson(resp);
        var data = parsed.data;
        testResult.replaceChildren();
        if (!resp.ok) {
          showFailure(testResult, resp, parsed, "测试请求失败");
          return;
        }
        addLine(testResult, "h3", (data.ok ? "测试通过" : "测试完成（存在失败步骤）") + "（HTTP " + resp.status + "）");
        var steps = data.steps || {};
        addLine(testResult, "pre", "mail: " + (steps.mail ? (steps.mail.ok ? "ok" : "failed: " + (steps.mail.error || "unknown")) : "n/a"));
        addLine(testResult, "pre", "telegram: " + (steps.telegram ? (steps.telegram.ok ? "ok" : "failed: " + (steps.telegram.error || "unknown")) : "n/a"));
        if (steps.diagnostics) addLine(testResult, "pre", "群权限自检: " + JSON.stringify(steps.diagnostics, null, 2));
      } catch (e) {
        testResult.replaceChildren();
        addLine(testResult, "p", "网络错误，请重试。", "warn");
      } finally {
        btn.disabled = false;
      }
    });
  }

  var defaultsForm = document.getElementById("defaults-form");
  var defaultsSubmit = document.getElementById("defaults-submit");
  var defaultsResult = document.getElementById("defaults-result");
  if (defaultsForm && defaultsSubmit && defaultsResult) {
    defaultsForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      defaultsSubmit.disabled = true;
      defaultsResult.hidden = false;
      defaultsResult.replaceChildren();
      addLine(defaultsResult, "p", "正在保存全局默认…", "muted");
      try {
        var resp = await fetch("/admin/defaults", {
          method: "POST",
          headers: adminHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            default_wake_from: defaultsForm.elements.default_wake_from.value.trim(),
            default_resend_api_key: defaultsForm.elements.default_resend_api_key.value.trim()
          })
        });
        var parsed = await readJson(resp);
        var data = parsed.data;
        defaultsResult.replaceChildren();
        if (resp.ok && data.ok) {
          addLine(defaultsResult, "h3", "全局默认已保存");
          addLine(defaultsResult, "pre", "wake_from: " + (data.defaults.wake_from || "-") + "\\nresend_api_key: " + (data.defaults.resend_api_key_configured ? "已配" : "未配"));
          defaultsForm.elements.default_wake_from.value = "";
          defaultsForm.elements.default_resend_api_key.value = "";
          addLine(defaultsResult, "p", "页面将在刷新后显示最新状态。", "muted");
        } else {
          showFailure(defaultsResult, resp, parsed, "保存失败");
        }
      } catch (err) {
        defaultsResult.replaceChildren();
        addLine(defaultsResult, "p", "网络错误，请重试。", "warn");
      } finally {
        defaultsSubmit.disabled = false;
      }
    });
  }

  // v3.2：编辑区块默认收起，点某账号「编辑」才展开；保存成功或取消后收起。
  var editSection = document.getElementById("edit-section");
  var editCancel = document.getElementById("edit-cancel");
  var editForm = document.getElementById("edit-form");
  var editSubmit = document.getElementById("edit-submit");
  var editResult = document.getElementById("edit-result");
  var opResult = document.getElementById("op-result");
  var editAccountId = document.getElementById("edit-account-id");
  var editWakeFrom = document.getElementById("edit-wake-from");
  var editWakeTo = document.getElementById("edit-wake-to");
  var editMailChannel = document.getElementById("edit-mail-channel");
  var editEnabled = document.getElementById("edit-enabled");

  function renderOp(text, warn) {
    opResult.hidden = false;
    opResult.replaceChildren();
    addLine(opResult, "p", text, warn ? "warn" : "");
  }

  // v3.1：页面内二次确认，不依赖可能被嵌入环境屏蔽的 window.confirm。
  var confirmPanel = document.getElementById("confirm-panel");
  var confirmTitle = document.getElementById("confirm-title");
  var confirmDesc = document.getElementById("confirm-desc");
  var confirmExpected = document.getElementById("confirm-expected");
  var confirmInput = document.getElementById("confirm-input");
  var confirmOk = document.getElementById("confirm-ok");
  var confirmCancel = document.getElementById("confirm-cancel");
  var pendingConfirm = null;

  function askConfirm(title, desc, expected, action) {
    if (!confirmPanel || !confirmOk || !confirmCancel) return action();
    pendingConfirm = { expected: expected, action: action };
    confirmTitle.textContent = title;
    confirmDesc.textContent = desc;
    confirmExpected.textContent = expected;
    confirmInput.value = "";
    confirmPanel.hidden = false;
    confirmInput.focus();
  }
  if (confirmCancel) {
    confirmCancel.addEventListener("click", function () {
      pendingConfirm = null;
      confirmPanel.hidden = true;
    });
  }
  if (confirmOk && confirmInput) {
    confirmOk.addEventListener("click", async function () {
      var pending = pendingConfirm;
      if (!pending) return;
      if (confirmInput.value.trim() !== pending.expected) {
        renderOp("确认输入不匹配：请输入 " + pending.expected + "。", true);
        return;
      }
      pendingConfirm = null;
      confirmPanel.hidden = true;
      await pending.action();
    });
  }

  // 刷新后显示上一次操作结果（删除/停用成功后先写 flash 再刷新）。
  try {
    var flashed = sessionStorage.getItem(FLASH_KEY);
    if (flashed) {
      sessionStorage.removeItem(FLASH_KEY);
      renderOp(flashed);
    }
  } catch (e) {}

  var editButtons = document.querySelectorAll(".edit-btn");
  for (var e = 0; e < editButtons.length; e += 1) {
    editButtons[e].addEventListener("click", function (event) {
      var btn = event.currentTarget;
      editForm.reset();
      editAccountId.value = btn.getAttribute("data-account") || "";
      editWakeFrom.value = btn.getAttribute("data-wake-from") || "";
      editWakeTo.value = btn.getAttribute("data-wake-to") || "";
      editMailChannel.value = btn.getAttribute("data-mail-channel") || "";
      editEnabled.checked = btn.getAttribute("data-enabled") === "true";
      editResult.hidden = true;
      editResult.replaceChildren();
      if (editSection) editSection.hidden = false;
      editForm.scrollIntoView({ block: "center" });
    });
  }

  if (editCancel) {
    editCancel.addEventListener("click", function () {
      editForm.reset();
      editResult.hidden = true;
      editResult.replaceChildren();
      if (editSection) editSection.hidden = true;
    });
  }

  editForm.addEventListener("submit", async function (event) {
    event.preventDefault();
    var id = editAccountId.value.trim();
    if (!id) {
      editResult.hidden = false;
      editResult.replaceChildren();
      addLine(editResult, "p", "请先点击上方账号的「编辑」按钮。", "warn");
      return;
    }
    editSubmit.disabled = true;
    editResult.hidden = false;
    editResult.replaceChildren();
    addLine(editResult, "p", "正在保存 " + id + " …", "muted");
    try {
      var payload = {
        wake_from: editForm.elements.wake_from.value.trim(),
        wake_to: editForm.elements.wake_to.value.trim(),
        mail_channel: editForm.elements.mail_channel.value,
        enabled: editEnabled.checked,
        allowed_user_id: editForm.elements.allowed_user_id.value.trim(),
        allowed_chat_ids: editForm.elements.allowed_chat_ids.value.trim(),
        bot_token: editForm.elements.bot_token.value.trim(),
        resend_api_key: editForm.elements.resend_api_key.value.trim()
      };
      var resp = await fetch("/admin/accounts/" + encodeURIComponent(id), {
        method: "PATCH",
        headers: adminHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(payload)
      });
      var parsed = await readJson(resp);
      var data = parsed.data;
      editResult.replaceChildren();
      if (resp.ok && data.ok) {
        addLine(editResult, "h3", "保存成功");
        addLine(editResult, "pre", "updated_secret_fields: " + (data.updated_secret_fields || []).join(", ") + "\\nwebhook_reset: " + (data.webhook_reset ? "true" : "false"));
        editForm.elements.bot_token.value = "";
        editForm.elements.resend_api_key.value = "";
        editForm.elements.allowed_user_id.value = "";
        editForm.elements.allowed_chat_ids.value = "";
        addLine(editResult, "p", "页面将在刷新后显示最新配置。", "muted");
        // v3.2：保存成功后收起编辑区块；提示写回列表区结果，避免随区块一起隐藏。
        renderOp("账号 " + id + " 已保存修改，页面将在刷新后显示最新配置。");
        if (editSection) editSection.hidden = true;
      } else {
        showFailure(editResult, resp, parsed, "保存失败");
      }
    } catch (err) {
      editResult.replaceChildren();
      addLine(editResult, "p", "网络错误，请重试。", "warn");
    } finally {
      editSubmit.disabled = false;
    }
  });

  var rotateButtons = document.querySelectorAll(".rotate-btn");
  for (var r = 0; r < rotateButtons.length; r += 1) {
    rotateButtons[r].addEventListener("click", function (event) {
      var btn = event.currentTarget; var id = btn.getAttribute("data-account");
      askConfirm("轮换 " + id + " 的队列密钥", "旧值立即失效，新值只显示一次。请输入账号 ID 确认。", id, async function () {
        btn.disabled = true;
        try {
          var resp = await fetch("/admin/accounts/" + encodeURIComponent(id) + "/rotate-queue-secret", { method: "POST", headers: adminHeaders({ "content-type": "application/json" }), body: "{}" });
          var parsed = await readJson(resp);
          if (resp.ok && parsed.data && parsed.data.ok) {
            result.hidden = false; result.replaceChildren();
            addLine(result, "h2", "轮换成功：" + id);
            addLine(result, "p", "新 QUEUE_FETCH_SECRET 只显示这一次，请立即保存：", "warn");
            addLine(result, "pre", parsed.data.queue_fetch_secret || "");
            if (parsed.data.install_command) { addLine(result, "h3", "一键安装命令（含新 queue-secret，仅显示一次）"); addLine(result, "pre", parsed.data.install_command); }
            result.scrollIntoView();
          } else { showFailure(opResult, resp, parsed, "轮换失败"); }
        } catch (e) { renderOp("网络错误，请重试。", true); }
        btn.disabled = false;
      });
    });
  }
  var toggleButtons = document.querySelectorAll(".toggle-btn");
  for (var t = 0; t < toggleButtons.length; t += 1) {
    toggleButtons[t].addEventListener("click", function (event) {
      var btn = event.currentTarget;
      var id = btn.getAttribute("data-account");
      var newState = btn.getAttribute("data-enabled") === "true" ? "停用" : "启用";
      askConfirm(
        "确认" + newState + "账号 " + id,
        "提交后将更新该账号的启用状态；停用后 webhook 会丢弃该账号流量。请输入账号 ID 确认。",
        id,
        async function () {
          btn.disabled = true;
          try {
            var resp = await fetch("/admin/accounts/" + encodeURIComponent(id) + "/toggle", {
              method: "POST",
              headers: adminHeaders({ "content-type": "application/json" }),
              body: "{}"
            });
            var parsed = await readJson(resp);
            if (resp.ok && parsed.data && parsed.data.ok) {
              flashAndReload("账号 " + id + " 已" + (parsed.data.enabled ? "启用" : "停用") + "，列表已刷新。");
            } else {
              showFailure(opResult, resp, parsed, "启停失败");
            }
          } catch (err) {
            renderOp("网络错误，请重试。" + (err && err.message ? " " + err.message : ""), true);
          } finally {
            btn.disabled = false;
          }
        },
      );
    });
  }

  var deleteButtons = document.querySelectorAll(".delete-btn");
  for (var d = 0; d < deleteButtons.length; d += 1) {
    deleteButtons[d].addEventListener("click", function (event) {
      var btn = event.currentTarget;
      var id = btn.getAttribute("data-account");
      // v3.1：使用页面内确认，避免 window.confirm 被嵌入环境屏蔽后静默无反应。
      askConfirm(
        "确认删除账号 " + id,
        "此操作不可撤销，会移除配置、删除 Webhook 与该账号全部 Secret。请输入账号 ID 确认。",
        id,
        async function () {
          btn.disabled = true;
          try {
            var resp = await fetch("/admin/accounts/" + encodeURIComponent(id), {
              method: "DELETE",
              headers: adminHeaders({ "content-type": "application/json" }),
              body: JSON.stringify({ confirm: id })
            });
            var parsed = await readJson(resp);
            if (resp.ok && parsed.data && parsed.data.ok) {
              flashAndReload("账号 " + id + " 已删除，列表已刷新。");
            } else {
              showFailure(opResult, resp, parsed, "删除失败");
            }
          } catch (err) {
            renderOp("网络错误，请重试。" + (err && err.message ? " " + err.message : ""), true);
          } finally {
            btn.disabled = false;
          }
        },
      );
    });
  }

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    // v3.2：进行中禁用按钮并防重复提交；按钮文案给出明确进度。
    if (button.disabled) return;
    if (!resendDefaultConfigured && !form.elements.resend_api_key.value.trim()) {
      result.hidden = false;
      result.replaceChildren();
      addLine(result, "h3", "创建失败（resend_api_key 必填）", "warn");
      addLine(result, "p", "DEFAULT_RESEND_API_KEY 未配置：请填写本账号的 resend_api_key，或先到「全局默认」保存后再创建。", "warn");
      return;
    }
    button.disabled = true;
    button.textContent = "创建中…（请勿重复提交）";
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
      var response = await fetch("/admin/accounts", {
        method: "POST",
        headers: adminHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(payload)
      });
      var parsed = await readJson(response);
      renderResult(parsed.data, response.status, parsed);
      // v3.2：原代码误用了未定义的 data，抛错后被 catch 覆盖成 HTTP 0 network_error。
      if (parsed.data && parsed.data.ok) {
        form.elements.bot_token.value = "";
        form.elements.resend_api_key.value = "";
      }
    } catch (e) {
      renderResult({ ok: false, error: "network_error" }, 0);
    } finally {
      button.disabled = false;
      button.textContent = "创建账号";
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
    // v2.6：浏览器无凭证访问 /admin 时给登录页，而不是裸 JSON；
    // 带凭证但错误仍保持 JSON 响应，POST /admin/accounts 也完全不变。
    if (auth.status === 401 && !hasAdminCredentials(request)) {
      return loginResponse("/admin", auth.status);
    }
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
export function validateAccountPayload(body, defaults = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: { body: "invalid_object" } };
  }
  const errors = {};

  const accountId =
    typeof body.account_id === "string" ? body.account_id.trim() : "";
  if (!accountId) errors.account_id = "required";
  else if (!ACCOUNT_ID_RE.test(accountId)) errors.account_id = "invalid_format";

  const rawWakeFrom =
    typeof body.wake_from === "string" ? body.wake_from.trim() : "";
  // v2.9：wake_from 留空时回退到全局默认 DEFAULT_WAKE_FROM。
  const wakeFrom =
    rawWakeFrom ||
    (typeof defaults.wake_from === "string" ? defaults.wake_from.trim() : "");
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

  const rawResendKey =
    typeof body.resend_api_key === "string"
      ? body.resend_api_key.trim()
      : "";
  // v2.9：resend_api_key 留空时回退到全局默认 Secret DEFAULT_RESEND_API_KEY。
  const resendKey =
    rawResendKey ||
    (typeof defaults.resend_api_key === "string"
      ? defaults.resend_api_key.trim()
      : "");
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
      wake_from_defaulted: !rawWakeFrom && Boolean(wakeFrom),
      resend_api_key_defaulted: !rawResendKey && Boolean(resendKey),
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
  if (Array.isArray(error.messages) && error.messages.length > 0) {
    detail.cf_error_messages = error.messages;
  }
  return detail;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SECRET_WRITE_MAX_ATTEMPTS = 3; // 首次 + 2 次重试
const SECRET_WRITE_BACKOFF_MS = 200;

/** 重试退避基数；测试可用 CF_SECRET_RETRY_BACKOFF_MS=0 关闭等待。 */
function secretRetryBackoffMs(env) {
  const raw = Number(env?.CF_SECRET_RETRY_BACKOFF_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : SECRET_WRITE_BACKOFF_MS;
}

/**
 * v3.3：串行写入单个 Secret，失败自动重试 2 次（指数退避）。
 * 并行 PUT 同一 Worker 的多个 Secret 会触发 Cloudflare 并发冲突，故改回串行。
 */
async function writeSecretWithRetry(fetchImpl, env, entry) {
  const backoff = secretRetryBackoffMs(env);
  let lastError = null;
  for (let attempt = 1; attempt <= SECRET_WRITE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await cfRequest(fetchImpl, env, "PUT", "/secrets", {
        jsonBody: { name: entry.name, text: entry.value, type: "secret_text" },
      });
      return { ok: true, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < SECRET_WRITE_MAX_ATTEMPTS) {
        await sleep(backoff * 2 ** (attempt - 1));
      }
    }
  }
  return { ok: false, attempts: SECRET_WRITE_MAX_ATTEMPTS, error: lastError };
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
    // v3.3：保留 CF 返回的错误描述便于排查（仅 API 错误文本，不含请求体里的 Secret 值）。
    error.messages = Array.isArray(payload?.errors)
      ? payload.errors
          .map((item) =>
            item && typeof item.message === "string" ? item.message.slice(0, 200) : null,
          )
          .filter(Boolean)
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
    JSON.stringify({ bindings, keep_bindings: ["secret_text", "secret_key"] }),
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
 *   2. 更新 ACCOUNTS_JSON 变量（keep_bindings: ["secret_text", "secret_key"]）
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

  // 1. 写入 Secrets。v3.3：改回串行（并行 PUT 同一 Worker 会触发 Cloudflare 并发冲突），
  // 每步失败自动重试 2 次带退避；失败时清理已写入的 Secret 并在响应带上 CF 错误码/信息。
  const written = [];
  for (const entry of entries) {
    const outcome = await writeSecretWithRetry(fetchImpl, env, entry);
    if (!outcome.ok) {
      const deleted = await deleteSecrets(fetchImpl, env, written);
      return {
        status: 502,
        body: {
          ok: false,
          error: "provision_failed",
          failed_step: "secrets",
          failed_secret: entry.name,
          detail: describeError(outcome.error),
          retries: outcome.attempts - 1,
          completed: {
            secrets_written: written,
            config_updated: false,
            webhook_set: false,
          },
          rollback: { secrets_deleted: deleted },
          hint: "写入 Secret 阶段失败（已自动重试 2 次）：ACCOUNTS_JSON 未修改、Webhook 未设置，账号未上线；已尝试删除本次已写入的 Secret，修复权限/网络后可直接重试。",
        },
      };
    }
    written.push(entry.name);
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
  const baseUrl = publicBaseUrl(env);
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
      install_command: installCommandFor(input.account_id, baseUrl, queueFetchSecret),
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

  const parsedBody = await readAdminJson(request);
  if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const validation = validateAccountPayload(body, loadGlobalDefaults(env));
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
  // v2.9：创建成功后发一封验证邮件；失败不回滚账号，只把结果写进响应。
  if (result.status === 200 && result.body?.ok) {
    const input = validation.value;
    const batch = {
      batch_id: randomToken("verify_", 12),
      subject: "[验证] muse-tg-wake 账号已创建",
      text:
        "===== MUSE TG WAKE VERIFY =====\n" +
        `ACCOUNT_ID: ${input.account_id}\n` +
        "账号已创建，邮件链路验证成功；此邮件可忽略。\n" +
        "===== END VERIFY =====",
      created_at: new Date(typeof now === "function" ? now() : now).toISOString(),
      part: 1,
      total: 1,
      message_ids: [],
    };
    const mailAccount = {
      mail_channel: input.mail_channel,
      wake_from: input.wake_from,
      wake_to: input.wake_to,
      resend_api_key: input.resend_api_key,
    };
    try {
      await sendWakeMail(env, batch, mailAccount, { fetchImpl, timeoutMs: 10000 });
      result.body.verification_mail = { ok: true };
    } catch (error) {
      result.body.verification_mail = {
        ok: false,
        error: sanitizeMailError(error),
      };
      result.body.verification_mail_hint =
        "账号已创建，验证邮件发送失败不影响开通；请检查 wake_to / mail_channel / API Key。";
    }
  }
  return json(result.body, result.status);
}

/** v2.7：管理端内部 DO 请求（账号 header 必带，目标 DO 由 account_id 派生）。 */
async function postAdminDo(env, accountId, path, payload) {
  const namespace = env?.WAKE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return null;
  }
  const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
  return stub.fetch(
    new Request(`https://wake-do.internal${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: accountId,
      },
      body: JSON.stringify(payload),
    }),
  );
}

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * POST /admin/identify：用 bot_token 调 Telegram getMe 验证 Bot，
 * 再生成不可预测的一次性识别码与 t.me/<bot>?start=<code> 深链。
 * 响应只含公开 Bot 信息与识别码，绝不回显 bot_token。
 */
export async function handleAdminIdentify(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const parsedBody = await readAdminJson(request);
  if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  const providedId =
    typeof body?.account_id === "string" ? body.account_id.trim() : "";
  const botToken =
    typeof body?.bot_token === "string" ? body.bot_token.trim() : "";
  if (!botToken || botToken.length > 512 || /\s/.test(botToken)) {
    return json(
      { ok: false, error: "validation_failed", fields: { bot_token: "invalid_token" } },
      400,
    );
  }

  const me = await getMe(botToken, { fetchImpl });
  if (!me.ok) {
    return json({ ok: false, error: "bot_verification_failed", detail: me }, 502);
  }

  // v2.9：未填/非法的 account_id 由 bot username 生成建议，重名自动加后缀。
  const idProvided = ACCOUNT_ID_RE.test(providedId);
  const existingIds = loadAccounts(env).accounts.map((entry) => entry.account_id);
  const accountId = idProvided
    ? providedId
    : suggestAccountIdFromUsername(me.bot.username, existingIds);

  // v3.1：code = <account_id>-id_<36 位不可预测十六进制>。
  // 只用 [A-Za-z0-9_-]，避免点号被 Telegram /start 深链参数丢弃；随机段仍不可猜测。
  const code = makeIdentifyCode(accountId, randomToken("id_", 18));
  if (!env?.WAKE_DO || typeof env.WAKE_DO.idFromName !== "function" || typeof env.WAKE_DO.get !== "function") {
    return json({ ok: false, error: "server_misconfigured" }, 500);
  }

  // v3.0：临时接管该 Bot 的 Webhook，让 /start 能到达 Worker。
  // 先保存原 Webhook，识别完成或过期后由 Worker 恢复，避免破坏已有账号。
  const info = await getTelegramWebhookInfo(botToken, { fetchImpl });
  if (!info.ok) {
    return json(
      {
        ok: false,
        error: "identify_webhook_info_failed",
        failed_step: "getWebhookInfo",
        detail: { code: info.error },
        hint: "无法读取该 Bot 的原 Webhook，已停止识别以避免覆盖现有配置；请检查 Bot Token 与网络后重试。",
      },
      502,
    );
  }
  const webhookSecret = randomToken("idw_", 18);
  const workerBaseUrl = publicBaseUrl(env);
  const identifyWebhookUrl = `${workerBaseUrl}/identify-webhook/${encodeURIComponent(code)}`;
  const setResult = await setTelegramWebhook(botToken, {
    url: identifyWebhookUrl,
    secretToken: webhookSecret,
    fetchImpl,
  });
  if (!setResult.ok) {
    return json(
      {
        ok: false,
        error: "identify_webhook_setup_failed",
        failed_step: "setWebhook",
        detail: { code: setResult.error },
        hint: "临时 Webhook 设置失败，未创建识别码；原 Webhook 未被修改（如 Telegram 已部分应用，请检查 getWebhookInfo）。",
      },
      502,
    );
  }

  const response = await postAdminDo(env, accountId, "/identify/create", {
    code,
    account_id: accountId,
    bot: me.bot,
    webhook_secret: webhookSecret,
    bot_token: botToken,
    original_webhook: { url: info.url, allowed_updates: info.allowed_updates },
  });
  if (!response || !response.ok) {
    // H2: restore snapshot; never blindly delete a pre-existing production webhook.
    let restored = false;
    if (nonEmptyString(info.url)) {
      const { own, secretToken } = originalWebhookSecret(env, info.url);
      if (!own || secretToken) {
        const r = await setTelegramWebhook(botToken, { url: info.url, secretToken, allowedUpdates: Array.isArray(info.allowed_updates) ? info.allowed_updates : undefined, fetchImpl });
        restored = r.ok;
      }
    } else {
      const r = await deleteTelegramWebhook(botToken, { fetchImpl });
      restored = r.ok;
    }
    return json({ ok: false, error: "identify_store_failed", webhook_restored: restored, hint: restored ? undefined : "原 Webhook 恢复失败，请人工检查 getWebhookInfo 并恢复。" }, 502);
  }
  const stored = await response.json().catch(() => ({}));

  return json(
    {
      ok: true,
      account_id: accountId,
      suggested_account_id: accountId,
      account_id_suggested: !idProvided,
      bot: me.bot,
      code,
      deep_link: `https://t.me/${me.bot.username}?start=${encodeURIComponent(code)}`,
      poll_url: `/admin/identify/${code}`,
      expires_at: stored.expires_at ?? null,
      temporary_webhook: true,
      identify_webhook_url: identifyWebhookUrl,
      original_webhook_url: info.url || null,
      warning: info.url
        ? `该 Bot 当前已配置 Webhook（${info.url.slice(0, 200)}），识别期间会被临时接管；捕获完成或 10 分钟过期后 Worker 会自动恢复。如恢复失败，请到原账号点「测试」或重新保存一次以恢复。`
        : null,
    },
    200,
  );
}

/**
 * GET /admin/identify/:code：管理页轮询。pending=202，成功=200 并消费码，
 * 过期=410，未知/已消费=404。鉴权与 /admin 一致，失败返回 JSON。
 */
export async function handleAdminIdentifyRead(
  request,
  env,
  rawCode,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const code = decodePathSegment(rawCode);
  if (!code || !IDENTIFY_CODE_RE.test(code)) {
    return json({ ok: false, error: "bad_request" }, 400);
  }
  // v3.1：不再按点号切分，改用尾部 `-id_<hex>` 标记解析（helper 已校验格式）。
  const accountId = accountIdFromIdentifyCode(code);
  if (!accountId) {
    return json({ ok: false, error: "not_found" }, 404);
  }

  const response = await postAdminDo(env, accountId, "/identify/read", { code });
  if (!response) return json({ ok: false, error: "server_misconfigured" }, 500);
  if (response.status === 410) {
    // v3.0：过期兜底恢复原 Webhook；失败不影响轮询响应。
    await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
    return json({ ok: false, error: "expired" }, 410);
  }
  if (response.status === 404) {
    return json({ ok: false, error: "not_found" }, 404);
  }
  if (response.status === 202) {
    return json({ ok: false, error: "pending" }, 202);
  }
  if (!response.ok) {
    return json({ ok: false, error: "internal_error" }, 502);
  }
  const data = await response.json();
  // v3.0：成功回填后兜底确认恢复（正常路径已在回调中完成，这里通常是 already_restored）。
  await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
  return json(data, 200);
}

/**
 * POST /admin/accounts/:id/test：发测试唤醒邮件 + Telegram 测试消息。
 * 每步独立执行、独立报错；响应不含任何密钥或 chat_id/user_id 以外的配置值。
 */
export async function handleAdminAccountTest(
  request,
  env,
  rawAccountId,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const accountId = decodePathSegment(rawAccountId);
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) {
    return json({ ok: false, error: "not_found" }, 404);
  }
  const account = resolveAccount(env, accountId);
  if (!account || !account.enabled) {
    return json({ ok: false, error: "not_found" }, 404);
  }

  const mail = { ok: false, error: null };
  const batch = {
    batch_id: randomToken("test_", 12),
    subject: `[测试][TG唤醒][${accountId}] 唤醒链路测试`,
    text:
      "===== MUSE TG WAKE TEST =====\n" +
      `ACCOUNT_ID: ${accountId}\n` +
      "这是一封链路测试邮件，请忽略。\n" +
      "===== END WAKE =====",
    created_at: new Date(typeof now === "function" ? now() : now).toISOString(),
    part: 1,
    total: 1,
    message_ids: [],
  };
  try {
    await sendWakeMail(env, batch, account, { fetchImpl, timeoutMs: 10000 });
    mail.ok = true;
  } catch (error) {
    mail.error = sanitizeMailError(error);
  }

  const telegram = { ok: false, error: null, message_id: null };
  const chatIds = Array.from(account.allowed_chat_ids || []);
  if (!account.bot_token || chatIds.length === 0) {
    telegram.error = "telegram_config_missing";
  } else {
    const sent = await sendTextMessage(
      account.bot_token,
      chatIds[0],
      `【测试】muse-tg-wake 账号 ${accountId} 唤醒链路测试，请忽略。`,
      { fetchImpl },
    );
    telegram.ok = Boolean(sent.ok);
    telegram.error = sent.error ?? null;
    telegram.message_id = sent.message_id ?? null;
  }

  // v3.10 group permission self-check (read-only getMe/getWebhookInfo/getChatMember).
  // Top-level ok semantics unchanged: diagnostics reported separately.
  const groupChatId = chatIds.map(Number).find((id) => Number.isFinite(id) && id < 0) ?? null;
  const diagnostics = await runGroupPermissionChecks({
    botToken: account.bot_token || null,
    expectedUsername: account.bot_username || null,
    expectedWebhookUrl: webhookUrlFor(env, accountId),
    groupChatId,
    fetchImpl,
    now: typeof now === "function" ? now() : now,
  }).catch(() => ({ overall: "fail", checked_at: null, checks: [] }));

  return json(
    {
      ok: mail.ok && telegram.ok,
      account_id: accountId,
      steps: { mail, telegram, diagnostics },
    },
    200,
  );
}

/* ============================ v2.8：账号编辑 / 启停 / 删除 ============================ */

const ACCOUNT_SECRET_NAMES = Object.freeze([
  "TG_WEBHOOK_SECRET",
  "ALLOWED_USER_ID",
  "ALLOWED_CHAT_IDS",
  "QUEUE_FETCH_SECRET",
  "TG_BOT_TOKEN",
  "RESEND_API_KEY",
]);

function accountSecretNames(suffix) {
  return ACCOUNT_SECRET_NAMES.map((name) => `${name}__${suffix}`);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function stringField(body, key) {
  if (!hasOwn(body, key) || body[key] === undefined || body[key] === null) {
    return "";
  }
  return String(body[key]).trim();
}

function webhookUrlFor(env, accountId) {
  const baseUrl = publicBaseUrl(env);
  return `${baseUrl}/webhook/${accountId}`;
}

/** 读取 Cloudflare 侧权威 ACCOUNTS_JSON（与开通流程共用同一份配置源）。 */
async function readAccountsSettings(env, fetchImpl) {
  let currentSettings;
  try {
    currentSettings = await cfRequest(fetchImpl, env, "GET", "/settings");
  } catch (error) {
    return {
      ok: false,
      status: 502,
      error: "account_operation_failed",
      failed_step: "config_read",
      detail: describeError(error),
    };
  }
  const previousBindings = Array.isArray(currentSettings?.bindings)
    ? currentSettings.bindings
    : [];
  const configBinding = previousBindings.find(
    (binding) =>
      binding &&
      binding.type === "plain_text" &&
      binding.name === "ACCOUNTS_JSON",
  );
  const originalText =
    configBinding && typeof configBinding.text === "string"
      ? configBinding.text
      : typeof env.ACCOUNTS_JSON === "string"
        ? env.ACCOUNTS_JSON
        : "";
  const parsed = parseAccountsText(originalText);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 500,
      error: "accounts_config_invalid",
      failed_step: "config_read",
    };
  }
  return {
    ok: true,
    previousBindings,
    originalText,
    list: parsed.list,
  };
}

/** 回滚：把本次覆盖过的 Secret 恢复为操作前 env 中的值。best-effort，不覆盖主错误。 */
async function restoreSecrets(fetchImpl, env, restores) {
  const restored = [];
  for (const item of restores) {
    try {
      if (!item.oldValue) {
        await cfRequest(fetchImpl, env, "DELETE", `/secrets/${encodeURIComponent(item.name)}`);
      } else {
        await cfRequest(fetchImpl, env, "PUT", "/secrets", {
          jsonBody: { name: item.name, text: item.oldValue, type: "secret_text" },
        });
      }
      restored.push(item.name);
    } catch {
      // best-effort; DELETE of a missing secret is idempotent for rollback purposes
      if (!item.oldValue) restored.push(item.name);
    }
  }
  return restored;
}

function accountNotFound() {
  return json({ ok: false, error: "not_found" }, 404);
}

function backendNotConfiguredResponse(env) {
  const missing = backendMissing(env);
  if (missing.length === 0) return null;
  return json(
    { ok: false, error: "admin_backend_not_configured", missing },
    503,
  );
}

/**
 * PATCH /admin/accounts/:id：编辑非敏感字段与按需更新 Secret。
 * Secret 类字段（allowed_user_id / allowed_chat_ids / bot_token / resend_api_key）
 * 留空表示保留原值；填了才校验并 PUT。改 bot_token 时重新 setWebhook。
 * 任一步失败：带 failed_step 与回滚结果，不回显任何 Secret 值。
 */
export async function handleAdminAccountPatch(
  request,
  env,
  rawAccountId,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const accountId = decodePathSegment(rawAccountId);
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) return accountNotFound();

  const parsedBody = await readAdminJson(request);
  if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const notConfigured = backendNotConfiguredResponse(env);
  if (notConfigured) return notConfigured;

  const settings = await readAccountsSettings(env, fetchImpl);
  if (!settings.ok) {
    const extra = settings.detail ? { detail: settings.detail } : {};
    return json(
      {
        ok: false,
        error: settings.error,
        failed_step: settings.failed_step,
        ...extra,
      },
      settings.status,
    );
  }
  const index = settings.list.findIndex(
    (entry) => entry && entry.account_id === accountId,
  );
  if (index < 0) return accountNotFound();

  const current = settings.list[index];
  const suffix = secretSuffixFor(accountId);
  const nextEntry = { ...current };
  const fields = {};

  // 非 Secret 字段：显式提供且非空才校验；未提供的字段保留原值。
  const wakeFrom = stringField(body, "wake_from");
  if (wakeFrom) {
    if (wakeFrom.length > 254 || !EMAIL_RE.test(wakeFrom)) {
      fields.wake_from = "invalid_email";
    } else {
      nextEntry.wake_from = wakeFrom;
    }
  }
  const wakeTo = stringField(body, "wake_to");
  if (wakeTo) {
    if (wakeTo.length > 254 || !EMAIL_RE.test(wakeTo)) {
      fields.wake_to = "invalid_email";
    } else {
      nextEntry.wake_to = wakeTo;
    }
  }
  if (hasOwn(body, "mail_channel")) {
    const raw = stringField(body, "mail_channel");
    if (raw) {
      const channel = normalizeMailChannel(raw);
      if (channel === null) fields.mail_channel = "invalid_channel";
      else nextEntry.mail_channel = channel;
    }
  }
  if (hasOwn(body, "enabled")) {
    const enabled = normalizeEnabled(body.enabled);
    if (enabled === null) fields.enabled = "invalid_boolean";
    else nextEntry.enabled = enabled;
  }

  // Secret 字段：留空不改；填了才校验并写入。
  const secretUpdates = [];
  const enqueueSecret = (name, value, validator) => {
    if (!value) return;
    const error = validator(value);
    if (error) {
      fields[name] = error;
      return;
    }
    const secretName = `${name}__${suffix}`;
    secretUpdates.push({
      name: secretName,
      value,
      oldValue: readAccountSecret(env, { secret_suffix: suffix }, name),
    });
  };
  enqueueSecret("ALLOWED_USER_ID", stringField(body, "allowed_user_id"), (v) =>
    /^\d{1,20}$/.test(v) ? null : "invalid_user_id",
  );
  enqueueSecret("ALLOWED_CHAT_IDS", stringField(body, "allowed_chat_ids"), (v) =>
    normalizeChatIds(v) ? null : "invalid_chat_ids",
  );
  enqueueSecret("RESEND_API_KEY", stringField(body, "resend_api_key"), (v) =>
    v.length > 512 || /\s/.test(v) ? "invalid_key" : null,
  );
  const botToken = stringField(body, "bot_token");
  enqueueSecret("TG_BOT_TOKEN", botToken, (v) =>
    v.length > 512 || /\s/.test(v) ? "invalid_token" : null,
  );

  if (nextEntry.mail_channel === "resend") {
    const hasKey =
      secretUpdates.some((item) => item.name === `RESEND_API_KEY__${suffix}`) ||
      nonEmptyString(readAccountSecret(env, { secret_suffix: suffix }, "RESEND_API_KEY"));
    if (!hasKey) fields.resend_api_key = "required";
  }

  if (botToken && !fields.TG_BOT_TOKEN) {
    const ws = readAccountSecret(env, { secret_suffix: suffix }, "TG_WEBHOOK_SECRET");
    if (!isValidWebhookSecret(ws)) fields.webhook_secret = "webhook_secret_missing_or_invalid";
  }
  if (Object.keys(fields).length > 0) {
    return json({ ok: false, error: "validation_failed", fields }, 400);
  }

  const written = [];
  for (const entry of secretUpdates) {
    try {
      await cfRequest(fetchImpl, env, "PUT", "/secrets", {
        jsonBody: { name: entry.name, text: entry.value, type: "secret_text" },
      });
      written.push(entry);
    } catch (error) {
      const restored = await restoreSecrets(fetchImpl, env, written);
      return json(
        {
          ok: false,
          error: "account_update_failed",
          failed_step: "secrets",
          failed_secret: entry.name,
          detail: describeError(error),
          rollback: { secrets_restored: restored },
          hint: "更新 Secret 失败：ACCOUNTS_JSON 与 Webhook 均未改动；已尝试恢复本次覆盖的 Secret。请检查权限后重试。",
        },
        502,
      );
    }
  }

  const nextList = [...settings.list];
  nextList[index] = nextEntry;
  try {
    await patchAccountsConfig(
      fetchImpl,
      env,
      settings.previousBindings,
      JSON.stringify(nextList),
    );
  } catch (error) {
    const restored = await restoreSecrets(fetchImpl, env, written);
    return json(
      {
        ok: false,
        error: "account_update_failed",
        failed_step: "config",
        detail: describeError(error),
        rollback: { secrets_restored: restored },
        hint: "更新 ACCOUNTS_JSON 失败：Webhook 未改动；已尝试恢复 Secret，其他账号不受影响。",
      },
      502,
    );
  }

  let webhookReset = false;
  const tokenChanged = secretUpdates.some(
    (item) => item.name === `TG_BOT_TOKEN__${suffix}`,
  );
  if (tokenChanged) {
    const newToken = secretUpdates.find(
      (item) => item.name === `TG_BOT_TOKEN__${suffix}`,
    ).value;
    const webhookSecret = readAccountSecret(
      env,
      { secret_suffix: suffix },
      "TG_WEBHOOK_SECRET",
    );
    const result = await setTelegramWebhook(newToken, {
      url: webhookUrlFor(env, accountId),
      secretToken: webhookSecret.trim(),
      fetchImpl,
    });
    if (!result.ok) {
      let configRestored = false;
      try {
        await patchAccountsConfig(
          fetchImpl,
          env,
          settings.previousBindings,
          settings.originalText || "[]",
        );
        configRestored = true;
      } catch {
        configRestored = false;
      }
      const restored = await restoreSecrets(fetchImpl, env, written);
      return json(
        {
          ok: false,
          error: "account_update_failed",
          failed_step: "setWebhook",
          detail: { code: result.error },
          rollback: { config_restored: configRestored, secrets_restored: restored },
          hint: configRestored
            ? "重新设置 Webhook 失败：已回滚 ACCOUNTS_JSON 与本次 Secret，账号保持原配置；请检查新 Bot Token 后重试。"
            : "重新设置 Webhook 失败且配置回滚失败：请在 Cloudflare 控制台确认 ACCOUNTS_JSON 已恢复原值后重试。",
        },
        502,
      );
    }
    webhookReset = true;
  }

  return json(
    {
      ok: true,
      account_id: accountId,
      account: {
        account_id: accountId,
        wake_from: nextEntry.wake_from,
        wake_to: nextEntry.wake_to,
        mail_channel: nextEntry.mail_channel,
        enabled: nextEntry.enabled,
      },
      updated_secret_fields: written.map((item) =>
        item.name.slice(0, -(suffix.length + 2)),
      ),
      webhook_reset: webhookReset,
    },
    200,
  );
}

/**
 * POST /admin/accounts/:id/toggle：翻转 enabled 并更新 ACCOUNTS_JSON。
 * 停用后 webhook 走既有逻辑丢弃流量；不触碰 Secret、不调用 Telegram。
 */
export async function handleAdminAccountToggle(
  request,
  env,
  rawAccountId,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const accountId = decodePathSegment(rawAccountId);
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) return accountNotFound();

  const notConfigured = backendNotConfiguredResponse(env);
  if (notConfigured) return notConfigured;

  const settings = await readAccountsSettings(env, fetchImpl);
  if (!settings.ok) {
    const extra = settings.detail ? { detail: settings.detail } : {};
    return json(
      {
        ok: false,
        error: settings.error,
        failed_step: settings.failed_step,
        ...extra,
      },
      settings.status,
    );
  }
  const index = settings.list.findIndex(
    (entry) => entry && entry.account_id === accountId,
  );
  if (index < 0) return accountNotFound();

  const nextEnabled = normalizeEnabled(settings.list[index].enabled) !== true;
  if (nextEnabled) {
    const ws = readAccountSecret(env, { secret_suffix: secretSuffixFor(accountId) }, "TG_WEBHOOK_SECRET");
    if (!isValidWebhookSecret(ws)) return json({ ok: false, error: "webhook_secret_missing_or_invalid", hint: "启用前须先配置有效的 TG_WEBHOOK_SECRET。" }, 409);
  }
  const nextList = [...settings.list];
  nextList[index] = { ...settings.list[index], enabled: nextEnabled };
  try {
    await patchAccountsConfig(
      fetchImpl,
      env,
      settings.previousBindings,
      JSON.stringify(nextList),
    );
  } catch (error) {
    return json(
      {
        ok: false,
        error: "account_toggle_failed",
        failed_step: "config",
        detail: describeError(error),
        hint: "更新启用状态失败：ACCOUNTS_JSON 未改动，账号状态与 Secret 均保持不变。",
      },
      502,
    );
  }
  return json({ ok: true, account_id: accountId, enabled: nextEnabled }, 200);
}


/** POST /admin/accounts/:id/rotate-queue-secret：轮换队列密钥，旧值立即失效，新值只返回一次。 */
export async function handleAdminRotateQueueSecret(request, env, rawAccountId, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  const accountId = decodePathSegment(rawAccountId);
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) return accountNotFound();
  const notConfigured = backendNotConfiguredResponse(env);
  if (notConfigured) return notConfigured;
  const settings = await readAccountsSettings(env, fetchImpl);
  if (!settings.ok) return json({ ok: false, error: settings.error, failed_step: settings.failed_step, ...(settings.detail ? { detail: settings.detail } : {}) }, settings.status);
  if (!settings.list.some((e) => e && e.account_id === accountId)) return accountNotFound();
  const queueFetchSecret = randomToken("qfs_", 24);
  const outcome = await writeSecretWithRetry(fetchImpl, env, { name: `QUEUE_FETCH_SECRET__${secretSuffixFor(accountId)}`, value: queueFetchSecret });
  if (!outcome.ok) return json({ ok: false, error: "rotate_failed", failed_step: "secrets", detail: describeError(outcome.error), hint: "轮换失败：旧队列密钥保持不变。" }, 502);
  const baseUrl = publicBaseUrl(env);
  return json({ ok: true, account_id: accountId, queue_fetch_secret: queueFetchSecret, install_command: installCommandFor(accountId, baseUrl, queueFetchSecret), queue_fetch_secret_notice: "QUEUE_FETCH_SECRET 仅本次响应显示一次，请立即保存；旧值已失效。" }, 200);
}

/**
 * DELETE /admin/accounts/:id：二次确认后删除账号。
 * body.confirm 必须等于 account_id；先移除配置，再 deleteWebhook，最后删全部后缀 Secret。
 * deleteWebhook 失败时回滚 ACCOUNTS_JSON 并保留 Secret，避免留下半成品状态。
 */
export async function handleAdminAccountDelete(
  request,
  env,
  rawAccountId,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const accountId = decodePathSegment(rawAccountId);
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) return accountNotFound();

  const parsedBody = await readAdminJson(request);
  if (!parsedBody.ok) return json({ ok: false, error: parsedBody.status === 413 ? "payload_too_large" : "confirmation_required" }, parsedBody.status);
  const body = parsedBody.body;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.confirm !== "string" ||
    body.confirm.trim() !== accountId
  ) {
    return json(
      {
        ok: false,
        error: "confirmation_mismatch",
        hint: "删除需在请求体中提供 confirm=<account_id> 以二次确认。",
      },
      400,
    );
  }

  const notConfigured = backendNotConfiguredResponse(env);
  if (notConfigured) return notConfigured;

  const settings = await readAccountsSettings(env, fetchImpl);
  if (!settings.ok) {
    const extra = settings.detail ? { detail: settings.detail } : {};
    return json(
      {
        ok: false,
        error: settings.error,
        failed_step: settings.failed_step,
        ...extra,
      },
      settings.status,
    );
  }
  const index = settings.list.findIndex(
    (entry) => entry && entry.account_id === accountId,
  );
  if (index < 0) return accountNotFound();

  const suffix = secretSuffixFor(accountId);
  const nextList = settings.list.filter(
    (entry) => !(entry && entry.account_id === accountId),
  );
  try {
    await patchAccountsConfig(
      fetchImpl,
      env,
      settings.previousBindings,
      JSON.stringify(nextList),
    );
  } catch (error) {
    return json(
      {
        ok: false,
        error: "account_delete_failed",
        failed_step: "config",
        detail: describeError(error),
        hint: "删除账号失败：ACCOUNTS_JSON 未改动，Webhook 与 Secret 均未触碰。",
      },
      502,
    );
  }

  const steps = { config: { ok: true }, telegram: { ok: false }, secrets: { ok: false } };
  const botToken = readAccountSecret(env, { secret_suffix: suffix }, "TG_BOT_TOKEN");
  if (!botToken) {
    steps.telegram = { ok: false, error: "telegram_config_missing" };
  } else {
    const result = await deleteTelegramWebhook(botToken, { fetchImpl });
    steps.telegram = result.ok
      ? { ok: true }
      : { ok: false, error: result.error };
    if (!result.ok) {
      let configRestored = false;
      try {
        await patchAccountsConfig(
          fetchImpl,
          env,
          settings.previousBindings,
          settings.originalText || "[]",
        );
        configRestored = true;
      } catch {
        configRestored = false;
      }
      steps.config = { ok: false, restored: configRestored };
      return json(
        {
          ok: false,
          error: "account_delete_failed",
          account_id: accountId,
          failed_step: "deleteWebhook",
          steps,
          hint: configRestored
            ? "删除 Webhook 失败：已恢复 ACCOUNTS_JSON 并保留该账号全部 Secret，账号保持原状；请检查 Bot Token 后重试。"
            : "删除 Webhook 失败且配置回滚失败：请在 Cloudflare 控制台把该账号加回 ACCOUNTS_JSON 后重试。",
        },
        502,
      );
    }
  }

  const deleted = [];
  const failed = [];
  for (const name of accountSecretNames(suffix)) {
    try {
      await cfRequest(fetchImpl, env, "DELETE", `/secrets/${encodeURIComponent(name)}`);
      deleted.push(name);
    } catch {
      failed.push(name);
    }
  }
  steps.secrets = { ok: failed.length === 0, deleted, failed };

  return json(
    {
      ok: steps.config.ok && steps.telegram.ok && steps.secrets.ok,
      account_id: accountId,
      steps,
      hint:
        steps.telegram.ok && steps.secrets.ok
          ? "账号已从 ACCOUNTS_JSON 移除、Webhook 已删除、后缀 Secret 已清理；/health 中的账号数会相应更新。"
          : "账号已从 ACCOUNTS_JSON 移除，但部分清理步骤未完成（见 steps）；不影响其他账号，可按提示手动清理。",
    },
    steps.config.ok && steps.telegram.ok && steps.secrets.ok ? 200 : 502,
  );
}

/* ============================ v2.9：全局默认 / ID 建议 / 安装命令 ============================ */

/** 读取全局默认：DEFAULT_WAKE_FROM 是非敏感 var，DEFAULT_RESEND_API_KEY 是 Secret。 */
export function loadGlobalDefaults(env = {}) {
  const wakeFrom =
    typeof env.DEFAULT_WAKE_FROM === "string" ? env.DEFAULT_WAKE_FROM.trim() : "";
  const resendKey =
    typeof env.DEFAULT_RESEND_API_KEY === "string"
      ? env.DEFAULT_RESEND_API_KEY.trim()
      : "";
  return {
    wake_from: wakeFrom,
    resend_api_key: resendKey,
    wake_from_configured: Boolean(wakeFrom),
    resend_api_key_configured: Boolean(resendKey),
  };
}

/**
 * 按 Telegram bot username 生成建议 account_id：
 * 小写、非法字符转 `-`、去首尾分隔符、24 字符内、重名加 `-2`/`-3` 后缀。
 * 只输出符合 ACCOUNT_ID_RE 的值；无法确定时回退为 `bot`。
 */
export function suggestAccountIdFromUsername(username, existingIds = []) {
  const taken = new Set(
    (Array.isArray(existingIds) ? existingIds : [])
      .filter((id) => typeof id === "string")
      .map((id) => id.toLowerCase()),
  );
  const raw = String(username ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 24)
    .replace(/^[-_]+|[-_]+$/g, "");
  const base = /^[a-z0-9]/.test(raw) ? raw || "bot" : `bot${raw}`;
  const trimmedBase = base.slice(0, 24).replace(/[-_]+$/g, "") || "bot";
  if (!taken.has(trimmedBase)) return trimmedBase;
  for (let n = 2; n <= 999; n += 1) {
    const suffix = `-${n}`;
    const candidate =
      trimmedBase.slice(0, 24 - suffix.length).replace(/[-_]+$/g, "") + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  // 极端情况：随机短后缀，仍满足格式约束。
  return `${trimmedBase.slice(0, 16)}${randomToken("_", 3).toLowerCase()}`;
}

/** 创建成功页的一行安装命令；queue_secret 仅本次响应出现。 */
export function installCommandFor(accountId, baseUrl, queueSecret) {
  return `printf '%s' ${shellQuote(queueSecret)} | bash muse-side/install.sh --account ${shellQuote(accountId)} --queue-secret-stdin --worker-url ${shellQuote(String(baseUrl).replace(/\/+$/g, ""))}`;
}

/**
 * POST /admin/defaults：保存全局默认（鉴权同 admin）。
 * wake_from 写为 plain_text var DEFAULT_WAKE_FROM；resend_api_key 写为 Secret
 * DEFAULT_RESEND_API_KEY。留空表示保留原值；响应只显示是否已配，绝不回显 Secret。
 */
export async function handleAdminSaveDefaults(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

  const parsedBody = await readAdminJson(request);
  if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const notConfigured = backendNotConfiguredResponse(env);
  if (notConfigured) return notConfigured;

  const rawWakeFrom =
    typeof body.default_wake_from === "string"
      ? body.default_wake_from.trim()
      : typeof body.wake_from === "string"
        ? body.wake_from.trim()
        : "";
  const rawResendKey =
    typeof body.default_resend_api_key === "string"
      ? body.default_resend_api_key.trim()
      : typeof body.resend_api_key === "string"
        ? body.resend_api_key.trim()
        : "";
  const fields = {};
  if (rawWakeFrom && (rawWakeFrom.length > 254 || !EMAIL_RE.test(rawWakeFrom))) {
    fields.default_wake_from = "invalid_email";
  }
  if (rawResendKey && (rawResendKey.length > 512 || /\s/.test(rawResendKey))) {
    fields.default_resend_api_key = "invalid_key";
  }
  if (Object.keys(fields).length > 0) {
    return json({ ok: false, error: "validation_failed", fields }, 400);
  }

  let settings;
  try {
    settings = await readAccountsSettings(env, fetchImpl);
  } catch {
    settings = null;
  }
  if (!settings || !settings.ok) {
    return json(
      {
        ok: false,
        error: "defaults_save_failed",
        failed_step: "config_read",
        hint: "读取 Worker 现有配置失败，未写入任何默认值。",
      },
      502,
    );
  }

  const steps = { var_written: false, secret_written: false };
  if (rawWakeFrom) {
    const preserved = settings.previousBindings
      .filter(
        (binding) =>
          binding &&
          typeof binding === "object" &&
          binding.type !== "secret_text" &&
          binding.type !== "secret_key" &&
          binding.name !== "DEFAULT_WAKE_FROM",
      )
      .map((binding) => ({ ...binding }));
    preserved.push({
      type: "plain_text",
      name: "DEFAULT_WAKE_FROM",
      text: rawWakeFrom,
    });
    const form = new FormData();
    form.append(
      "settings",
      JSON.stringify({ bindings: preserved, keep_bindings: ["secret_text", "secret_key"] }),
    );
    try {
      await cfRequest(fetchImpl, env, "PATCH", "/settings", { formBody: form });
      steps.var_written = true;
    } catch (error) {
      return json(
        {
          ok: false,
          error: "defaults_save_failed",
          failed_step: "var",
          detail: describeError(error),
          hint: "写入 DEFAULT_WAKE_FROM 失败：未写入任何 Secret。",
        },
        502,
      );
    }
  }

  if (rawResendKey) {
    try {
      await cfRequest(fetchImpl, env, "PUT", "/secrets", {
        jsonBody: {
          name: "DEFAULT_RESEND_API_KEY",
          text: rawResendKey,
          type: "secret_text",
        },
      });
      steps.secret_written = true;
    } catch (error) {
      return json(
        {
          ok: false,
          error: "defaults_save_failed",
          failed_step: "secret",
          detail: describeError(error),
          hint: "写入 DEFAULT_RESEND_API_KEY 失败：DEFAULT_WAKE_FROM 已保存，请重新提交密钥。",
        },
        502,
      );
    }
  }

  const next = loadGlobalDefaults(env);
  return json(
    {
      ok: true,
      defaults: {
        wake_from: rawWakeFrom || next.wake_from,
        wake_from_configured: Boolean(rawWakeFrom || next.wake_from),
        resend_api_key_configured: Boolean(rawResendKey || next.resend_api_key_configured),
      },
      steps,
      hint: "全局默认已保存。新账号 wake_from / resend_api_key 留空时将自动使用这里的默认值；Secret 值永不回显。",
    },
    200,
  );
}

/* ============================ v3.0：临时 Webhook 恢复 ============================ */

async function postIdentifyDo(env, code, path, payload) {
  const accountId = accountIdFromIdentifyCode(code);
  if (!ACCOUNT_ID_RE.test(accountId)) return null;
  return postAdminDo(env, accountId, path, payload);
}

/**
 * 恢复识别期间被临时接管的 Bot Webhook。
 * 有原 url：用原账号的 webhook secret（若能派生）重新 setWebhook；
 * 无原 url：deleteWebhook。成功后标记 DO 已恢复，避免重复调用 Telegram。
 * bot_token 只在 Worker↔DO 内部流转，绝不进入响应、页面或日志。
 */
/** Secret only for this Worker's own /webhook/<account_id> origin+path; external URLs get none. */
export function originalWebhookSecret(env, originalUrl) {
  try {
    const u = new URL(originalUrl);
    if (u.origin !== new URL(publicBaseUrl(env)).origin) return { own: false, secretToken: undefined };
    const match = /^\/webhook\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
    if (!match || !ACCOUNT_ID_RE.test(match[1])) return { own: false, secretToken: undefined };
    const existing = resolveAccount(env, match[1]);
    const secret = existing?.webhook_secret?.trim();
    return { own: true, accountId: match[1], secretToken: isValidWebhookSecret(secret) ? secret : null };
  } catch { return { own: false, secretToken: undefined }; }
}

export async function restoreIdentifyWebhook(
  env,
  code,
  { fetchImpl = globalThis.fetch } = {},
) {
  const infoResponse = await postIdentifyDo(env, code, "/identify/restore-info", {
    code,
  });
  if (!infoResponse) return { ok: false, error: "server_misconfigured" };
  if (infoResponse.status === 404) {
    return { ok: false, error: "not_found", skipped: true };
  }
  if (!infoResponse.ok) return { ok: false, error: "context_read_failed" };
  const info = await infoResponse.json().catch(() => ({}));
  if (info.already_restored) return { ok: true, already_restored: true };
  if (!info.bot_token) return { ok: false, error: "bot_token_missing" };

  const original = info.original_webhook || {};
  let result;
  if (nonEmptyString(original.url)) {
    const { own, secretToken } = originalWebhookSecret(env, original.url);
    if (own && !secretToken) return { ok: false, error: "webhook_secret_missing" };
    result = await setTelegramWebhook(info.bot_token, {
      url: original.url,
      secretToken,
      allowedUpdates: Array.isArray(original.allowed_updates)
        ? original.allowed_updates
        : undefined,
      fetchImpl,
    });
  } else {
    result = await deleteTelegramWebhook(info.bot_token, { fetchImpl });
  }
  if (!result.ok) return { ok: false, error: result.error };

  await postIdentifyDo(env, code, "/identify/restore-done", { code });
  return { ok: true, restored: true, restored_url: original.url || null };
}

/**
 * GET /admin/self-check：一键自检（只读）。
 * 汇总 health 版本、每账号 Webhook pending/last_error、DO 队列未 ack/presence、
 * 账号 enabled，红绿灯输出。只调 getWebhookInfo 与 DO /status，
 * 不显示密钥、不重启任何东西、不改任何设置。
 */
export async function handleAdminSelfCheck(
  request,
  env,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {},
) {
  const auth = await authorizeAdmin(request, env, { fetchImpl, now });
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  const nowMs = typeof now === "function" ? now() : now;
  const { accounts, errors } = loadAccounts(env);
  const reports = [];
  for (const summary of accounts) {
    const account = resolveAccount(env, summary.account_id);
    let webhook = null;
    if (account?.bot_token) {
      try {
        const info = await getTelegramWebhookInfo(account.bot_token, { fetchImpl });
        webhook = {
          pending_update_count: info.pending_update_count ?? 0,
          last_error_message: info.last_error_message ?? null,
          last_error_date: info.last_error_date ?? null,
          url_set: Boolean(info.url),
        };
      } catch {
        webhook = null;
      }
    }
    let status = null;
    try {
      const namespace = env?.WAKE_DO;
      if (namespace && typeof namespace.idFromName === "function" && typeof namespace.get === "function") {
        const stub = namespace.get(namespace.idFromName(doNameForAccount(summary.account_id)));
        const res = await stub.fetch(
          new Request("https://wake-do.internal/status", {
            method: "GET",
            headers: { [ACCOUNT_HEADER]: summary.account_id },
          }),
        );
        if (res && res.ok) status = await res.json();
      }
    } catch {
      status = null;
    }
    reports.push({
      account_id: summary.account_id,
      enabled: Boolean(summary.enabled),
      webhook,
      status,
    });
  }
  const report = buildSelfCheck({
    version: VERSION,
    healthOk: errors.length === 0,
    accounts: reports,
    now: nowMs,
  });
  return json({ ok: true, report, text: renderSelfCheck(report) });
}
