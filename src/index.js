import {
  SERVICE_NAME,
  VERSION,
  doNameForAccount,
  resolveAccount,
  summarizeAccounts,
} from "./config.js";
import { ACCOUNT_HEADER, WakeCoordinator } from "./durable-object.js";
import { handleAdminCreateAccount, handleAdminPage } from "./admin.js";
import { handleSetupPage } from "./setup.js";
import { constantTimeEqual } from "./secure.js";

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

  let body;
  try {
    body = await request.text();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }

  const namespace = env?.WAKE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return json({ ok: false, error: "server_misconfigured" }, 500);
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

  let body;
  try {
    body = await request.text();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }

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

function handleHealth(env) {
  // 只返回版本、静态状态与各账号的 account_id/enabled，绝不返回任何配置值。
  const accounts = summarizeAccounts(env);
  return json({
    ok: true,
    service: SERVICE_NAME,
    version: VERSION,
    status: accounts.config_ok ? "ok" : "degraded",
    mode: "telegram-webhook-wake-relay",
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

    if (url.pathname === "/health") {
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

    if (url.pathname === "/admin") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET",
        });
      }
      return handleAdminPage(request, env);
    }

    if (url.pathname === "/admin/accounts") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "POST",
        });
      }
      return handleAdminCreateAccount(request, env);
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
      return handleQueueAck(request, env, accountId);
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
      return handleWebhook(request, env, accountId);
    }

    return json({ ok: false, error: "not_found" }, 404);
  },
};
