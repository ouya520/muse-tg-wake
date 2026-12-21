import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { IDENTIFY_TTL_MS } from "../src/config.js";
import { T0, createWorld, readState } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v30";
const BOT_TOKEN = "bot-token-placeholder-v30";
const BOT_USERNAME = "wake_v30_bot";
const BOT_ID = 987654321;
const USER_ID = "123456789";
const CHAT_ID = "-1009876543210";
const WEBHOOK_SECRET_A = "webhook-secret-placeholder-a-v30";
const ORIGINAL_URL = "https://tg-wake-v30.example.test/webhook/acct-a";

function createV30World() {
  const world = createWorld(
    [
      {
        account_id: "acct-a",
        wake_from: "wake-a@example.test",
        wake_to: "muse-a@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: WEBHOOK_SECRET_A,
        bot_token: BOT_TOKEN,
        allowed_user_id: USER_ID,
        allowed_chat_ids: CHAT_ID,
        resend_api_key: "resend-key-placeholder-a-v30",
      },
    ],
    { start: T0 },
  );
  world.env.ADMIN_SECRET = ADMIN_SECRET;
  world.env.PUBLIC_BASE_URL = "https://tg-wake-v30.example.test";
  return world;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createTelegramMock(options = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/getMe")) {
      calls.push({ kind: "getMe" });
      if (options.failGetMe) return jsonResponse({ ok: false }, 401);
      return jsonResponse({
        ok: true,
        result: { id: BOT_ID, username: BOT_USERNAME, first_name: "Wake Bot" },
      });
    }
    if (target.includes("/getWebhookInfo")) {
      calls.push({ kind: "getWebhookInfo" });
      if (options.failGetWebhookInfo) {
        throw new Error("unexpected fetch target");
      }
      return jsonResponse({
        ok: true,
        result: {
          url: options.originalUrl === undefined ? ORIGINAL_URL : options.originalUrl,
          allowed_updates: ["message", "callback_query"],
        },
      });
    }
    if (target.includes("/setWebhook")) {
      const body = JSON.parse(init.body);
      calls.push({
        kind: "setWebhook",
        url: body.url,
        secret_token: body.secret_token,
        allowed_updates: body.allowed_updates,
      });
      if (options.failSetWebhook) return jsonResponse({ ok: false }, 400);
      return jsonResponse({ ok: true, result: true });
    }
    if (target.includes("/deleteWebhook")) {
      calls.push({ kind: "deleteWebhook" });
      return jsonResponse({ ok: true, result: true });
    }
    throw new Error(`unexpected fetch target: ${target}`);
  };
  return { fetchImpl, calls };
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

function identifyWebhookRequest(code, { secret, userId = USER_ID, chatId = CHAT_ID } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (secret !== undefined) headers.set("X-Telegram-Bot-Api-Secret-Token", secret);
  const update = {
    update_id: 7001,
    message: {
      message_id: 1,
      from: { id: Number(userId), is_bot: false, first_name: "Owner" },
      chat: { id: Number(chatId), type: "private" },
      date: 1767225600,
      text: `/start ${code}`,
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  };
  return new Request(`https://muse-tg-wake.example.test/identify-webhook/${encodeURIComponent(code)}`, {
    method: "POST",
    headers,
    body: JSON.stringify(update),
  });
}

async function createIdentify(world, mock) {
  const response = await worker.fetch(
    adminRequest("/admin/identify", {
      method: "POST",
      body: { account_id: "acct-a", bot_token: BOT_TOKEN },
    }),
    world.env,
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

function tempSecret(mock) {
  const call = mock.calls.find(
    (item) => item.kind === "setWebhook" && item.url.includes("/identify-webhook/"),
  );
  assert.ok(call, "temporary identify webhook was not set");
  return call.secret_token;
}

test("v3.0 identify sets temporary webhook with random secret and warns about original webhook", async () => {
  const world = createV30World();
  const mock = createTelegramMock();
  await withFetch(mock.fetchImpl, async () => {
    const data = await createIdentify(world, mock);
    assert.equal(data.temporary_webhook, true);
    assert.equal(data.original_webhook_url, ORIGINAL_URL);
    assert.match(data.warning, /临时接管/);
    assert.match(data.identify_webhook_url, new RegExp(`/identify-webhook/${data.code}$`));
    assert.ok(data.code.startsWith("acct-a-id_"));
    assert.match(data.code, /^[A-Za-z0-9_-]+$/);

    const infoCall = mock.calls.find((call) => call.kind === "getWebhookInfo");
    assert.ok(infoCall, "getWebhookInfo must run before overwriting");
    const tempCall = mock.calls.find(
      (call) => call.kind === "setWebhook" && call.url.includes("/identify-webhook/"),
    );
    assert.ok(tempCall);
    assert.match(tempCall.secret_token, /^idw_[0-9a-f]{36}$/);
    const body = JSON.stringify(data);
    assert.equal(body.includes(BOT_TOKEN), false);
    assert.equal(body.includes(tempCall.secret_token), false);
  });
});

test("v3.0 identify-webhook rejects missing or wrong secret header", async () => {
  const world = createV30World();
  const mock = createTelegramMock();
  let data;
  await withFetch(mock.fetchImpl, async () => {
    data = await createIdentify(world, mock);
  });
  const missing = await worker.fetch(
    identifyWebhookRequest(data.code),
    world.env,
  );
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error, "unauthorized");

  const wrong = await worker.fetch(
    identifyWebhookRequest(data.code, { secret: "wrong-secret-placeholder" }),
    world.env,
  );
  assert.equal(wrong.status, 401);

  const state = await readState(world.get("acct-a"));
  const record = state.identify_codes.find((item) => item.code === data.code);
  assert.ok(record);
  assert.equal(record.claimed, null);
});

test("v3.0 capturing /start restores original webhook and admin poll still backfills ids", async () => {
  const world = createV30World();
  const mock = createTelegramMock();
  let data;
  await withFetch(mock.fetchImpl, async () => {
    data = await createIdentify(world, mock);
  });
  const secret = tempSecret(mock);

  let captured;
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      identifyWebhookRequest(data.code, { secret }),
      world.env,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    captured = JSON.parse(text);
  });
  assert.equal(captured.ok, true);
  assert.equal(captured.claimed, true);
  assert.equal(captured.user_id, USER_ID);
  assert.equal(captured.chat_id, CHAT_ID);
  assert.equal(captured.restored, true);

  const restoreCalls = mock.calls.filter(
    (call) => call.kind === "setWebhook" && call.url === ORIGINAL_URL,
  );
  assert.equal(restoreCalls.length, 1);
  assert.equal(restoreCalls[0].secret_token, WEBHOOK_SECRET_A);
  assert.deepEqual(restoreCalls[0].allowed_updates, ["message", "callback_query"]);

  const polled = await worker.fetch(
    adminRequest(`/admin/identify/${data.code}`),
    world.env,
  );
  assert.equal(polled.status, 200);
  const polledData = await polled.json();
  assert.equal(polledData.user_id, USER_ID);
  assert.equal(polledData.chat_id, CHAT_ID);
  assert.equal(polledData.account_id, "acct-a");

  const state = await readState(world.get("acct-a"));
  assert.equal(state.identify_codes.some((item) => item.code === data.code), false);
});

test("v3.0 reused identify code is rejected and does not restore twice", async () => {
  const world = createV30World();
  const mock = createTelegramMock();
  let data;
  await withFetch(mock.fetchImpl, async () => {
    data = await createIdentify(world, mock);
  });
  const secret = tempSecret(mock);
  await withFetch(mock.fetchImpl, async () => {
    await worker.fetch(identifyWebhookRequest(data.code, { secret }), world.env);
  });
  const before = mock.calls.filter(
    (call) => call.kind === "setWebhook" && call.url === ORIGINAL_URL,
  ).length;

  const again = await worker.fetch(
    identifyWebhookRequest(data.code, { secret }),
    world.env,
  );
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, "already_claimed");
  const after = mock.calls.filter(
    (call) => call.kind === "setWebhook" && call.url === ORIGINAL_URL,
  ).length;
  assert.equal(after, before);
});

test("v3.0 expired identify code is rejected and restores original webhook", async () => {
  const world = createV30World();
  const mock = createTelegramMock();
  let data;
  await withFetch(mock.fetchImpl, async () => {
    data = await createIdentify(world, mock);
  });
  const secret = tempSecret(mock);
  world.get("acct-a").clock.advance(IDENTIFY_TTL_MS + 1);

  let expired;
  await withFetch(mock.fetchImpl, async () => {
    expired = await worker.fetch(
      identifyWebhookRequest(data.code, { secret }),
      world.env,
    );
  });
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).error, "expired");
  const restoreCalls = mock.calls.filter(
    (call) => call.kind === "setWebhook" && call.url === ORIGINAL_URL,
  );
  assert.equal(restoreCalls.length, 1);

  // 管理页轮询过期响应保持原有形状，且不会重复恢复。
  const polled = await worker.fetch(
    adminRequest(`/admin/identify/${data.code}`),
    world.env,
  );
  assert.equal(polled.status, 410);
  assert.deepEqual(await polled.json(), { ok: false, error: "expired" });
  const after = mock.calls.filter(
    (call) => call.kind === "setWebhook" && call.url === ORIGINAL_URL,
  ).length;
  assert.equal(after, 1);
});

test("v3.0 missing original webhook is cleaned up via deleteWebhook after capture", async () => {
  const world = createV30World();
  const mock = createTelegramMock({ originalUrl: "" });
  let data;
  await withFetch(mock.fetchImpl, async () => {
    data = await createIdentify(world, mock);
  });
  const secret = tempSecret(mock);
  assert.equal(data.original_webhook_url, null);
  assert.equal(data.warning, null);

  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      identifyWebhookRequest(data.code, { secret }),
      world.env,
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).restored, true);
  });
  assert.equal(mock.calls.filter((call) => call.kind === "deleteWebhook").length, 1);
});

test("v3.0 identify fails closed when getWebhookInfo or setWebhook fails", async () => {
  const world1 = createV30World();
  const mock1 = createTelegramMock({ failGetWebhookInfo: true });
  await withFetch(mock1.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        body: { account_id: "acct-a", bot_token: BOT_TOKEN },
      }),
      world1.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.failed_step, "getWebhookInfo");
    assert.equal(mock1.calls.some((call) => call.kind === "setWebhook"), false);
  });

  const world2 = createV30World();
  const mock2 = createTelegramMock({ failSetWebhook: true });
  await withFetch(mock2.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        body: { account_id: "acct-a", bot_token: BOT_TOKEN },
      }),
      world2.env,
    );
    assert.equal(response.status, 502);
    assert.equal((await response.json()).failed_step, "setWebhook");
    const state = await readState(world2.get("acct-a"));
    assert.equal((state?.identify_codes || []).length, 0);
  });
});

test("v3.0 admin page warns about temporary webhook takeover", async () => {
  const world = createV30World();
  const response = await worker.fetch(adminRequest("/admin"), world.env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /临时接管该 Bot 的 Webhook/);
  assert.match(html, /自动恢复原地址/);
  assert.equal(html.includes(BOT_TOKEN), false);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new Function(script);
});
