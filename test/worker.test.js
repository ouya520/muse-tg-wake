import test from "node:test";
import assert from "node:assert/strict";

import worker, { constantTimeEqual } from "../src/index.js";
import { VERSION } from "../src/config.js";
import {
  BOT_TOKEN,
  FROM_EMAIL,
  GROUP_CHAT_ID,
  PRIVATE_CHAT_ID,
  RESEND_KEY,
  SECRET,
  T0,
  TO_EMAIL,
  USER_ID,
  advance,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  sendWebhook,
  webhookRequest,
} from "./helpers.js";

test("GET /health returns version and static status without leaking config values", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });
  const response = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/health", { method: "GET" }),
    harness.env,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "muse-tg-wake");
  assert.equal(body.version, VERSION);
  assert.equal(body.status, "ok");
  assert.equal(body.mode, "telegram-webhook-wake-relay");
  assert.equal(body.accounts.enabled, 1);
  assert.equal(body.accounts.total, 1);
  assert.deepEqual(body.accounts.items, [{ account_id: "acct-a", enabled: true }]);

  const serialized = JSON.stringify(body);
  for (const secretValue of [
    SECRET,
    String(USER_ID),
    String(PRIVATE_CHAT_ID),
    String(GROUP_CHAT_ID),
    FROM_EMAIL,
    TO_EMAIL,
    RESEND_KEY,
    BOT_TOKEN,
  ]) {
    assert.equal(serialized.includes(secretValue), false);
  }
});

test("webhook secret mismatch or missing header returns 401 and never calls DO", async () => {
  const harness = createHarness();
  const update = makeMessageUpdate({ update_id: 1, message_id: 1, text: "hello" });

  const wrong = await sendWebhook(harness, update, { secret: "wrong-secret-placeholder" });
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.body.ok, false);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.namespace.lastId, undefined);
  assert.equal(harness.storage.alarm, null);

  const missing = await sendWebhook(harness, update, { secret: null });
  assert.equal(missing.response.status, 401);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.namespace.lastId, undefined);
});

test("webhook fails closed with 401 when TG_WEBHOOK_SECRET is not configured", async () => {
  const harness = createHarness({ env: { TG_WEBHOOK_SECRET: undefined } });
  const result = await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2, message_id: 1, text: "hello" }),
    { secret: "anything" },
  );
  assert.equal(result.response.status, 401);
  assert.equal(harness.storage.puts, 0);
});

test("constantTimeEqual compares strings correctly", async () => {
  assert.equal(await constantTimeEqual("secret-placeholder", "secret-placeholder"), true);
  assert.equal(await constantTimeEqual("secret-placeholder", "secret-placeholdex"), false);
  assert.equal(await constantTimeEqual("short", "a-much-longer-value"), false);
  assert.equal(await constantTimeEqual("", "non-empty"), false);
});

test("valid secret forwards update to DO, returns 200, and sends after debounce", async () => {
  const harness = createHarness();
  const update = makeMessageUpdate({ update_id: 10, message_id: 42, text: "hello via webhook" });
  const result = await sendWebhook(harness, update);
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { ok: true });
  assert.equal(harness.namespace.lastName, "muse-tg-wake:account:acct-a");
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /hello via webhook/);
  assert.match(emails[0].text, /message_id: 42/);
});

test("malformed JSON or missing update_id returns 400 and writes nothing", async () => {
  const harness = createHarness();

  const badJson = await worker.fetch(
    webhookRequest(null, { rawBody: "{not-json" }),
    harness.env,
  );
  assert.equal(badJson.status, 400);

  const missingId = await sendWebhook(harness, { message: { message_id: 1 } });
  assert.equal(missingId.response.status, 400);

  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
});

test("edited_message and non message/callback updates are ignored with 200 and no storage", async () => {
  const harness = createHarness();

  const edited = await sendWebhook(harness, {
    update_id: 20,
    edited_message: {
      message_id: 1,
      from: { id: USER_ID },
      chat: { id: PRIVATE_CHAT_ID, type: "private" },
      date: 1767225600,
      text: "edited text",
    },
  });
  assert.equal(edited.response.status, 200);

  const pollUpdate = await sendWebhook(harness, {
    update_id: 21,
    poll: { id: "poll-placeholder" },
  });
  assert.equal(pollUpdate.response.status, 200);

  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.storage.alarm, null);
});

test("routing: method and path guards, no getUpdates endpoint", async () => {
  const harness = createHarness();

  const getWebhook = await worker.fetch(
    webhookRequest(null, { method: "GET", path: "/webhook/acct-a" }),
    harness.env,
  );
  assert.equal(getWebhook.status, 405);
  assert.equal(getWebhook.headers.get("allow"), "POST");

  const postHealth = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/health", { method: "POST" }),
    harness.env,
  );
  assert.equal(postHealth.status, 405);

  const unknown = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/getUpdates", { method: "GET" }),
    harness.env,
  );
  assert.equal(unknown.status, 404);
});

test("DO rejects invalid internal requests", async () => {
  const harness = createHarness();
  const response = await harness.coordinator.fetch(
    new Request("https://wake-do.internal/ingest", { method: "GET" }),
  );
  assert.equal(response.status, 404);
  assert.equal(harness.storage.puts, 0);
});

test("DO rejects missing or mismatched account header to prevent cross-account writes", async () => {
  const harness = createHarness();
  const update = makeMessageUpdate({ update_id: 30, message_id: 1, text: "isolation-check" });

  const missing = await harness.coordinator.fetch(
    new Request("https://wake-do.internal/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    }),
  );
  assert.equal(missing.status, 400);

  const mismatch = await harness.coordinator.fetch(
    new Request("https://wake-do.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-muse-account-id": "acct-b",
      },
      body: JSON.stringify(update),
    }),
  );
  assert.equal(mismatch.status, 409);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
});
