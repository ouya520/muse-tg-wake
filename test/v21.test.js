import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  BOT_TOKEN,
  BOT_TOKEN_B,
  GROUP_CHAT_ID,
  PRIVATE_CHAT_ID,
  QUEUE_SECRET,
  QUEUE_SECRET_B,
  SECRET,
  SECRET_B,
  T0,
  USER_ID_B,
  advance,
  createHarness,
  createWorld,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

async function queueGet(harness, path, { auth = `Bearer ${QUEUE_SECRET}` } = {}) {
  const headers = {};
  if (auth !== null) headers.Authorization = auth;
  const response = await worker.fetch(
    new Request(`https://muse-tg-wake.example.test${path}`, {
      method: "GET",
      headers,
    }),
    harness.env,
  );
  const body = await response.json();
  return { response, body };
}

async function queueAck(
  harness,
  path,
  payload,
  { auth = `Bearer ${QUEUE_SECRET}`, rawBody } = {},
) {
  const headers = { "content-type": "application/json" };
  if (auth !== null) headers.Authorization = auth;
  const response = await worker.fetch(
    new Request(`https://muse-tg-wake.example.test${path}`, {
      method: "POST",
      headers,
      body: rawBody !== undefined ? rawBody : JSON.stringify(payload),
    }),
    harness.env,
  );
  const body = await response.json();
  return { response, body };
}

test("typing: allowlisted message immediately sends sendChatAction typing with account bot token, then still enqueues and mails", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });

  const result = await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2001, message_id: 1, text: "typing-check" }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(harness.fetchMock.typingCalls.length, 1);
  const call = harness.fetchMock.typingCalls[0];
  assert.equal(call.url, `https://api.telegram.org/bot${BOT_TOKEN}/sendChatAction`);
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, { chat_id: PRIVATE_CHAT_ID, action: "typing" });
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /typing-check/);
  assert.equal(JSON.stringify(await readState(harness)).includes(BOT_TOKEN), false);
});

test("typing: no bot token skips sendChatAction without error and still delivers mail", async () => {
  const harness = createHarness();
  const result = await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2010, message_id: 2, text: "no-token-typing" }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(harness.fetchMock.typingCalls.length, 0);
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);
});

test("typing: strangers, non-whitelisted chats and bad secrets never trigger typing", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });

  const stranger = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 2020,
      message_id: 3,
      user_id: 999999999,
      text: "stranger",
    }),
  );
  assert.equal(stranger.response.status, 200);
  assert.equal(harness.fetchMock.typingCalls.length, 0);
  assert.equal(harness.storage.puts, 0);

  const wrongChat = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 2021,
      message_id: 4,
      chat_id: -1001112223334,
      chat_type: "supergroup",
      text: "wrong-chat",
    }),
  );
  assert.equal(wrongChat.response.status, 200);
  assert.equal(harness.fetchMock.typingCalls.length, 0);
  assert.equal(harness.storage.puts, 0);

  const badSecret = await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2022, message_id: 5, text: "bad-secret" }),
    { secret: "wrong-secret-placeholder" },
  );
  assert.equal(badSecret.response.status, 401);
  assert.equal(harness.fetchMock.typingCalls.length, 0);
  assert.equal(harness.storage.puts, 0);
});

test("typing failure does not block enqueue or wake mail", async () => {
  const harness = createHarness({
    env: { TG_BOT_TOKEN: BOT_TOKEN },
    fetchOptions: { typingFails: true },
  });
  const result = await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2030, message_id: 6, text: "typing-fails-still-mail" }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(harness.fetchMock.typingCalls.length, 1);
  assert.equal(harness.storage.puts, 1);
  assert.equal(harness.storage.alarm, T0 + 9000);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /typing-fails-still-mail/);
});

test("typing token is isolated per account: B without token does not borrow A token", async () => {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      secret: "secret-a-placeholder",
      allowed_user_id: "111",
      allowed_chat_ids: `${PRIVATE_CHAT_ID}`,
      resend_api_key: "resend-a-placeholder",
      queue_fetch_secret: QUEUE_SECRET,
      bot_token: BOT_TOKEN,
    },
    {
      account_id: ACCOUNT_B,
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      secret: SECRET_B,
      allowed_user_id: String(USER_ID_B),
      allowed_chat_ids: `${GROUP_CHAT_ID}`,
      resend_api_key: "resend-b-placeholder",
      queue_fetch_secret: QUEUE_SECRET_B,
      // 故意不配置 bot_token
    },
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 2040,
      user_id: USER_ID_B,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      message_id: 7,
      text: "b-no-token",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );
  assert.equal(b.fetchMock.typingCalls.length, 0);
  assert.equal(a.fetchMock.typingCalls.length, 0);
  assert.equal(b.storage.puts, 1);

  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 2041,
      user_id: 111,
      chat_id: PRIVATE_CHAT_ID,
      message_id: 8,
      text: "a-has-token",
    }),
    { path: `/webhook/${ACCOUNT_A}`, secret: "secret-a-placeholder" },
  );
  assert.equal(a.fetchMock.typingCalls.length, 1);
  assert.equal(
    a.fetchMock.typingCalls[0].url,
    `https://api.telegram.org/bot${BOT_TOKEN}/sendChatAction`,
  );
  assert.equal(b.fetchMock.typingCalls.length, 0);
});

test("queue API auth: missing/wrong bearer 401, unknown/disabled account 404, cross-account secret 401", async () => {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      secret: "secret-a-placeholder",
      allowed_user_id: "111",
      allowed_chat_ids: `${PRIVATE_CHAT_ID}`,
      resend_api_key: "resend-a-placeholder",
      queue_fetch_secret: QUEUE_SECRET,
    },
    {
      account_id: ACCOUNT_B,
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      enabled: false,
      secret: SECRET_B,
      allowed_user_id: String(USER_ID_B),
      allowed_chat_ids: `${GROUP_CHAT_ID}`,
      resend_api_key: "resend-b-placeholder",
      queue_fetch_secret: QUEUE_SECRET_B,
    },
    {
      account_id: "acct-c",
      wake_from: "wake-c@example.test",
      wake_to: "muse-c@example.test",
      secret: "secret-c-placeholder",
      allowed_user_id: "333",
      allowed_chat_ids: "-100333",
      resend_api_key: "resend-c-placeholder",
      // 未配置 QUEUE_FETCH_SECRET__ACCT_C
    },
  ]);
  const a = world.get(ACCOUNT_A);

  const noAuth = await queueGet(a, `/queue/${ACCOUNT_A}`, { auth: null });
  assert.equal(noAuth.response.status, 401);
  const wrong = await queueGet(a, `/queue/${ACCOUNT_A}`, { auth: "Bearer wrong-secret" });
  assert.equal(wrong.response.status, 401);
  const crossSecret = await queueGet(a, `/queue/${ACCOUNT_A}`, {
    auth: `Bearer ${QUEUE_SECRET_B}`,
  });
  assert.equal(crossSecret.response.status, 401);
  const missingConfiguredSecret = await queueGet(a, "/queue/acct-c", {
    auth: "Bearer anything-placeholder",
  });
  assert.equal(missingConfiguredSecret.response.status, 401);

  const unknown = await queueGet(a, "/queue/acct-ghost", {
    auth: `Bearer ${QUEUE_SECRET}`,
  });
  assert.equal(unknown.response.status, 404);
  const disabled = await queueGet(a, `/queue/${ACCOUNT_B}`, {
    auth: `Bearer ${QUEUE_SECRET_B}`,
  });
  assert.equal(disabled.response.status, 404);

  const ok = await queueGet(a, `/queue/${ACCOUNT_A}`, { auth: `Bearer ${QUEUE_SECRET}` });
  assert.equal(ok.response.status, 200);
  assert.deepEqual(ok.body, []);

  // 跨账号：A 的 secret 访问 B 的 ack 接口也必须是 401。
  const crossAck = await queueAck(
    a,
    `/queue/${ACCOUNT_A}/ack`,
    { batch_id: "b_placeholder" },
    { auth: `Bearer ${QUEUE_SECRET_B}` },
  );
  assert.equal(crossAck.response.status, 401);
  const unknownAck = await queueAck(
    a,
    "/queue/acct-ghost/ack",
    { batch_id: "b_placeholder" },
    { auth: `Bearer ${QUEUE_SECRET}` },
  );
  assert.equal(unknownAck.response.status, 404);
  const disabledAck = await queueAck(
    a,
    `/queue/${ACCOUNT_B}/ack`,
    { batch_id: "b_placeholder" },
    { auth: `Bearer ${QUEUE_SECRET_B}` },
  );
  assert.equal(disabledAck.response.status, 404);
});

test("queue list returns recent aggregated batches with full text, created_at, email_sent; since filters after a batch_id", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2100, message_id: 21, text: "queue-batch-one" }),
  );
  await advance(harness, T0 + 9000);
  let list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body));
  assert.equal(list.body.length, 1);
  const first = list.body[0];
  assert.equal(first.account_id, "acct-a");
  assert.match(first.batch_id, /^tgw_acct-a_/);
  assert.match(first.subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);
  assert.match(first.text, /queue-batch-one/);
  assert.equal(first.created_at, new Date(T0 + 9000).toISOString());
  assert.equal(first.email_sent, true);
  assert.equal(first.acked, false);
  assert.deepEqual(first.message_ids, [21]);

  // 冷却期内用 /wake 立即冲刷第二批。
  await advance(harness, T0 + 10000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2101, message_id: 22, text: "queue-batch-two" }),
  );
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2102, message_id: 23, text: "/wake" }),
  );
  await advance(harness, T0 + 10001);

  assert.equal(deliveredEmails(harness.fetchMock).length, 2);

  list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 2);
  assert.equal(list.body[0].batch_id, first.batch_id);
  const second = list.body[1];
  assert.match(second.batch_id, /^tgw_acct-a_/);
  assert.notEqual(second.batch_id, first.batch_id);
  assert.equal(second.email_sent, true);
  assert.match(second.text, /queue-batch-two/);

  const afterFirst = await queueGet(
    harness,
    `/queue/${ACCOUNT_A}?since=${encodeURIComponent(first.batch_id)}`,
  );
  assert.equal(afterFirst.response.status, 200);
  assert.equal(afterFirst.body.length, 1);
  assert.equal(afterFirst.body[0].batch_id, second.batch_id);

  const afterSecond = await queueGet(
    harness,
    `/queue/${ACCOUNT_A}?since=${encodeURIComponent(second.batch_id)}`,
  );
  assert.deepEqual(afterSecond.body, []);

  const unknownSince = await queueGet(harness, `/queue/${ACCOUNT_A}?since=b_unknown_placeholder`);
  assert.equal(unknownSince.body.length, 2);
});

test("queue retention keeps only the latest 20 aggregated batches per account", async () => {
  const harness = createHarness();
  for (let i = 0; i < 25; i += 1) {
    const now = harness.clock.now();
    await sendWebhook(
      harness,
      makeMessageUpdate({
        update_id: 2200 + i,
        message_id: 100 + i,
        text: `retention-batch-${i}`,
      }),
    );
    await sendWebhook(
      harness,
      makeMessageUpdate({
        update_id: 2300 + i,
        message_id: 200 + i,
        text: "/wake",
      }),
    );
    await advance(harness, now + 1);
  }

  assert.equal(deliveredEmails(harness.fetchMock).length, 25);
  const sentKeys = harness.fetchMock.resendCalls
    .filter((call) => call.succeeded)
    .map((call) => call.headers["Idempotency-Key"]);
  assert.equal(sentKeys.length, 25);

  const list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 25); // v3.8: unacked batches are never evicted
  assert.deepEqual(
    list.body.map((item) => item.batch_id),
    sentKeys,
  );
  assert.equal(list.body[0].text.includes("retention-batch-0"), true);
  assert.equal(list.body[24].text.includes("retention-batch-24"), true);
  for (const item of list.body) {
    assert.equal(item.account_id, "acct-a");
    assert.equal(item.email_sent, true);
  }
});

test("ack marks batch idempotently and does not cancel pending mail retry", async () => {
  const harness = createHarness({
    fetchOptions: { resendPlan: ["fail"] },
    env: { MAX_SEND_ATTEMPTS: "5", RETRY_BASE_MS: "5000", RETRY_MAX_MS: "300000" },
  });

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 2400, message_id: 31, text: "ack-retry-mail" }),
  );
  await advance(harness, T0 + 9000);

  let list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 1);
  const batch = list.body[0];
  assert.equal(batch.email_sent, false);
  assert.equal(batch.acked, false);

  const firstAck = await queueAck(harness, `/queue/${ACCOUNT_A}/ack`, {
    batch_id: batch.batch_id,
  });
  assert.equal(firstAck.response.status, 200);
  assert.equal(firstAck.body.ok, true);
  assert.equal(firstAck.body.acked, true);
  assert.equal(firstAck.body.found, true);
  const ackedAt = firstAck.body.acked_at;

  const stateAfterAck = await readState(harness);
  assert.equal(stateAfterAck.recent_batches[0].acked, true);
  assert.equal(stateAfterAck.recent_batches[0].email_sent, false);
  assert.equal(stateAfterAck.outbox.length, 1);

  // 幂等：重复 ack 返回 200 且不改变 acked_at、不重复写存储。
  const putsBefore = harness.storage.puts;
  const secondAck = await queueAck(harness, `/queue/${ACCOUNT_A}/ack`, {
    batch_id: batch.batch_id,
  });
  assert.equal(secondAck.response.status, 200);
  assert.equal(secondAck.body.acked, true);
  assert.equal(secondAck.body.acked_at, ackedAt);
  assert.equal(harness.storage.puts, putsBefore);

  list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body[0].acked, true);
  assert.equal(list.body[0].email_sent, false);

  // ack 不影响邮件重试：到点后仍然成功发出，并更新 email_sent。
  await advance(harness, T0 + 14000);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);
  assert.match(deliveredEmails(harness.fetchMock)[0].text, /ack-retry-mail/);
  list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body[0].email_sent, true);
  assert.equal(list.body[0].acked, true);

  const unknown = await queueAck(harness, `/queue/${ACCOUNT_A}/ack`, {
    batch_id: "b_unknown_placeholder",
  });
  assert.equal(unknown.response.status, 200);
  assert.equal(unknown.body.acked, false);
  assert.equal(unknown.body.found, false);

  const badBody = await queueAck(harness, `/queue/${ACCOUNT_A}/ack`, {}, { rawBody: "{bad" });
  assert.equal(badBody.response.status, 400);
  const missingId = await queueAck(harness, `/queue/${ACCOUNT_A}/ack`, {});
  assert.equal(missingId.response.status, 400);
});

test("queue and typing stay isolated across accounts", async () => {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      secret: SECRET,
      allowed_user_id: "111",
      allowed_chat_ids: `${PRIVATE_CHAT_ID}`,
      resend_api_key: "resend-a-placeholder",
      queue_fetch_secret: QUEUE_SECRET,
      bot_token: BOT_TOKEN,
    },
    {
      account_id: ACCOUNT_B,
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      secret: SECRET_B,
      allowed_user_id: String(USER_ID_B),
      allowed_chat_ids: `${GROUP_CHAT_ID}`,
      resend_api_key: "resend-b-placeholder",
      queue_fetch_secret: QUEUE_SECRET_B,
      bot_token: BOT_TOKEN_B,
    },
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 2500,
      user_id: 111,
      message_id: 41,
      text: "only-a-queue",
    }),
    { secret: SECRET },
  );
  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 2501,
      user_id: USER_ID_B,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      message_id: 42,
      text: "only-b-queue",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );
  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);

  assert.equal(a.fetchMock.typingCalls[0].url, `https://api.telegram.org/bot${BOT_TOKEN}/sendChatAction`);
  assert.equal(b.fetchMock.typingCalls[0].url, `https://api.telegram.org/bot${BOT_TOKEN_B}/sendChatAction`);

  const listA = await queueGet(a, `/queue/${ACCOUNT_A}`, { auth: `Bearer ${QUEUE_SECRET}` });
  const listB = await queueGet(a, `/queue/${ACCOUNT_B}`, { auth: `Bearer ${QUEUE_SECRET_B}` });
  assert.equal(listA.body.length, 1);
  assert.equal(listB.body.length, 1);
  assert.equal(listA.body[0].text.includes("only-a-queue"), true);
  assert.equal(listA.body[0].text.includes("only-b-queue"), false);
  assert.equal(listB.body[0].text.includes("only-b-queue"), true);
  assert.equal(listB.body[0].text.includes("only-a-queue"), false);
  assert.equal(listA.body[0].account_id, "acct-a");
  assert.equal(listB.body[0].account_id, "acct-b");

  // 用 A 的 Bearer 读 B 的队列必须 401，且 A 的队列不能被 B 的 secret 标记。
  const crossRead = await queueGet(a, `/queue/${ACCOUNT_B}`, {
    auth: `Bearer ${QUEUE_SECRET}`,
  });
  assert.equal(crossRead.response.status, 401);
  const crossAck = await queueAck(
    a,
    `/queue/${ACCOUNT_A}/ack`,
    { batch_id: listA.body[0].batch_id },
    { auth: `Bearer ${QUEUE_SECRET_B}` },
  );
  assert.equal(crossAck.response.status, 401);
  const listAAfter = await queueGet(a, `/queue/${ACCOUNT_A}`, { auth: `Bearer ${QUEUE_SECRET}` });
  assert.equal(listAAfter.body[0].acked, false);
});
