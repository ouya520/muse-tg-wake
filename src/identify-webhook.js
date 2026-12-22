/**
 * v3.0：识别期间临时接管 Bot Webhook 的回调端点。
 * 只接受带正确 secret header 的 Telegram update；捕获 /start <code> 后恢复原 Webhook。
 */
import {
  ACCOUNT_ID_RE,
  IDENTIFY_CODE_RE,
  accountIdFromIdentifyCode,
  doNameForAccount,
} from "./config.js";
import { restoreIdentifyWebhook } from "./admin.js";
import { constantTimeEqual } from "./secure.js";
import { startIdentityFromUpdate } from "./telegram.js";
import { readJsonLimited } from "./body.js";

const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function decodeCode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function postDo(env, code, path, payload) {
  // v3.1：识别码不再含点号，account_id 由尾部 `-id_<hex>` 标记解析。
  const accountId = accountIdFromIdentifyCode(code);
  if (!ACCOUNT_ID_RE.test(accountId)) return null;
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
      headers: { "content-type": "application/json", "x-muse-account-id": accountId },
      body: JSON.stringify(payload),
    }),
  );
}

export async function handleIdentifyWebhook(
  request,
  env,
  rawCode,
  { fetchImpl = globalThis.fetch, now = Date.now } = {},
) {
  const code = decodeCode(rawCode);
  if (!code || !IDENTIFY_CODE_RE.test(code)) {
    return json({ ok: false, error: "bad_request" }, 400);
  }

  const contextResponse = await postDo(env, code, "/identify/context", { code });
  if (!contextResponse) return json({ ok: false, error: "server_misconfigured" }, 500);
  if (contextResponse.status === 404) {
    return json({ ok: false, error: "not_found" }, 404);
  }
  if (!contextResponse.ok) {
    return json({ ok: false, error: "context_failed" }, 502);
  }
  const context = await contextResponse.json().catch(() => ({}));

  // 先校验 secret，失败时不读 body、不触发任何恢复。
  const provided = request.headers.get(SECRET_HEADER);
  if (
    typeof context.webhook_secret !== "string" ||
    !context.webhook_secret ||
    provided === null ||
    !(await constantTimeEqual(provided, context.webhook_secret))
  ) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  if (context.expired || Number(context.expires_at) <= now()) {
    await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
    return json({ ok: false, error: "expired" }, 410);
  }
  if (context.claimed) {
    await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
    return json({ ok: false, error: "already_claimed" }, 409);
  }

  const parsed = await readJsonLimited(request, 64 * 1024);
  if (!parsed.ok) return json({ ok: false, error: parsed.status === 413 ? "payload_too_large" : "bad_request" }, parsed.status);
  const update = parsed.body;
  const identity = startIdentityFromUpdate(update);
  if (!identity || identity.code !== code) {
    return json({ ok: true, ignored: true, reason: "not_start_with_code" }, 200);
  }

  const claimResponse = await postDo(env, code, "/identify/claim", {
    code,
    user_id: identity.user_id,
    chat_id: identity.chat_id,
  });
  if (!claimResponse || !claimResponse.ok) {
    if (claimResponse?.status === 410) {
      await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
      return json({ ok: false, error: "expired" }, 410);
    }
    const claim = claimResponse ? await claimResponse.json().catch(() => ({})) : {};
    if (claim.reason === "already_claimed") {
      await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({}));
      return json({ ok: false, error: "already_claimed" }, 409);
    }
    return json({ ok: false, error: "claim_failed" }, 502);
  }

  const restore = await restoreIdentifyWebhook(env, code, { fetchImpl }).catch(() => ({
    ok: false,
    error: "restore_failed",
  }));
  return json(
    {
      ok: true,
      claimed: true,
      account_id: context.account_id || accountIdFromIdentifyCode(code),
      user_id: identity.user_id,
      chat_id: identity.chat_id,
      restored: Boolean(restore.ok),
      restore_error: restore.ok ? null : restore.error || "restore_failed",
    },
    200,
  );
}
