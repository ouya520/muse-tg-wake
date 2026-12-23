import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { IDENTIFY_TTL_MS, VERSION } from "../src/config.js";
import {
  ACCOUNT_A,
  T0,
  createWorld,
  readState,
  webhookRequest,
} from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v27";
const WEBHOOK_SECRET = "webhook-secret-placeholder-v27";
const BOT_TOKEN = "bot-token-placeholder-v27";
const RESEND_KEY = "resend-key-placeholder-v27";
const QUEUE_SECRET = "queue-secret-placeholder-v27";
const USER_ID = "123456789";
const CHAT_ID = "-1009876543210";
const BOT_USERNAME = "wake_test_bot";
const BOT_ID = 987654321;

function createIdentifyWorld(options = {}) {
  const world = createWorld(
    [
      {
        account_id: ACCOUNT_A,
        wake_from: "wake-v27@example.test",
        wake_to: "muse-v27@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: WEBHOOK_SECRET,
        allowed_user_id: USER_ID,
        allowed_chat_ids: CHAT_ID,
        bot_token: BOT_TOKEN,
        resend_api_key: RESEND_KEY,
        queue_fetch_secret: QUEUE_SECRET,
      },
    ],
    { start: T0 },
  );
  if (!options.noAdminSecret) world.env.ADMIN_SECRET = ADMIN_SECRET;
  return world;
}

function adminRequest(pathname, { method = "GET", adminSecret, body } = {}) {
  const headers = new Headers();
  if (adminSecret !== undefined) headers.set("X-Admin-Secret", adminSecret);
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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createTelegramFetchMock(options = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/getMe")) {
      calls.push({ kind: "getMe", url: target, method: init.method });
      if (options.failGetMe) {
        return jsonResponse({ ok: false, description: "Unauthorized" }, 401);
      }
      return jsonResponse({
        ok: true,
        result: { id: BOT_ID, username: BOT_USERNAME, first_name: "Wake Bot" },
      });
    }
    if (target.includes("/sendMessage")) {
      const body = JSON.parse(init.body);
      calls.push({ kind: "sendMessage", body });
      if (options.failSendMessage) {
        return jsonResponse({ ok: false, description: "Bad Request" }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    }
    if (target.includes("api.resend.com/emails")) {
      const body = JSON.parse(init.body);
      calls.push({ kind: "resend", body, headers: init.headers || {} });
      if (options.failMail) {
        return jsonResponse({ message: "mock failure" }, 500);
      }
      return jsonResponse({ id: "email-v27" });
    }
    if (target.includes("/getWebhookInfo")) {
      calls.push({ kind: "getWebhookInfo", url: target });
      return jsonResponse({ ok: true, result: { url: "", allowed_updates: [] } });
    }
    if (target.includes("/setWebhook") || target.includes("/deleteWebhook")) {
      calls.push({ kind: target.includes("/setWebhook") ? "setWebhook" : "deleteWebhook", url: target });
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

async function createCode(world, mock) {
  let code = null;
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: { account_id: ACCOUNT_A, bot_token: BOT_TOKEN },
      }),
      world.env,
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    code = data.code;
  });
  return code;
}

async function postStart(world, code, { userId = USER_ID, chatId = CHAT_ID, updateId = 1 } = {}) {
  const update = {
    update_id: updateId,
    message: {
      message_id: 1,
      from: { id: Number(userId), is_bot: false, first_name: "Owner" },
      chat: { id: Number(chatId), type: "private" },
      date: 1767225600,
      text: `/start ${code}`,
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  };
  return worker.fetch(
    webhookRequest(update, { secret: WEBHOOK_SECRET, path: `/webhook/${ACCOUNT_A}` }),
    world.env,
  );
}

test("identify endpoints reject missing credentials before calling Telegram", async () => {
  const world = createIdentifyWorld();
  const mock = createTelegramFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const post = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        body: { account_id: ACCOUNT_A, bot_token: BOT_TOKEN },
      }),
      world.env,
    );
    assert.equal(post.status, 401);
    assert.deepEqual(await post.json(), { ok: false, error: "unauthorized" });

    const get = await worker.fetch(
      adminRequest(`/admin/identify/${ACCOUNT_A}-id_abcdef`, { adminSecret: "wrong" }),
      world.env,
    );
    assert.equal(get.status, 401);
    assert.deepEqual(await get.json(), { ok: false, error: "unauthorized" });
  });
  assert.equal(mock.calls.length, 0, "no Telegram call without auth");
});

test("getMe verification produces unguessable code and t.me deep link; failures do not leak token", async () => {
  const world = createIdentifyWorld();
  const mock = createTelegramFetchMock();

  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: { account_id: ACCOUNT_A, bot_token: BOT_TOKEN },
      }),
      world.env,
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(VERSION, "3.12.0");
    assert.match(data.code, /^acct-a-id_[0-9a-f]{36}$/);
    // v3.1：识别码必须只含 Telegram /start 深链允许的字符（点号会被丢弃）。
    assert.match(data.code, /^[A-Za-z0-9_-]+$/);
    assert.equal(data.code.includes("."), false);
    assert.deepEqual(data.bot, {
      id: BOT_ID,
      username: BOT_USERNAME,
      first_name: "Wake Bot",
    });
    assert.equal(
      data.deep_link,
      `https://t.me/${BOT_USERNAME}?start=${encodeURIComponent(data.code)}`,
    );
    assert.equal(data.poll_url, `/admin/identify/${data.code}`);
    assert.ok(!JSON.stringify(data).includes(BOT_TOKEN));

    const pending = await worker.fetch(
      adminRequest(data.poll_url, { adminSecret: ADMIN_SECRET }),
      world.env,
    );
    assert.equal(pending.status, 202);
    assert.deepEqual(await pending.json(), { ok: false, error: "pending" });
  });
  assert.equal(mock.calls.filter((call) => call.kind === "getMe").length, 1);

  const badWorld = createIdentifyWorld();
  const badMock = createTelegramFetchMock({ failGetMe: true });
  await withFetch(badMock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/identify", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: { account_id: ACCOUNT_A, bot_token: BOT_TOKEN },
      }),
      badWorld.env,
    );
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.error, "bot_verification_failed");
    assert.equal(data.detail.error, "getme_failed");
    assert.ok(!JSON.stringify(data).includes(BOT_TOKEN));
  });
});

test("identify code expires after 10 minutes", async () => {
  const world = createIdentifyWorld();
  const code = await createCode(world, createTelegramFetchMock());
  const view = world.get(ACCOUNT_A);
  view.clock.advance(IDENTIFY_TTL_MS + 1);

  const response = await worker.fetch(
    adminRequest(`/admin/identify/${code}`, { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(response.status, 410);
  assert.deepEqual(await response.json(), { ok: false, error: "expired" });
});

test("deep link /start backfills ids once; code is single-use and strangers are still dropped", async () => {
  const world = createIdentifyWorld();
  const code = await createCode(world, createTelegramFetchMock());

  const first = await postStart(world, code, { userId: USER_ID, chatId: CHAT_ID, updateId: 10 });
  assert.equal(first.status, 200);
  const second = await postStart(world, code, { userId: "999999999", chatId: "-1002222222222", updateId: 11 });
  assert.equal(second.status, 200);

  const polled = await worker.fetch(
    adminRequest(`/admin/identify/${code}`, { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(polled.status, 200);
  const data = await polled.json();
  assert.equal(data.account_id, ACCOUNT_A);
  assert.equal(data.user_id, USER_ID);
  assert.equal(data.chat_id, CHAT_ID);
  assert.equal(data.bot.username, BOT_USERNAME);

  const again = await worker.fetch(
    adminRequest(`/admin/identify/${code}`, { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(again.status, 404);
  assert.deepEqual(await again.json(), { ok: false, error: "not_found" });

  // 未带码的陌生消息仍走正常门控被丢弃，不写 seen、不产生识别记录。
  const stranger = {
    update_id: 12,
    message: {
      message_id: 2,
      from: { id: 555555555, is_bot: false, first_name: "Stranger" },
      chat: { id: 555555555, type: "private" },
      date: 1767225600,
      text: "普通消息",
    },
  };
  const dropped = await worker.fetch(
    webhookRequest(stranger, { secret: WEBHOOK_SECRET, path: `/webhook/${ACCOUNT_A}` }),
    world.env,
  );
  assert.equal(dropped.status, 200);
  const state = await readState(world.get(ACCOUNT_A));
  assert.equal(state.seen.length, 0);
  assert.equal(state.identify_codes.length, 0);
});

test("account test endpoint sends a [测试] mail and a Telegram test message on success", async () => {
  const world = createIdentifyWorld();
  const mock = createTelegramFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest(`/admin/accounts/${ACCOUNT_A}/test`, {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: {},
      }),
      world.env,
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.steps.mail.ok, true);
    assert.equal(data.steps.telegram.ok, true);
    assert.ok(!JSON.stringify(data).includes(BOT_TOKEN));
    assert.ok(!JSON.stringify(data).includes(RESEND_KEY));

    const mail = mock.calls.find((call) => call.kind === "resend");
    assert.ok(mail, "test mail must be sent");
    assert.match(mail.body.subject, /\[测试\]/);
    assert.deepEqual(mail.body.to, ["muse-v27@example.test"]);
    const tg = mock.calls.find((call) => call.kind === "sendMessage");
    assert.equal(tg.body.chat_id, CHAT_ID);
    assert.match(tg.body.text, /测试/);
  });
});

test("account test endpoint reports each failing step without exposing secrets", async () => {
  const world = createIdentifyWorld();
  const mock = createTelegramFetchMock({ failMail: true, failSendMessage: true });
  await withFetch(mock.fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest(`/admin/accounts/${ACCOUNT_A}/test`, {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: {},
      }),
      world.env,
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, false);
    assert.equal(data.steps.mail.ok, false);
    assert.equal(typeof data.steps.mail.error, "string");
    assert.equal(data.steps.telegram.ok, false);
    assert.equal(data.steps.telegram.error, "send_message_failed");
    const serialized = JSON.stringify(data);
    assert.ok(!serialized.includes(BOT_TOKEN));
    assert.ok(!serialized.includes(RESEND_KEY));
  });
});
