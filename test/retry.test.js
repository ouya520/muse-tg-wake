import test from "node:test";
import assert from "node:assert/strict";

import {
  T0,
  advance,
  createFetchMock,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

test("mail failure retries with exponential backoff and stable Idempotency-Key until success", async () => {
  const fetchMock = createFetchMock({ resendPlan: ["fail"] });
  const harness = createHarness({
    fetchMock,
    env: {
      MAX_SEND_ATTEMPTS: "5",
      RETRY_BASE_MS: "5000",
      RETRY_MAX_MS: "300000",
    },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 901, message_id: 1, text: "retry-me" }),
  );

  await advance(harness, T0 + 9000);
  assert.equal(fetchMock.resendCalls.length, 1);
  assert.equal(fetchMock.resendCalls[0].succeeded, false);
  assert.equal(deliveredEmails(fetchMock).length, 0);

  let state = await readState(harness);
  assert.equal(state.outbox.length, 1);
  assert.equal(state.outbox[0].attempts, 1);
  assert.equal(state.outbox[0].last_error, "resend_http_500");
  assert.equal(state.outbox[0].next_attempt_at, T0 + 14000);
  assert.equal(harness.storage.alarm, T0 + 14000);

  await advance(harness, T0 + 13999);
  assert.equal(fetchMock.resendCalls.length, 1, "must wait for backoff");

  await advance(harness, T0 + 14000);
  assert.equal(fetchMock.resendCalls.length, 2);
  assert.equal(fetchMock.resendCalls[1].succeeded, true);
  const emails = deliveredEmails(fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /retry-me/);

  const key1 = fetchMock.resendCalls[0].headers["Idempotency-Key"];
  const key2 = fetchMock.resendCalls[1].headers["Idempotency-Key"];
  assert.equal(typeof key1, "string");
  assert.equal(key1, key2, "retry must reuse the same batch_id idempotency key");
  assert.equal(emails[0].subject.includes(key1), true);

  state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.dead_letters.length, 0);
  assert.equal(state.sent_batches.length, 1);
  assert.equal(state.sent_batches[0].batch_id, key1);
  assert.equal(state.cooldown_until, T0 + 14000 + 75000);
  assert.ok(harness.storage.alarm > T0, "v3.10 retention alarm scheduled");
});

test("retry cap: after MAX_SEND_ATTEMPTS the batch moves to dead_letters and stops retrying", async () => {
  const fetchMock = createFetchMock({ failAlways: true });
  const harness = createHarness({
    fetchMock,
    env: {
      MAX_SEND_ATTEMPTS: "3",
      RETRY_BASE_MS: "5000",
      RETRY_MAX_MS: "300000",
    },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 902, message_id: 2, text: "always-fails" }),
  );

  // attempt 1 at 9s -> retry at 14s (+5s)
  await advance(harness, T0 + 9000);
  let state = await readState(harness);
  assert.equal(state.outbox[0].attempts, 1);
  assert.equal(state.outbox[0].next_attempt_at, T0 + 14000);

  // attempt 2 at 14s -> retry at 24s (+10s)
  await advance(harness, T0 + 14000);
  state = await readState(harness);
  assert.equal(state.outbox[0].attempts, 2);
  assert.equal(state.outbox[0].next_attempt_at, T0 + 24000);

  // attempt 3 at 24s -> dead letter
  await advance(harness, T0 + 24000);
  assert.equal(fetchMock.resendCalls.length, 3);
  assert.equal(deliveredEmails(fetchMock).length, 0);

  state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.sent_batches.length, 0);
  assert.equal(state.dead_letters.length, 1);
  const dead = state.dead_letters[0];
  assert.equal(dead.attempts, 3);
  assert.equal(dead.error, "resend_http_500");
  assert.equal(dead.failed_at, T0 + 24000);
  assert.deepEqual(dead.message_ids, [2]);
  assert.match(dead.subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);
  assert.equal(dead.batch_id, fetchMock.resendCalls[0].headers["Idempotency-Key"]);
  assert.ok(harness.storage.alarm > T0, "v3.10 retention alarm scheduled");

  await advance(harness, T0 + 200000);
  assert.equal(fetchMock.resendCalls.length, 3, "no retries after dead letter");
});

test("split batch retry: a succeeded part is never re-sent; only the failed part is retried", async () => {
  // plan: call 1 success (part 1), call 2 fail (part 2), call 3 success (retry part 2)
  const fetchMock = createFetchMock({ resendPlan: [null, "fail"] });
  const harness = createHarness({
    fetchMock,
    env: {
      MAX_SEND_ATTEMPTS: "5",
      RETRY_BASE_MS: "5000",
      RETRY_MAX_MS: "300000",
    },
  });

  for (let i = 0; i < 4; i += 1) {
    await sendWebhook(
      harness,
      makeMessageUpdate({
        update_id: 910 + i,
        message_id: 201 + i,
        text: `${"C".repeat(1000)}-part-msg-${i}`,
      }),
    );
  }

  // 9s: part 1 succeeds, part 2 starts at 9.001s and fails.
  await advance(harness, T0 + 9000);
  assert.equal(fetchMock.resendCalls.length, 1);
  let state = await readState(harness);
  assert.equal(state.outbox.length + state.sent_batches.length >= 2, true);

  await advance(harness, T0 + 9001);
  assert.equal(fetchMock.resendCalls.length, 2);
  assert.equal(fetchMock.resendCalls[1].succeeded, false);
  state = await readState(harness);
  assert.equal(state.sent_batches.length, 1);
  assert.equal(state.outbox.length, 1);
  assert.equal(state.outbox[0].attempts, 1);
  assert.equal(state.outbox[0].next_attempt_at, T0 + 9001 + 5000);

  await advance(harness, T0 + 14000);
  assert.equal(fetchMock.resendCalls.length, 2, "must wait for part 2 backoff");

  await advance(harness, T0 + 14001);
  assert.equal(fetchMock.resendCalls.length, 3);
  assert.equal(fetchMock.resendCalls[2].succeeded, true);

  const delivered = deliveredEmails(fetchMock);
  assert.equal(delivered.length, 2);
  const deliveredKeys = fetchMock.resendCalls
    .filter((call) => call.succeeded)
    .map((call) => call.headers["Idempotency-Key"]);
  assert.equal(new Set(deliveredKeys).size, 2);
  assert.equal(fetchMock.resendCalls[1].headers["Idempotency-Key"], fetchMock.resendCalls[2].headers["Idempotency-Key"]);
  assert.notEqual(fetchMock.resendCalls[0].headers["Idempotency-Key"], fetchMock.resendCalls[2].headers["Idempotency-Key"]);

  // part 1 sent exactly once; part 2 attempted twice with same key and delivered once.
  const allKeys = fetchMock.resendCalls.map((call) => call.headers["Idempotency-Key"]);
  assert.equal(allKeys.filter((key) => key === deliveredKeys[0]).length, 1);
  assert.equal(allKeys.filter((key) => key === deliveredKeys[1]).length, 2);

  const combined = delivered.map((email) => email.text).join("\n");
  for (let i = 0; i < 4; i += 1) {
    assert.match(combined, new RegExp(`-part-msg-${i}`));
    assert.match(combined, new RegExp(`message_id: ${201 + i}`));
  }
  assert.match(delivered[0].text, /BATCH_PART: 1\/2/);
  assert.match(delivered[1].text, /BATCH_PART: 2\/2/);

  state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.sent_batches.length, 2);
  assert.equal(state.dead_letters.length, 0);
  assert.ok(harness.storage.alarm > T0, "v3.10 retention alarm scheduled");
});

test("missing send_email binding is recorded as a dead letter without leaking config", async () => {
  const harness = createHarness({
    env: {
      MAIL_CHANNEL: "send_email",
      WAKE_EMAIL: undefined,
      MAX_SEND_ATTEMPTS: "1",
    },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 920, message_id: 300, text: "binding-missing" }),
  );
  await advance(harness, T0 + 9000);

  const state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.dead_letters.length, 1);
  assert.equal(state.dead_letters[0].error, "send_email_binding_missing");
  assert.equal(harness.fetchMock.resendCalls.length, 0);
});
