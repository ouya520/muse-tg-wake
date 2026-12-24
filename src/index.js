import {
  SERVICE_NAME,
  VERSION,
  doNameForAccount,
  resolveAccount,
  loadAccounts,
  summarizeAccounts,
  loadConfig,
} from "./config.js";
import { ACCOUNT_HEADER, RELAY_HEADER, WakeCoordinator } from "./durable-object.js";
import { readBodyLimited, readJsonLimited as readJsonLimitedImpl } from "./body.js";
import { fitContentWithMarker } from "./text.js";
import { accountIdFromIdentifyCode } from "./config.js";
import {
  handleAdminAccountDelete,
  handleAdminAccountPatch,
  handleAdminAccountTest,
  handleAdminAccountToggle,
  handleAdminRotateQueueSecret,
  handleAdminCreateAccount,
  handleAdminIdentify,
  handleAdminIdentifyRead,
  handleAdminPage,
  handleAdminSaveDefaults,
  handleAdminSelfCheck,
} from "./admin.js";
import { handleSetupPage } from "./setup.js";
import { handleIdentifyWebhook } from "./identify-webhook.js";
import { constantTimeEqual } from "./secure.js";
import { startIdentityFromUpdate, sendTextMessage } from "./telegram.js";

export { WakeCoordinator, constantTimeEqual };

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

/** 向指定账号 DO 发一个内部 POST；调用方负责校验 WAKE_DO 存在。 */
async function postToDo(env, accountId, path, payload, relaySource = null) {
  const namespace = env.WAKE_DO;
  const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
  return stub.fetch(
    new Request(`https://wake-do.internal${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: accountId,
        ...(relaySource ? { [RELAY_HEADER]: relaySource } : {}),
      },
      body: JSON.stringify(payload),
    }),
  );
}

async function handleWebhook(request, env, accountId) {
  const account = resolveAccount(env, accountId);

  // 未知账号：不读 body、不调用 DO、不发邮件。
  if (!account) {
    return json({ ok: false, error: "not_found" }, 404);
  }

  // 已禁用账号：返回 200 让 Telegram 停止重试，丢弃且不写存储、不发邮件。
  if (!account.enabled) {
    return json({ ok: true, ignored: true, reason: "account_disabled" }, 200);
  }

  // 只校验路径对应账号自己的 Secret，缺失或请求头缺失一律 fail closed。
  const expected = account.webhook_secret;
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (
    typeof expected !== "string" ||
    expected.length === 0 ||
    provided === null
  ) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const valid = await constantTimeEqual(provided, expected);
  if (!valid) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const read = await readBodyLimited(request, 512 * 1024);
  if (!read.ok) return json({ ok: false, error: read.status === 413 ? "payload_too_large" : "bad_request" }, read.status);
  const body = read.text;

  const namespace = env?.WAKE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return json({ ok: false, error: "server_misconfigured" }, 500);
  }

  // v2.7：带识别码的 /start 在进入白名单门控前记录 user_id/chat_id 到 DO 临时区。
  // 未带码的消息完全走原路径，陌生人仍会被 DO 白名单丢弃。
  let parsedUpdate = null;
  try {
    parsedUpdate = JSON.parse(body);
  } catch {
    parsedUpdate = null;
  }
  const identity = startIdentityFromUpdate(parsedUpdate);
  // M6: only <account_id>-id_<36hex> for this account is identification; plain /start <arg> flows normally.
  if (identity && accountIdFromIdentifyCode(identity.code) === accountId && /-id_[0-9a-f]{36}$/.test(identity.code)) {
    try {
      await postToDo(env, accountId, "/identify/claim", identity);
    } catch {
      // 识别失败不阻塞 Telegram 重试；统一返回 200，不泄露码是否有效。
    }
    return json({ ok: true, identification: "processed" }, 200);
  }

  try {
    // 每个账号独立 DO 实例：DO id 由 account_id 派生，队列/去重/冷却/重试互不影响。
    const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
    const doRequest = new Request("https://wake-do.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: accountId,
      },
      body,
    });
    const doResponse = await stub.fetch(doRequest);
    if (doResponse.status === 400) {
      return json({ ok: false, error: "bad_request" }, 400);
    }
    if (!doResponse.ok) {
      return json({ ok: false, error: "internal_error" }, 502);
    }
    // 白名单外、重复 update、edited_message、非 message/callback_query 都统一 200。
    return json({ ok: true }, 200);
  } catch {
    return json({ ok: false, error: "internal_error" }, 502);
  }
}

function decodeAccountId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function getNamespace(env) {
  const namespace = env?.WAKE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return null;
  }
  return namespace;
}

/**
 * 队列接口鉴权：账号存在且启用，Authorization 必须精确等于 `Bearer <QUEUE_FETCH_SECRET__SUFFIX>`。
 * 未知/禁用账号返回 404，鉴权失败或未配置 queue secret 返回 401。
 */
async function authorizeQueue(request, env, accountId) {
  const account = resolveAccount(env, accountId);
  if (!account || !account.enabled) {
    return { error: json({ ok: false, error: "not_found" }, 404) };
  }
  const expectedSecret = account.queue_fetch_secret;
  const provided = request.headers.get("Authorization");
  if (!expectedSecret || !provided) {
    return { error: json({ ok: false, error: "unauthorized" }, 401) };
  }
  const valid = await constantTimeEqual(provided, `Bearer ${expectedSecret}`);
  if (!valid) {
    return { error: json({ ok: false, error: "unauthorized" }, 401) };
  }
  return { account };
}

async function handleQueueList(request, env, accountId) {
  const auth = await authorizeQueue(request, env, accountId);
  if (auth.error) return auth.error;

  const namespace = getNamespace(env);
  if (!namespace) {
    return json({ ok: false, error: "server_misconfigured" }, 500);
  }

  const url = new URL(request.url);
  try {
    const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
    const doRequest = new Request(`https://wake-do.internal/queue${url.search}`, {
      method: "GET",
      headers: { [ACCOUNT_HEADER]: accountId },
    });
    const doResponse = await stub.fetch(doRequest);
    if (doResponse.status === 404) {
      return json({ ok: false, error: "not_found" }, 404);
    }
    if (!doResponse.ok) {
      return json({ ok: false, error: "internal_error" }, 502);
    }
    const items = await doResponse.json();
    return json(Array.isArray(items) ? items : [], 200);
  } catch {
    return json({ ok: false, error: "internal_error" }, 502);
  }
}

async function handleQueueAck(request, env, accountId) {
  const auth = await authorizeQueue(request, env, accountId);
  if (auth.error) return auth.error;

  const read = await readBodyLimited(request, 16384);
  if (!read.ok) return json({ ok: false, error: read.status === 413 ? "payload_too_large" : "bad_request" }, read.status);
  const body = read.text;

  const namespace = getNamespace(env);
  if (!namespace) {
    return json({ ok: false, error: "server_misconfigured" }, 500);
  }

  try {
    const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
    const doRequest = new Request("https://wake-do.internal/ack", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: accountId,
      },
      body,
    });
    const doResponse = await stub.fetch(doRequest);
    if (doResponse.status === 400) {
      return json({ ok: false, error: "bad_request" }, 400);
    }
    if (doResponse.status === 404) {
      return json({ ok: false, error: "not_found" }, 404);
    }
    if (!doResponse.ok) {
      return json({ ok: false, error: "internal_error" }, 502);
    }
    return json(await doResponse.json(), 200);
  } catch {
    return json({ ok: false, error: "internal_error" }, 502);
  }
}

async function handlePresence(request, env, accountId) {
  const auth = await authorizeQueue(request, env, accountId);
  if (auth.error) return auth.error;
  const read = await readBodyLimited(request, 1024);
  if (!read.ok) return json({ ok: false, error: read.status === 413 ? "payload_too_large" : "bad_request" }, read.status);

  const namespace = getNamespace(env);
  if (!namespace) {
    return json({ ok: false, error: "server_misconfigured" }, 500);
  }

  try {
    const stub = namespace.get(namespace.idFromName(doNameForAccount(accountId)));
    const doRequest = new Request("https://wake-do.internal/presence", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: accountId,
      },
      body: "{}",
    });
    const doResponse = await stub.fetch(doRequest);
    if (doResponse.status === 404) {
      return json({ ok: false, error: "not_found" }, 404);
    }
    if (!doResponse.ok) {
      return json({ ok: false, error: "internal_error" }, 502);
    }
    return json(await doResponse.json(), 200);
  } catch {
    return json({ ok: false, error: "internal_error" }, 502);
  }
}


/**
 * v3.5 群广播中继：POST /relay/:account_id（Bearer 队列密钥）
 * body {chat_id, text, hops?}。把本账号在群里的回复转发进其他启用账号的队列，
 * 使其他 Muse 能看见并接着聊。只转发给 allowed_chat_ids 含该 chat_id 的账号；
 * hops>=3 丢弃防循环。合成 update 以目标账号白名单用户身份入队，正文带来源标记。
 */
export const RELAY_BODY_LIMIT_BYTES = 16384;

/**
 * v3.8.1: read a JSON body with a hard byte limit on actual bytes read,
 * so chunked / missing Content-Length cannot bypass the 16KB cap.
 * Returns { ok:true, body } | { ok:false, status:400|413 }.
 */
export async function readJsonLimited(request, limit = RELAY_BODY_LIMIT_BYTES) {
  return readJsonLimitedImpl(request, limit);
}

function parseChatId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value !== 0) return value;
  if (typeof value === "string" && /^-?\d{1,20}$/.test(value.trim())) { const n = Number(value.trim()); return Number.isSafeInteger(n) && n !== 0 ? n : null; }
  return null;
}
function parseThreadId(value) {
  if (value === undefined || value === null) return { ok: true, threadId: null };
  const n = typeof value === "string" && /^\d{1,20}$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isSafeInteger(n) && n > 0
    ? { ok: true, threadId: n }
    : { ok: false, threadId: null };
}
function clampHops(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(3, Math.max(0, Math.floor(n)));
}

async function broadcastReply(env, accountId, chatId, text, hops, threadId = null) {
  // v3.8 P0: private chats are never broadcast, regardless of client procedure.
  if (!(chatId < 0)) return [];
  const targets = loadAccounts(env).accounts
    .filter((a) => a.enabled && a.account_id !== accountId)
    .map((a) => resolveAccount(env, a.account_id))
    .filter((a) => a && a.allowed_chat_ids && [...a.allowed_chat_ids].includes(String(chatId)));
  const relayed = [];
  for (const target of targets) {
    const rand = new Uint32Array(1); crypto.getRandomValues(rand);
    const update = { update_id: -(rand[0] % 2147483647 + 1), message: { message_id: 0, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "supergroup" }, from: { id: 0, is_bot: true, first_name: accountId, username: accountId }, ...(threadId !== null ? { message_thread_id: threadId, is_topic_message: true } : {}), text: fitContentWithMarker(`[群广播·${accountId} 的回复·hops=${hops + 1}] ${text}`, 3500, text.length) } };
    try { const resp = await postToDo(env, target.account_id, "/ingest-relay", update, accountId); if (resp.ok) { const d = await resp.json().catch(() => ({})); if (!d.result || d.result === "accepted") relayed.push(target.account_id); } } catch {}
  }
  return relayed;
}

async function handleRelay(request, env, accountId) {
  if (Number(request.headers.get("content-length") || 0) > RELAY_BODY_LIMIT_BYTES) return json({ ok: false, error: "payload_too_large" }, 413);
  const auth = await authorizeQueue(request, env, accountId);
  if (auth.error) return auth.error;
  const parsed = await readJsonLimited(request);
  if (!parsed.ok) return json({ ok: false, error: parsed.status === 413 ? "payload_too_large" : "bad_request" }, parsed.status);
  const body = parsed.body;
  const chatId = parseChatId(body?.chat_id);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const hops = clampHops(body?.hops);
  const thread = parseThreadId(body?.thread_id);
  if (chatId === null || !text || !thread.ok) return json({ ok: false, error: "bad_request" }, 400);
  if (!(chatId < 0)) return json({ ok: true, relayed: [], reason: "private_not_broadcast" }, 200);
  if (!loadConfig(env).groupChatEnabled) return json({ ok: true, relayed: [], reason: "group_disabled" }, 200);
  if (![...auth.account.allowed_chat_ids].includes(String(chatId))) return json({ ok: false, error: "chat_not_allowed" }, 403);
  if (hops >= 3) return json({ ok: true, relayed: [], reason: "hop_limit" }, 200);
  if (!getNamespace(env)) return json({ ok: false, error: "server_misconfigured" }, 500);
  const relayed = await broadcastReply(env, accountId, chatId, text, hops, thread.threadId);
  return json({ ok: true, relayed, thread_id: thread.threadId }, 200);
}


/** v3.6 一键回复广播：POST /reply/:account_id（Bearer 队列密钥）body {chat_id,text,hops?}。
 * 用本账号 Bot 发到群里，并同时广播给其他账号队列；只调一次不会忘。 */
async function handleReply(request, env, accountId) {
  if (Number(request.headers.get("content-length") || 0) > RELAY_BODY_LIMIT_BYTES) return json({ ok: false, error: "payload_too_large" }, 413);
  const auth = await authorizeQueue(request, env, accountId);
  if (auth.error) return auth.error;
  const parsed = await readJsonLimited(request);
  if (!parsed.ok) return json({ ok: false, error: parsed.status === 413 ? "payload_too_large" : "bad_request" }, parsed.status);
  const body = parsed.body;
  const chatId = parseChatId(body?.chat_id);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const hops = clampHops(body?.hops);
  const thread = parseThreadId(body?.thread_id);
  if (chatId === null || !text || !thread.ok) return json({ ok: false, error: "bad_request" }, 400);
  if (![...auth.account.allowed_chat_ids].includes(String(chatId))) return json({ ok: false, error: "chat_not_allowed" }, 403);
  if (chatId < 0 && !loadConfig(env).groupChatEnabled) return json({ ok: false, error: "group_disabled" }, 403);
  const sent = await sendTextMessage(auth.account.bot_token, chatId, fitContentWithMarker(text, 4096, text.length), { threadId: thread.threadId });
  if (!sent.ok) return json({ ok: false, error: sent.error }, 502);
  const relayed = hops >= 3 ? [] : await broadcastReply(env, accountId, chatId, text, hops, thread.threadId);
  return json({ ok: true, message_id: sent.message_id, relayed, thread_id: thread.threadId }, 200);
}

/**
 * v3.8.1 lightweight per-isolate rate limiting for abuse-prone routes
 * (no WAF rate-limiting ruleset is configured on the zone; this complements,
 * never replaces, Access/Admin-Secret/Bearer auth). Fixed 60s window per
 * route group + client IP. Thresholds are generous for legitimate use
 * (admin UI, one-click reply/relay) while blunting credential guessing.
 */
export const RATE_LIMITS = {
  admin: 300,
  identify: 30,
  relay: 300,
  reply: 300,
  queue: 120,
  presence: 120,
  ack: 120,
  webhook: 600,
  health: 120,
};
const rateBuckets = new Map();

export function checkRateLimit(request, group, now = Date.now(), accountId = "") {
  const limit = RATE_LIMITS[group];
  if (!limit) return true;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const key = `${group}:${accountId}:${ip}`;
  const windowStart = Math.floor(now / 60000) * 60000;
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.windowStart !== windowStart) {
    bucket = { windowStart, count: 0 };
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) {
        if (rateBuckets.size <= 5000) break;
        if (v.windowStart !== windowStart) rateBuckets.delete(k);
      }
      while (rateBuckets.size > 5000) rateBuckets.delete(rateBuckets.keys().next().value);
    }
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

function rateLimited() {
  return json({ ok: false, error: "rate_limited" }, 429, { "retry-after": "60" });
}

function handleHealth(env) {
  // 只返回版本、静态状态与各账号的 account_id/enabled，绝不返回任何配置值。
  const accounts = summarizeAccounts(env);
  return json({
    ok: true,
    service: SERVICE_NAME,
    version: VERSION,
    status: accounts.config_ok ? "ok" : "degraded",
    mode: "telegram-webhook-wake-relay",
    alerts_enabled: loadConfig(env).alertsEnabled,
    group_chat_enabled: loadConfig(env).groupChatEnabled,
    private_fast_lane: loadConfig(env).privateFastLane,
    wake_gas_enabled: loadConfig(env).wakeGasEnabled,
    accounts: {
      enabled: accounts.enabled,
      total: accounts.total,
      items: accounts.items,
    },
    time: new Date().toISOString(),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const identifyWebhookMatch = /^\/identify-webhook\/([^/]+)$/.exec(
      url.pathname,
    );
    if (identifyWebhookMatch) {
      if (!checkRateLimit(request, "identify")) return rateLimited();
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleIdentifyWebhook(request, env, identifyWebhookMatch[1]);
    }

    if (url.pathname === "/health") {
      if (!checkRateLimit(request, "health")) return rateLimited();
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleHealth(env);
    }

    if (url.pathname === "/setup") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleSetupPage(request, env);
    }

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      if (!checkRateLimit(request, "admin")) return rateLimited();
      if (["POST", "PATCH", "DELETE"].includes(request.method)) {
        const origin = request.headers.get("origin");
        if (origin && origin !== url.origin) return json({ ok: false, error: "origin_forbidden" }, 403);
        const secFetchSite = request.headers.get("sec-fetch-site");
        if (secFetchSite && !["same-origin", "same-site", "none"].includes(secFetchSite)) return json({ ok: false, error: "origin_forbidden" }, 403);
        const ct = (request.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("application/json")) return json({ ok: false, error: "unsupported_media_type" }, 415);
      }
    }

    if (url.pathname === "/admin") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleAdminPage(request, env);
    }

    if (url.pathname === "/admin/self-check") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleAdminSelfCheck(request, env);
    }

    if (url.pathname === "/admin/accounts") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminCreateAccount(request, env);
    }

    if (url.pathname === "/admin/defaults") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminSaveDefaults(request, env);
    }

    if (url.pathname === "/admin/identify") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminIdentify(request, env);
    }

    const identifyReadMatch = /^\/admin\/identify\/([^/]+)$/.exec(url.pathname);
    if (identifyReadMatch) {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleAdminIdentifyRead(request, env, identifyReadMatch[1]);
    }

    const accountToggleMatch = /^\/admin\/accounts\/([^/]+)\/toggle$/.exec(
      url.pathname,
    );
    if (accountToggleMatch) {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminAccountToggle(request, env, accountToggleMatch[1]);
    }


    const accountRotateMatch = /^\/admin\/accounts\/([^/]+)\/rotate-queue-secret$/.exec(url.pathname);
    if (accountRotateMatch) {
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
      return handleAdminRotateQueueSecret(request, env, accountRotateMatch[1]);
    }

    const accountTestMatch = /^\/admin\/accounts\/([^/]+)\/test$/.exec(
      url.pathname,
    );
    if (accountTestMatch) {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminAccountTest(request, env, accountTestMatch[1]);
    }

    const accountItemMatch = /^\/admin\/accounts\/([^/]+)$/.exec(url.pathname);
    if (accountItemMatch) {
      if (request.method === "PATCH") {
        return handleAdminAccountPatch(request, env, accountItemMatch[1]);
      }
      if (request.method === "DELETE") {
        return handleAdminAccountDelete(request, env, accountItemMatch[1]);
      }
      return json({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "PATCH, DELETE",
      });
    }

    const ackMatch = /^\/queue\/([^/]+)\/ack$/.exec(url.pathname);
    if (ackMatch) {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      const accountId = decodeAccountId(ackMatch[1]);
      if (!accountId) return json({ ok: false, error: "not_found" }, 404);
      if (!checkRateLimit(request, "ack", Date.now(), accountId)) return rateLimited();
      return handleQueueAck(request, env, accountId);
    }



    const replyMatch = /^\/reply\/([^/]+)$/.exec(url.pathname);
    if (replyMatch) {
      if (!checkRateLimit(request, "reply")) return rateLimited();
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
      const replyAccountId = decodeAccountId(replyMatch[1]);
      if (!replyAccountId) return json({ ok: false, error: "not_found" }, 404);
      return handleReply(request, env, replyAccountId);
    }

    const relayMatch = /^\/relay\/([^/]+)$/.exec(url.pathname);
    if (relayMatch) {
      if (!checkRateLimit(request, "relay")) return rateLimited();
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
      const relayAccountId = decodeAccountId(relayMatch[1]);
      if (!relayAccountId) return json({ ok: false, error: "not_found" }, 404);
      return handleRelay(request, env, relayAccountId);
    }

    const queueMatch = /^\/queue\/([^/]+)$/.exec(url.pathname);
    if (queueMatch) {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      const accountId = decodeAccountId(queueMatch[1]);
      if (!accountId) return json({ ok: false, error: "not_found" }, 404);
      if (!checkRateLimit(request, "queue", Date.now(), accountId)) return rateLimited();
      return handleQueueList(request, env, accountId);
    }

    const presenceMatch = /^\/presence\/([^/]+)$/.exec(url.pathname);
    if (presenceMatch) {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      const accountId = decodeAccountId(presenceMatch[1]);
      if (!accountId) return json({ ok: false, error: "not_found" }, 404);
      if (!checkRateLimit(request, "presence", Date.now(), accountId)) return rateLimited();
      return handlePresence(request, env, accountId);
    }

    const webhookMatch = /^\/webhook\/([^/]+)$/.exec(url.pathname);
    if (webhookMatch) {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      const accountId = decodeAccountId(webhookMatch[1]);
      if (!accountId) return json({ ok: false, error: "not_found" }, 404);
      if (!checkRateLimit(request, "webhook", Date.now(), accountId)) return rateLimited();
      return handleWebhook(request, env, accountId);
    }

    return json({ ok: false, error: "not_found" }, 404);
  },
};
