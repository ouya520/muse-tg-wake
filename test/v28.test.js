import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { createWorld, webhookRequest } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v28";
const CF_TOKEN = "cf-token-placeholder-v28";
const CF_ACCOUNT = "00000000000000000000000000000000";
const WORKER_NAME = "muse-tg-wake";
const PUBLIC_BASE_URL = "https://tg-wake-v28.example.test";

const SECRET_A = "webhook-secret-placeholder-a-v28";
const SECRET_B = "webhook-secret-placeholder-b-v28";
const BOT_A = "bot-token-placeholder-a-v28";
const BOT_B = "bot-token-placeholder-b-v28";
const RESEND_A = "resend-key-placeholder-a-v28";
const RESEND_B = "resend-key-placeholder-b-v28";
const QUEUE_A = "queue-secret-placeholder-a-v28";
const QUEUE_B = "queue-secret-placeholder-b-v28";
const USER_A = "111111111";
const USER_B = "222222222";
const CHAT_A = "-1001111111111";
const CHAT_B = "-1002222222222";
const NEW_BOT = "bot-token-replacement-v28";

const ACC_A = Object.freeze({
  account_id: "acct-a",
  wake_from: "wake-a@example.test",
  wake_to: "muse-a@example.test",
  mail_channel: "resend",
  enabled: true,
});
const ACC_B = Object.freeze({
  account_id: "acct-b",
  wake_from: "wake-b@example.test",
  wake_to: "muse-b@example.test",
  mail_channel: "resend",
  enabled: true,
});

function createV28World(options = {}) {
  const world = createWorld(
    [
      {
        ...ACC_A,
        secret: SECRET_A,
        bot_token: BOT_A,
        resend_api_key: RESEND_A,
        queue_fetch_secret: QUEUE_A,
        allowed_user_id: USER_A,
        allowed_chat_ids: CHAT_A,
      },
      {
        ...ACC_B,
        secret: SECRET_B,
        bot_token: BOT_B,
        resend_api_key: RESEND_B,
        queue_fetch_secret: QUEUE_B,
        allowed_user_id: USER_B,
        allowed_chat_ids: CHAT_B,
      },
    ],
    { start: 1_800_000_000_000 },
  );
  world.env.ADMIN_SECRET = ADMIN_SECRET;
  world.env.CF_API_TOKEN = CF_TOKEN;
  world.env.CF_ACCOUNT_ID = CF_ACCOUNT;
  world.env.CF_WORKER_NAME = WORKER_NAME;
  world.env.PUBLIC_BASE_URL = PUBLIC_BASE_URL;
  if (options.noAdminSecret) delete world.env.ADMIN_SECRET;
  if (options.noBackend) delete world.env.CF_API_TOKEN;
  return world;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createCfMock(world, options = {}) {
  const calls = [];
  const initialAccountsJson = world.env.ACCOUNTS_JSON;
  const secrets = new Map(
    options.secrets ??
      Object.entries(world.env)
        .filter(([name]) => /__(ACCT_A|ACCT_B)$/.test(name))
        .map(([name, value]) => [name, String(value)]),
  );
  const initialBindings = [
    { type: "plain_text", name: "DEBOUNCE_MS", text: "9000" },
    { type: "plain_text", name: "ACCOUNTS_JSON", text: initialAccountsJson },
    { type: "secret_text", name: "ADMIN_SECRET" },
  ];
  let bindings = structuredClone(initialBindings);
  let putCount = 0;
  let patchCount = 0;

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = init.method ?? "GET";
    if (target.startsWith("https://api.cloudflare.com/client/v4/accounts/")) {
      const parsed = new URL(target);
      const marker = `/workers/scripts/${WORKER_NAME}`;
      const index = parsed.pathname.indexOf(marker);
      assert.ok(index >= 0, `unexpected CF path ${parsed.pathname}`);
      const suffix = parsed.pathname.slice(index + marker.length);

      if (method === "GET" && suffix === "/settings") {
        calls.push({ kind: "settings_get" });
        return jsonResponse({ success: true, result: { bindings: structuredClone(bindings) } });
      }

      if (method === "PUT" && suffix === "/secrets") {
        const body = JSON.parse(init.body);
        putCount += 1;
        calls.push({ kind: "secret_put", name: body.name, text: body.text });
        if (options.failPutName === body.name || options.failPutAt === putCount) {
          return jsonResponse({ success: false, errors: [{ code: 10001 }] }, 500);
        }
        secrets.set(body.name, body.text);
        return jsonResponse({ success: true, result: {} });
      }

      if (method === "DELETE" && suffix.startsWith("/secrets/")) {
        const name = decodeURIComponent(suffix.slice("/secrets/".length));
        calls.push({ kind: "secret_delete", name });
        if (options.failDeleteName === name) {
          return jsonResponse({ success: false, errors: [{ code: 10002 }] }, 500);
        }
        secrets.delete(name);
        return jsonResponse({ success: true, result: {} });
      }

      if (method === "PATCH" && suffix === "/settings") {
        patchCount += 1;
        assert.equal(typeof init.body?.get, "function");
        const settings = JSON.parse(init.body.get("settings"));
        calls.push({ kind: "settings_patch", patchIndex: patchCount, settings });
        if (options.failPatchAlways || options.failPatchAt === patchCount) {
          return jsonResponse({ success: false, errors: [{ code: 10003 }] }, 500);
        }
        bindings = settings.bindings;
        return jsonResponse({ success: true, result: { bindings } });
      }
      throw new Error(`unexpected CF request ${method} ${suffix}`);
    }

    if (target.startsWith("https://api.telegram.org/bot")) {
      const match = /\/bot([^/]+)\/(setWebhook|deleteWebhook|getMe|sendMessage)/.exec(target);
      assert.ok(match, `unexpected Telegram URL ${target}`);
      const [, token, action] = match;
      calls.push({ kind: action, token, body: init.body ? JSON.parse(init.body) : null });
      if (action === "setWebhook" && options.failSetWebhook) {
        return jsonResponse({ ok: false, description: "mock failure" }, 200);
      }
      if (action === "deleteWebhook" && options.failDeleteWebhook) {
        return jsonResponse({ ok: false, description: "mock failure" }, 200);
      }
      return jsonResponse({ ok: true, result: true });
    }

    throw new Error(`unexpected fetch target ${target}`);
  };

  return {
    fetchImpl,
    calls,
    secrets,
    get accountsJson() {
      const binding = bindings.find(
        (item) => item.type === "plain_text" && item.name === "ACCOUNTS_JSON",
      );
      return binding?.text ?? "";
    },
    get patchCount() {
      return patchCount;
    },
  };
}

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function adminRequest(pathname, { method = "GET", adminSecret = ADMIN_SECRET, body } = {}) {
  const headers = new Headers();
  if (adminSecret) headers.set("X-Admin-Secret", adminSecret);
  let requestBody;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    requestBody = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://muse-tg-wake.example.test${pathname}`, {
    method,
    headers,
    body: requestBody,
  });
}

function entryOf(json, accountId) {
  const parsed = typeof json === "string" ? JSON.parse(json) : json;
  const list = Array.isArray(parsed) ? parsed : parsed.accounts;
  return list.find((item) => item.account_id === accountId);
}

test("v2.8 PATCH /admin/accounts/:id enforces admin auth and method", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const missing = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "PATCH", adminSecret: null, body: {} }),
      world.env,
    );
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).error, "unauthorized");

    const wrong = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "PATCH", adminSecret: "wrong-v28", body: {} }),
      world.env,
    );
    assert.equal(wrong.status, 401);

    const badMethod = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "GET" }),
      world.env,
    );
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("allow"), "PATCH, DELETE");
  });
});

test("v2.8 PATCH with blank secret fields keeps all secrets and webhook, updates only target account", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: {
          wake_to: "muse-a-new@example.test",
          enabled: false,
          allowed_user_id: "",
          allowed_chat_ids: "",
          bot_token: "",
          resend_api_key: "",
        },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.account.wake_to, "muse-a-new@example.test");
    assert.equal(data.account.enabled, false);
    assert.deepEqual(data.updated_secret_fields, []);
    assert.equal(data.webhook_reset, false);

    assert.equal(
      mock.calls.filter((call) => call.kind === "secret_put").length,
      0,
    );
    assert.equal(mock.calls.filter((call) => call.kind === "setWebhook").length, 0);
    assert.equal(entryOf(mock.accountsJson, "acct-a").wake_to, "muse-a-new@example.test");
    assert.equal(entryOf(mock.accountsJson, "acct-a").enabled, false);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
    // 响应与配置中都不含任何 Secret 值。
    const body = JSON.stringify(data);
    for (const value of [BOT_A, RESEND_A, QUEUE_A, USER_A, CHAT_A]) {
      assert.equal(body.includes(value), false, `leaked ${value}`);
    }
  });
});

test("v2.8 PATCH with filled secrets updates them, re-sets webhook and leaves other account untouched", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: { allowed_user_id: "333333333", bot_token: NEW_BOT },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.webhook_reset, true);
    assert.ok(data.updated_secret_fields.includes("ALLOWED_USER_ID"));
    assert.ok(data.updated_secret_fields.includes("TG_BOT_TOKEN"));

    const puts = mock.calls.filter((call) => call.kind === "secret_put");
    assert.deepEqual(
      puts.map((call) => call.name).sort(),
      ["ALLOWED_USER_ID__ACCT_A", "TG_BOT_TOKEN__ACCT_A"],
    );
    const setWebhooks = mock.calls.filter((call) => call.kind === "setWebhook");
    assert.equal(setWebhooks.length, 1);
    assert.equal(setWebhooks[0].token, NEW_BOT);
    assert.equal(
      setWebhooks[0].body.url,
      `${PUBLIC_BASE_URL}/webhook/acct-a`,
    );
    assert.equal(
      setWebhooks[0].body.secret_token,
      SECRET_A,
    );
    assert.equal(mock.secrets.get("ALLOWED_USER_ID__ACCT_B"), USER_B);
    assert.equal(mock.secrets.get("TG_BOT_TOKEN__ACCT_B"), BOT_B);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
    assert.equal(JSON.stringify(data).includes(NEW_BOT), false);
  });
});

test("v2.8 PATCH validation rejects invalid fields without any side effect", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: { wake_from: "not-an-email", enabled: "maybe" },
      }),
      world.env,
    );
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.error, "validation_failed");
    assert.equal(data.fields.wake_from, "invalid_email");
    assert.equal(data.fields.enabled, "invalid_boolean");
    assert.equal(mock.patchCount, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "secret_put").length, 0);
  });
});

test("v2.8 PATCH failures report step and roll back written secrets", async () => {
  const world = createV28World();
  const mock = createCfMock(world, {
    failPutName: "TG_BOT_TOKEN__ACCT_A",
  });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: { allowed_user_id: "333333333", bot_token: NEW_BOT },
      }),
      world.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.failed_step, "secrets");
    assert.equal(mock.patchCount, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "setWebhook").length, 0);
    assert.deepEqual(data.rollback.secrets_restored, ["ALLOWED_USER_ID__ACCT_A"]);
    assert.equal(
      mock.calls.find((call) => call.kind === "secret_put" && call.name === "ALLOWED_USER_ID__ACCT_A" && call.text === USER_A)
        ? true
        : false,
      true,
    );
  });

  const world2 = createV28World();
  const mock2 = createCfMock(world2, { failPatchAlways: true });
  await withFetch(mock2.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: { wake_to: "muse-a-new@example.test" },
      }),
      world2.env,
    );
    assert.equal(response.status, 502);
    assert.equal((await response.json()).failed_step, "config");
    assert.deepEqual(entryOf(mock2.accountsJson, "acct-a"), ACC_A);
    assert.deepEqual(entryOf(mock2.accountsJson, "acct-b"), ACC_B);
  });
});

test("v2.8 PATCH setWebhook failure restores config and secrets", async () => {
  const world = createV28World();
  const mock = createCfMock(world, { failSetWebhook: true });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", {
        method: "PATCH",
        body: { bot_token: NEW_BOT },
      }),
      world.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.failed_step, "setWebhook");
    assert.equal(data.rollback.config_restored, true);
    assert.deepEqual(data.rollback.secrets_restored, ["TG_BOT_TOKEN__ACCT_A"]);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-a"), ACC_A);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
  });
});

test("v2.8 toggle flips enabled, drops disabled webhook traffic and keeps other accounts", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const unauth = await worker.fetch(
      adminRequest("/admin/accounts/acct-a/toggle", { method: "POST", adminSecret: null, body: {} }),
      world.env,
    );
    assert.equal(unauth.status, 401);

    const disabled = await worker.fetch(
      adminRequest("/admin/accounts/acct-a/toggle", { method: "POST", body: {} }),
      world.env,
    );
    const disabledText = await disabled.text();
    assert.equal(disabled.status, 200, disabledText);
    assert.deepEqual(JSON.parse(disabledText), {
      ok: true,
      account_id: "acct-a",
      enabled: false,
    });
    assert.equal(entryOf(mock.accountsJson, "acct-a").enabled, false);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
    assert.equal(mock.calls.filter((call) => call.kind === "secret_put").length, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "setWebhook").length, 0);

    // 用更新后的配置模拟 Worker 重启，确认停用后 webhook 丢弃流量。
    world.env.ACCOUNTS_JSON = mock.accountsJson;
    const dropped = await worker.fetch(
      webhookRequest({ update_id: 1, message: { message_id: 1 } }, { path: "/webhook/acct-a" }),
      world.env,
    );
    assert.equal(dropped.status, 200);
    assert.deepEqual(await dropped.json(), {
      ok: true,
      ignored: true,
      reason: "account_disabled",
    });

    const enabled = await worker.fetch(
      adminRequest("/admin/accounts/acct-a/toggle", { method: "POST", body: {} }),
      world.env,
    );
    assert.equal((await enabled.json()).enabled, true);
    assert.equal(entryOf(mock.accountsJson, "acct-a").enabled, true);
  });
});

test("v2.8 toggle config failure reports step without changing accounts", async () => {
  const world = createV28World();
  const mock = createCfMock(world, { failPatchAlways: true });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a/toggle", { method: "POST", body: {} }),
      world.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.failed_step, "config");
    assert.deepEqual(entryOf(mock.accountsJson, "acct-a"), ACC_A);
  });
});

test("v2.8 DELETE rejects mismatched confirmation with no side effects", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const unauth = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "DELETE", adminSecret: null, body: { confirm: "acct-a" } }),
      world.env,
    );
    assert.equal(unauth.status, 401);

    for (const body of [
      { confirm: "acct-b" },
      { confirm: "" },
      { confirmed: true },
    ]) {
      const response = await worker.fetch(
        adminRequest("/admin/accounts/acct-a", { method: "DELETE", body }),
        world.env,
      );
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "confirmation_mismatch");
    }
    assert.equal(mock.patchCount, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "secret_delete").length, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "deleteWebhook").length, 0);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-a"), ACC_A);
  });
});

test("v2.8 DELETE removes account, all suffix secrets and webhook; other account intact", async () => {
  const world = createV28World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "DELETE", body: { confirm: "acct-a" } }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.account_id, "acct-a");
    assert.equal(data.steps.config.ok, true);
    assert.equal(data.steps.telegram.ok, true);
    assert.equal(data.steps.secrets.ok, true);
    assert.deepEqual(data.steps.secrets.deleted.sort(), [
      "ALLOWED_CHAT_IDS__ACCT_A",
      "ALLOWED_USER_ID__ACCT_A",
      "QUEUE_FETCH_SECRET__ACCT_A",
      "RESEND_API_KEY__ACCT_A",
      "TG_BOT_TOKEN__ACCT_A",
      "TG_WEBHOOK_SECRET__ACCT_A",
    ]);
    const deleteWebhooks = mock.calls.filter((call) => call.kind === "deleteWebhook");
    assert.equal(deleteWebhooks.length, 1);
    assert.equal(deleteWebhooks[0].token, BOT_A);
    assert.equal(entryOf(mock.accountsJson, "acct-a"), undefined);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
    for (const name of Object.keys(world.env)) {
      if (name.endsWith("__ACCT_A")) {
        assert.equal(mock.secrets.has(name), false, `${name} should be deleted`);
      }
    }
    assert.equal(mock.secrets.get("TG_BOT_TOKEN__ACCT_B"), BOT_B);
    for (const value of [BOT_A, RESEND_A, QUEUE_A, USER_A, CHAT_A]) {
      assert.equal(JSON.stringify(data).includes(value), false, `leaked ${value}`);
    }

    // /health 基于更新后的 ACCOUNTS_JSON，账号数从 2 降为 1。
    world.env.ACCOUNTS_JSON = mock.accountsJson;
    const health = await worker.fetch(new Request("https://muse-tg-wake.example.test/health"), world.env);
    const summary = await health.json();
    assert.equal(summary.accounts.total, 1);
    assert.deepEqual(summary.accounts.items, [{ account_id: "acct-b", enabled: true }]);
  });
});

test("v2.8 DELETE deleteWebhook failure restores config and keeps secrets", async () => {
  const world = createV28World();
  const mock = createCfMock(world, { failDeleteWebhook: true });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts/acct-a", { method: "DELETE", body: { confirm: "acct-a" } }),
      world.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.failed_step, "deleteWebhook");
    assert.equal(data.steps.config.restored, true);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-a"), ACC_A);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-b"), ACC_B);
    assert.equal(mock.calls.filter((call) => call.kind === "secret_delete").length, 0);
    assert.equal(mock.secrets.get("TG_BOT_TOKEN__ACCT_A"), BOT_A);
  });
});

test("v2.8 admin page exposes edit/toggle/delete controls without leaking secret values", async () => {
  const world = createV28World();
  const response = await worker.fetch(
    adminRequest("/admin"),
    world.env,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const marker of ["edit-btn", "toggle-btn", "delete-btn", "edit-form", "确认删除账号"]) {
    assert.equal(html.includes(marker), true, `missing ${marker}`);
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new Function(script);
  for (const value of [BOT_A, BOT_B, RESEND_A, RESEND_B, QUEUE_A, QUEUE_B, USER_A, USER_B, CHAT_A, CHAT_B, ADMIN_SECRET]) {
    assert.equal(html.includes(value), false, `leaked ${value}`);
  }
});
