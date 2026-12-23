import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { VERSION } from "../src/config.js";
import {
  installCommandFor,
  suggestAccountIdFromUsername,
} from "../src/admin.js";
import { createWorld } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v29";
const CF_TOKEN = "cf-token-placeholder-v29";
const CF_ACCOUNT = "00000000000000000000000000000000";
const WORKER_NAME = "muse-tg-wake";
const PUBLIC_BASE_URL = "https://tg-wake-v29.example.test";
const DEFAULT_FROM = "wake-default@example.test";
const DEFAULT_KEY = "resend-default-placeholder-v29";
const NEW_BOT = "bot-token-new-placeholder-v29";
const NEW_KEY = "resend-new-placeholder-v29";
const BOT_USERNAME = "Wake_Test_Bot_2026";

function createV29World(options = {}) {
  const world = createWorld(
    [
      {
        account_id: "acct-a",
        wake_from: "wake-a@example.test",
        wake_to: "muse-a@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: "webhook-secret-placeholder-a-v29",
        bot_token: "bot-token-placeholder-a-v29",
        resend_api_key: "resend-key-placeholder-a-v29",
        queue_fetch_secret: "queue-secret-placeholder-a-v29",
        allowed_user_id: "111111111",
        allowed_chat_ids: "-1001111111111",
      },
    ],
    { start: 1_800_000_000_000 },
  );
  world.env.ADMIN_SECRET = ADMIN_SECRET;
  world.env.CF_API_TOKEN = CF_TOKEN;
  world.env.CF_ACCOUNT_ID = CF_ACCOUNT;
  world.env.CF_WORKER_NAME = WORKER_NAME;
  world.env.PUBLIC_BASE_URL = PUBLIC_BASE_URL;
  if (!options.noDefaults) {
    world.env.DEFAULT_WAKE_FROM = DEFAULT_FROM;
    world.env.DEFAULT_RESEND_API_KEY = DEFAULT_KEY;
  }
  if (options.noAdminSecret) delete world.env.ADMIN_SECRET;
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
  const emails = [];
  const secrets = new Map(
    Object.entries(world.env)
      .filter(([name]) => name.endsWith("__ACCT_A"))
      .map(([name, value]) => [name, String(value)]),
  );
  const initialBindings = [
    { type: "plain_text", name: "DEBOUNCE_MS", text: "9000" },
    { type: "plain_text", name: "ACCOUNTS_JSON", text: world.env.ACCOUNTS_JSON },
    { type: "secret_text", name: "ADMIN_SECRET" },
  ];
  let bindings = structuredClone(initialBindings);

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
        calls.push({ kind: "secret_put", name: body.name, text: body.text });
        secrets.set(body.name, body.text);
        return jsonResponse({ success: true, result: {} });
      }
      if (method === "DELETE" && suffix.startsWith("/secrets/")) {
        const name = decodeURIComponent(suffix.slice("/secrets/".length));
        calls.push({ kind: "secret_delete", name });
        secrets.delete(name);
        return jsonResponse({ success: true, result: {} });
      }
      if (method === "PATCH" && suffix === "/settings") {
        const settings = JSON.parse(init.body.get("settings"));
        calls.push({ kind: "settings_patch", settings });
        bindings = settings.bindings;
        return jsonResponse({ success: true, result: { bindings } });
      }
      throw new Error(`unexpected CF request ${method} ${suffix}`);
    }

    if (target.startsWith("https://api.telegram.org/bot")) {
      const match = /\/bot([^/]+)\/(setWebhook|deleteWebhook|getMe|getWebhookInfo|sendMessage)/.exec(target);
      assert.ok(match, `unexpected Telegram URL ${target}`);
      const [, token, action] = match;
      calls.push({ kind: action, token, body: init.body ? JSON.parse(init.body) : null });
      if (action === "getMe") {
        return jsonResponse({
          ok: true,
          result: { id: 987654321, username: BOT_USERNAME, first_name: "Wake Bot" },
        });
      }
      return jsonResponse({ ok: true, result: true });
    }

    if (target.includes("/getWebhookInfo")) {
      calls.push({ kind: "getWebhookInfo", url: target });
      return jsonResponse({ ok: true, result: { url: "", allowed_updates: [] } });
    }

    if (target.includes("api.resend.com/emails")) {
      const body = JSON.parse(init.body);
      emails.push({
        from: body.from,
        to: body.to,
        subject: body.subject,
        text: body.text,
        authorization: init.headers.Authorization,
      });
      calls.push({ kind: "resend", subject: body.subject });
      if (options.failVerificationMail) {
        return jsonResponse({ message: "mock failure" }, 500);
      }
      return jsonResponse({ id: "email_verify_mock" }, 200);
    }

    throw new Error(`unexpected fetch target ${target}`);
  };

  return {
    fetchImpl,
    calls,
    emails,
    secrets,
    get accountsJson() {
      const binding = bindings.find(
        (item) => item.type === "plain_text" && item.name === "ACCOUNTS_JSON",
      );
      return binding?.text ?? "";
    },
    binding(name) {
      return bindings.find(
        (item) => item.type === "plain_text" && item.name === name,
      );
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
    requestBody = JSON.stringify(body);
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

function genericIdentifyDo() {
  const codes = new Map();
  return {
    idFromName(name) {
      return name;
    },
    get() {
      return {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          const body = await request.json();
          if (path === "/identify/create") {
            codes.set(body.code, body);
            return jsonResponse({ ok: true, code: body.code, expires_at: 1_800_600_000_000 });
          }
          return jsonResponse({ ok: false, error: "not_found" }, 404);
        },
      };
    },
  };
}

test("v2.9 POST /admin/defaults enforces auth, method and validation", async () => {
  const world = createV29World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const unauth = await worker.fetch(
      adminRequest("/admin/defaults", { method: "POST", adminSecret: null, body: {} }),
      world.env,
    );
    assert.equal(unauth.status, 401);
    const wrongMethod = await worker.fetch(adminRequest("/admin/defaults"), world.env);
    assert.equal(wrongMethod.status, 405);
    const invalid = await worker.fetch(
      adminRequest("/admin/defaults", {
        method: "POST",
        body: { default_wake_from: "bad-email" },
      }),
      world.env,
    );
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).fields.default_wake_from, "invalid_email");
    assert.equal(mock.calls.filter((call) => call.kind === "settings_patch").length, 0);
    assert.equal(mock.calls.filter((call) => call.kind === "secret_put").length, 0);
  });
});

test("v2.9 POST /admin/defaults writes var and secret via CF API without echoing the key", async () => {
  const world = createV29World({ noDefaults: true });
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/defaults", {
        method: "POST",
        body: { default_wake_from: DEFAULT_FROM, default_resend_api_key: NEW_KEY },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.defaults.wake_from, DEFAULT_FROM);
    assert.equal(data.defaults.resend_api_key_configured, true);
    assert.equal(text.includes(NEW_KEY), false, "secret key leaked in response");

    const patch = mock.calls.find((call) => call.kind === "settings_patch");
    assert.ok(patch, "settings patch missing");
    const varBinding = patch.settings.bindings.find(
      (item) => item.name === "DEFAULT_WAKE_FROM",
    );
    assert.equal(varBinding.text, DEFAULT_FROM);
    assert.deepEqual(entryOf(mock.accountsJson, "acct-a"), {
      account_id: "acct-a",
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      mail_channel: "resend",
      enabled: true,
    });
    const put = mock.calls.find(
      (call) => call.kind === "secret_put" && call.name === "DEFAULT_RESEND_API_KEY",
    );
    assert.equal(put.text, NEW_KEY);
  });
});

test("v2.9 create falls back to global defaults for wake_from and resend_api_key", async () => {
  const world = createV29World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        body: {
          account_id: "acct-new",
          wake_from: "",
          wake_to: "muse-new@example.test",
          mail_channel: "resend",
          allowed_user_id: "333333333",
          allowed_chat_ids: "-1003333333333",
          bot_token: NEW_BOT,
          resend_api_key: "",
          enabled: true,
        },
      }),
      world.env,
    );
    assert.equal(response.status, 200, await response.text());
    assert.equal(entryOf(mock.accountsJson, "acct-new").wake_from, DEFAULT_FROM);
    assert.equal(mock.secrets.get("RESEND_API_KEY__ACCT_NEW"), DEFAULT_KEY);
    assert.equal(mock.emails[0].from, DEFAULT_FROM);
    assert.equal(mock.emails[0].authorization, `Bearer ${DEFAULT_KEY}`);
  });
});

test("v2.9 suggestAccountIdFromUsername normalizes and deduplicates", () => {
  assert.equal(suggestAccountIdFromUsername(BOT_USERNAME, []), "wake-test-bot-2026");
  assert.equal(
    suggestAccountIdFromUsername("Wake Test.Bot_2026", ["wake-test-bot-2026"]),
    "wake-test-bot-2026-2",
  );
  assert.equal(
    suggestAccountIdFromUsername("Wake Test.Bot_2026", [
      "wake-test-bot-2026",
      "wake-test-bot-2026-2",
    ]),
    "wake-test-bot-2026-3",
  );
  assert.equal(suggestAccountIdFromUsername("!!!", []), "bot");
  assert.match(suggestAccountIdFromUsername("My Bot", []), /^[a-z0-9][a-z0-9_-]{0,23}$/);
  assert.equal(installCommandFor("acct-a", `${PUBLIC_BASE_URL}/`, "qfs_abc"),
    `printf '%s' 'qfs_abc' | bash muse-side/install.sh --account 'acct-a' --queue-secret-stdin --worker-url '${PUBLIC_BASE_URL}'`);
});

test("v2.9 identify without account_id returns editable suggested id", async () => {
  const world = createV29World();
  world.env.WAKE_DO = genericIdentifyDo();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        body: { bot_token: NEW_BOT },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.account_id_suggested, true);
    assert.equal(data.suggested_account_id, "wake-test-bot-2026");
    assert.equal(data.account_id, "wake-test-bot-2026");
    assert.match(data.code, /^wake-test-bot-2026-id_[0-9a-f]{36}$/);
    assert.match(data.code, /^[A-Za-z0-9_-]+$/);
    assert.match(data.deep_link, /t\.me\/Wake_Test_Bot_2026\?start=/);
  });
});

test("v2.9 create response includes install command and verification mail success", async () => {
  const world = createV29World();
  const mock = createCfMock(world);
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        body: {
          account_id: "acct-new",
          wake_from: "wake-new@example.test",
          wake_to: "muse-new@example.test",
          mail_channel: "resend",
          allowed_user_id: "333333333",
          allowed_chat_ids: "-1003333333333",
          bot_token: NEW_BOT,
          resend_api_key: NEW_KEY,
          enabled: true,
        },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.deepEqual(data.verification_mail, { ok: true });
    assert.match(data.install_command, /^printf '%s' 'qfs_[0-9a-f]+' \| bash muse-side\/install\.sh --account 'acct-new' --queue-secret-stdin --worker-url 'https:\/\/tg-wake-v29\.example\.test'$/);
    assert.ok(data.install_command.includes(data.queue_fetch_secret));
    assert.equal(mock.emails.length, 1);
    assert.equal(mock.emails[0].subject, "[验证] muse-tg-wake 账号已创建");
    assert.deepEqual(mock.emails[0].to, ["muse-new@example.test"]);
    assert.equal(mock.emails[0].authorization, `Bearer ${NEW_KEY}`);
  });
});

test("v2.9 verification mail failure does not roll back created account", async () => {
  const world = createV29World();
  const mock = createCfMock(world, { failVerificationMail: true });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        body: {
          account_id: "acct-new",
          wake_from: "wake-new@example.test",
          wake_to: "muse-new@example.test",
          mail_channel: "resend",
          allowed_user_id: "333333333",
          allowed_chat_ids: "-1003333333333",
          bot_token: NEW_BOT,
          resend_api_key: NEW_KEY,
          enabled: true,
        },
      }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.equal(data.ok, true);
    assert.equal(data.verification_mail.ok, false);
    assert.equal(data.verification_mail.error, "resend_http_500");
    assert.ok(data.verification_mail_hint);
    assert.ok(entryOf(mock.accountsJson, "acct-new"), "account should remain created");
    assert.equal(mock.calls.filter((call) => call.kind === "secret_put").length >= 5, true);
    assert.equal(mock.calls.filter((call) => call.kind === "settings_patch").length >= 1, true);
    assert.equal(mock.calls.filter((call) => call.kind === "setWebhook").length, 1);
  });
});

test("v2.9 admin page exposes defaults/optional labels/copy button without secret leak", async () => {
  const world = createV29World();
  world.env.DEFAULT_RESEND_API_KEY = "must-not-appear-placeholder-v29";
  const response = await worker.fetch(adminRequest("/admin"), world.env);
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const marker of [
    "defaults-form",
    "全局默认",
    "可选，留空用全局默认",
    "建议 account_id",
    "复制安装命令",
    "DEFAULT_WAKE_FROM",
  ]) {
    assert.equal(html.includes(marker), true, `missing ${marker}`);
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new Function(script);
  for (const value of [DEFAULT_KEY, NEW_KEY, "must-not-appear-placeholder-v29"]) {
    assert.equal(html.includes(value), false, `leaked ${value}`);
  }
  assert.equal(VERSION, "3.12.1");
});
