import test from "node:test";
import assert from "node:assert/strict";

import { BODY_CHAR_LIMIT } from "../src/config.js";
import { buildBatches, resolveMailChannel } from "../src/mail.js";
import { parseUpdate } from "../src/telegram.js";
import {
  ACCOUNT_A,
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
  createEmailBindingMock,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

const ALLOWED = {
  allowedUserId: String(USER_ID),
  allowedChatIds: new Set([String(PRIVATE_CHAT_ID), String(GROUP_CHAT_ID)]),
};

function eventFrom(update) {
  const parsed = parseUpdate(update, { ...ALLOWED, receivedAt: T0 });
  assert.equal(parsed.status, "ok");
  return parsed.event;
}

test("single overlong message is truncated so body <= 6000 chars and message_id is preserved", () => {
  const event = eventFrom(
    makeMessageUpdate({
      update_id: 801,
      message_id: 77,
      text: "A".repeat(9000),
    }),
  );
  const batches = buildBatches([event], { accountId: ACCOUNT_A, now: T0 });
  assert.equal(batches.length, 1);
  const batch = batches[0];
  assert.ok(batch.text.length <= BODY_CHAR_LIMIT);
  assert.equal(batch.text.length <= 6000, true);
  assert.match(batch.text, /message_id: 77/);
  assert.match(batch.text, /内容已截断，原文 9000 字符/);
  assert.deepEqual(batch.message_ids, [77]);
  assert.match(batch.text, /BATCH_PART: 1\/1/);
  assert.equal(
    batch.subject,
    `[TG唤醒][需回复][BRIDGE][acct-a] 1条 ${new Date(T0).toISOString()} ${batch.batch_id}`,
  );
  assert.match(batch.text, /ACCOUNT_ID: acct-a/);
  assert.match(batch.text, /ROUTE_ACCOUNT_ID: acct-a/);
});

test("over-limit batch is split into multiple labeled parts with every message_id kept", () => {
  const events = [];
  for (let i = 0; i < 6; i += 1) {
    events.push(
      eventFrom(
        makeMessageUpdate({
          update_id: 810 + i,
          message_id: 101 + i,
          text: `${String.fromCharCode(65 + i).repeat(1800)}-end-${i}`,
        }),
      ),
    );
  }

  const batches = buildBatches(events, { accountId: ACCOUNT_A, now: T0 });
  assert.ok(batches.length >= 2, `expected split, got ${batches.length} part(s)`);
  const total = batches.length;
  const ids = new Set();

  let totalMessages = 0;
  for (let i = 0; i < total; i += 1) {
    const batch = batches[i];
    assert.ok(batch.text.length <= 6000, `part ${i + 1} body length ${batch.text.length}`);
    assert.match(batch.text, new RegExp(`BATCH_PART: ${i + 1}/${total}`));
    assert.match(batch.text, new RegExp(`BATCH_ID: ${batch.batch_id}`));
    assert.equal(batch.part, i + 1);
    assert.equal(batch.total, total);
    assert.equal(batch.subject.startsWith("[TG唤醒][需回复][BRIDGE][acct-a] "), true);
    assert.equal(batch.subject.includes(batch.batch_id), true);
    assert.equal(batch.subject.includes(new Date(T0).toISOString()), true);
    assert.equal(batch.text.includes("内容已截断"), false);
    ids.add(batch.batch_id);
    totalMessages += batch.message_ids.length;
    for (const messageId of batch.message_ids) {
      assert.match(batch.text, new RegExp(`message_id: ${messageId}`));
    }
  }

  assert.equal(ids.size, total, "each part has a unique batch_id");
  assert.equal(totalMessages, 6);
  const combined = batches.map((batch) => batch.text).join("\n");
  for (let i = 0; i < 6; i += 1) {
    assert.match(combined, new RegExp(`message_id: ${101 + i}`));
    assert.match(combined, new RegExp(`-end-${i}`));
  }
});

test("batch_id is unique even for batches built at the same millisecond", () => {
  const events = [1, 2, 3].map((n) =>
    eventFrom(
      makeMessageUpdate({
        update_id: 830 + n,
        message_id: 200 + n,
        text: `unique-batch-check-${n}`,
      }),
    ),
  );

  const first = buildBatches(events, { accountId: ACCOUNT_A, now: T0 });
  const second = buildBatches(events, { accountId: ACCOUNT_A, now: T0 });
  const allIds = [...first, ...second].map((batch) => batch.batch_id);
  assert.equal(new Set(allIds).size, allIds.length);
  for (const id of allIds) {
    assert.match(id, /^tgw_acct-a_[a-z0-9]+_[a-f0-9]{12}_p\d+of\d+$/);
  }
});

test("Resend is the default channel; request carries Idempotency-Key=batch_id and plain-text wake body", async () => {
  const harness = createHarness({
    env: { MAIL_CHANNEL: undefined, TG_BOT_TOKEN: BOT_TOKEN },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 840,
      message_id: 91,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      text: "hello\nworld",
      date: 1767225600,
    }),
  );
  await advance(harness, T0 + 9000);

  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  const call = harness.fetchMock.resendCalls[0];
  assert.equal(call.url, "https://api.resend.com/emails");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, `Bearer ${RESEND_KEY}`);
  assert.equal(call.headers["Content-Type"], "application/json");

  const { subject, text, from, to } = call.body;
  assert.equal(from, FROM_EMAIL);
  assert.deepEqual(to, [TO_EMAIL]);
  assert.ok(text.length <= 6000);

  const batchId = /BATCH_ID: ([^\n]+)/.exec(text)[1];
  assert.equal(call.headers["Idempotency-Key"], batchId);
  assert.equal(
    subject,
    `[TG唤醒][需回复][BRIDGE][acct-a] 1条 ${new Date(T0 + 9000).toISOString()} ${batchId}`,
  );
  assert.match(text, /ACCOUNT_ID: acct-a/);
  assert.match(text, /ROUTE_ACCOUNT_ID: acct-a/);

  assert.match(text, /MESSAGE_COUNT: 1/);
  assert.match(text, /BATCH_PART: 1\/1/);
  assert.match(text, /STOP_FLAG: false/);
  assert.match(text, /chat_id: -1009876543210/);
  assert.match(text, /chat_type: 群 \(supergroup\)/);
  assert.match(text, /message_id: 91/);
  assert.match(text, /source_type: typed_text/);
  assert.match(text, /trust: trusted/);
  assert.match(text, /message_type: text/);
  assert.match(text, /is_forwarded: false/);
  assert.match(text, /is_command: false/);
  assert.match(text, /media_type: -/);
  assert.match(text, /sent_at: 2026-01-01T00:00:00\.000Z \(unix 1767225600\)/);
  assert.match(text, /-----BEGIN_ORIGINAL_TEXT [^\n]+-----/);
  assert.match(text, /-----END_ORIGINAL_TEXT [^\n]+-----/);
  assert.match(text, /hello\nworld/);
  assert.match(text, /===== END WAKE =====/);

  for (const secretValue of [RESEND_KEY, SECRET, BOT_TOKEN]) {
    assert.equal(text.includes(secretValue), false);
    assert.equal(subject.includes(secretValue), false);
  }

  const state = await readState(harness);
  const serialized = JSON.stringify(state);
  for (const secretValue of [RESEND_KEY, SECRET, BOT_TOKEN]) {
    assert.equal(serialized.includes(secretValue), false);
  }
});

test("send_email channel uses Cloudflare binding and does not require RESEND_API_KEY", async () => {
  const binding = createEmailBindingMock();
  const harness = createHarness({
    env: {
      MAIL_CHANNEL: "send_email",
      WAKE_EMAIL: binding,
      RESEND_API_KEY: undefined,
      TG_BOT_TOKEN: undefined,
    },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 850, message_id: 92, text: "via-binding" }),
  );
  await advance(harness, T0 + 9000);

  assert.equal(harness.fetchMock.resendCalls.length, 0);
  assert.equal(binding.calls.length, 1);
  const message = binding.calls[0];
  assert.equal(message.from, FROM_EMAIL);
  assert.equal(message.to, TO_EMAIL);
  assert.match(message.subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);
  assert.match(message.text, /via-binding/);
  assert.match(message.text, /BATCH_ID: tgw_acct-a_/);
  assert.ok(message.text.length <= 6000);
});

test("resolveMailChannel defaults to resend, accepts send_email, rejects unknown channels", () => {
  assert.equal(resolveMailChannel({}), "resend");
  assert.equal(resolveMailChannel({ MAIL_CHANNEL: "" }), "resend");
  assert.equal(resolveMailChannel({ MAIL_CHANNEL: "resend" }), "resend");
  assert.equal(resolveMailChannel({ MAIL_CHANNEL: "send_email" }), "send_email");
  assert.throws(() => resolveMailChannel({ MAIL_CHANNEL: "smtp" }), /unsupported_mail_channel/);
});

test("max-length account_id still fits the 6000-char body limit and stays in subject/body/batch_id", () => {
  const longAccountId = "a".repeat(24);
  const events = [];
  for (let i = 0; i < 4; i += 1) {
    events.push(
      eventFrom(
        makeMessageUpdate({
          update_id: 860 + i,
          message_id: 400 + i,
          text: `${"D".repeat(1500)}-long-account-${i}`,
        }),
      ),
    );
  }
  const batches = buildBatches(events, { accountId: longAccountId, now: T0 });
  assert.ok(batches.length >= 1);
  for (const batch of batches) {
    assert.ok(batch.text.length <= 6000);
    assert.match(batch.text, new RegExp(`ACCOUNT_ID: ${longAccountId}`));
    assert.equal(batch.subject.startsWith(`[TG唤醒][需回复][BRIDGE][${longAccountId}] `), true);
    assert.equal(batch.batch_id.startsWith(`tgw_${longAccountId}_`), true);
    assert.ok(batch.batch_id.length <= 72);
  }
});
