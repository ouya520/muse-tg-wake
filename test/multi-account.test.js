import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { VERSION } from "../src/config.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  BOT_TOKEN,
  BOT_TOKEN_B,
  FROM_EMAIL,
  FROM_EMAIL_B,
  GROUP_CHAT_ID,
  GROUP_CHAT_ID_B,
  PRIVATE_CHAT_ID,
  QUEUE_SECRET,
  QUEUE_SECRET_B,
  RESEND_KEY,
  RESEND_KEY_B,
  SECRET,
  SECRET_B,
  T0,
  TO_EMAIL,
  TO_EMAIL_B,
  USER_ID,
  USER_ID_B,
  advance,
  createEmailBindingMock,
  createWorld,
  deliveredEmails,
  makeCallbackUpdate,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

function accountA(overrides = {}) {
  return {
    account_id: ACCOUNT_A,
    wake_from: FROM_EMAIL,
    wake_to: TO_EMAIL,
    mail_channel: "resend",
    enabled: true,
    secret: SECRET,
    allowed_user_id: String(USER_ID),
    allowed_chat_ids: `${PRIVATE_CHAT_ID},${GROUP_CHAT_ID}`,
    resend_api_key: RESEND_KEY,
    bot_token: BOT_TOKEN,
    ...overrides,
  };
}

function accountB(overrides = {}) {
  return {
    account_id: ACCOUNT_B,
    wake_from: FROM_EMAIL_B,
    wake_to: TO_EMAIL_B,
    mail_channel: "resend",
    enabled: true,
    secret: SECRET_B,
    allowed_user_id: String(USER_ID_B),
    allowed_chat_ids: `${PRIVATE_CHAT_ID},${GROUP_CHAT_ID_B}`,
    resend_api_key: RESEND_KEY_B,
    bot_token: BOT_TOKEN_B,
    ...overrides,
  };
}

test("two accounts process inbound in parallel with isolated DOs, state, batch_id and recipients", async () => {
  const world = createWorld([accountA(), accountB()]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1001, message_id: 11, text: "only-for-account-a" }),
  );
  assert.equal(a.namespace.lastName, "muse-tg-wake:account:acct-a");
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1001,
      user_id: USER_ID_B,
      chat_id: GROUP_CHAT_ID_B,
      chat_type: "supergroup",
      message_id: 22,
      text: "only-for-account-b",
    }),
    { secret: SECRET_B },
  );
  assert.equal(b.namespace.lastName, "muse-tg-wake:account:acct-b");
  assert.equal(a.storage.puts, 1);
  assert.equal(b.storage.puts, 1);
  assert.notEqual(a.storage, b.storage);

  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);

  const emailsA = deliveredEmails(a.fetchMock);
  const emailsB = deliveredEmails(b.fetchMock);
  assert.equal(emailsA.length, 1);
  assert.equal(emailsB.length, 1);

  assert.equal(emailsA[0].from, FROM_EMAIL);
  assert.deepEqual(emailsA[0].to, [TO_EMAIL]);
  assert.equal(emailsA[0].text.includes("only-for-account-a"), true);
  assert.equal(emailsA[0].text.includes("only-for-account-b"), false);
  assert.match(emailsA[0].subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);
  assert.match(emailsA[0].text, /ACCOUNT_ID: acct-a/);
  assert.match(emailsA[0].text, /BATCH_ID: tgw_acct-a_/);

  assert.equal(emailsB[0].from, FROM_EMAIL_B);
  assert.deepEqual(emailsB[0].to, [TO_EMAIL_B]);
  assert.equal(emailsB[0].text.includes("only-for-account-b"), true);
  assert.equal(emailsB[0].text.includes("only-for-account-a"), false);
  assert.match(emailsB[0].subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-b\] 1条 /);
  assert.match(emailsB[0].text, /ACCOUNT_ID: acct-b/);
  assert.match(emailsB[0].text, /BATCH_ID: tgw_acct-b_/);

  const batchIdA = /BATCH_ID: ([^\n]+)/.exec(emailsA[0].text)[1];
  const batchIdB = /BATCH_ID: ([^\n]+)/.exec(emailsB[0].text)[1];
  assert.notEqual(batchIdA, batchIdB);
  assert.equal(a.fetchMock.resendCalls[0].headers["Idempotency-Key"], batchIdA);
  assert.equal(b.fetchMock.resendCalls[0].headers["Idempotency-Key"], batchIdB);
  assert.equal(a.fetchMock.resendCalls[0].headers.Authorization, `Bearer ${RESEND_KEY}`);
  assert.equal(b.fetchMock.resendCalls[0].headers.Authorization, `Bearer ${RESEND_KEY_B}`);

  const stateA = await readState(a);
  const stateB = await readState(b);
  assert.equal(stateA.account_id, ACCOUNT_A);
  assert.equal(stateB.account_id, ACCOUNT_B);
  assert.equal(stateA.sent_batches.length, 1);
  assert.equal(stateB.sent_batches.length, 1);
  assert.equal(JSON.stringify(stateA).includes("only-for-account-b"), false);
  assert.equal(JSON.stringify(stateB).includes("only-for-account-a"), false);
});

test("secret is verified per account: A secret cannot pass B path and B secret cannot pass A path", async () => {
  const world = createWorld([accountA(), accountB()]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);
  const update = makeMessageUpdate({ update_id: 1010, message_id: 1, text: "cross-secret" });

  const aOnB = await sendWebhook(a, update, {
    path: `/webhook/${ACCOUNT_B}`,
    secret: SECRET,
  });
  assert.equal(aOnB.response.status, 401);
  assert.equal(aOnB.body.error, "unauthorized");
  assert.equal(a.storage.puts, 0);
  assert.equal(b.storage.puts, 0);
  assert.equal(world.namespace.lastId, undefined);

  const bOnA = await sendWebhook(a, update, {
    path: `/webhook/${ACCOUNT_A}`,
    secret: SECRET_B,
  });
  assert.equal(bOnA.response.status, 401);
  assert.equal(a.storage.puts, 0);
  assert.equal(b.storage.puts, 0);
  assert.equal(world.namespace.lastId, undefined);

  // 只有本账号自己的 secret 才能进入本账号 DO。
  const okA = await sendWebhook(a, update, { secret: SECRET });
  assert.equal(okA.response.status, 200);
  assert.equal(a.storage.puts, 1);
  assert.equal(b.storage.puts, 0);
});

test("account A cooldown and failing retry do not block account B delivery", async () => {
  const world = createWorld([
    accountA({ fetchOptions: { failAlways: true } }),
    accountB(),
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1020, message_id: 1, text: "a-will-fail" }),
  );
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1021,
      user_id: USER_ID_B,
      message_id: 2,
      text: "b-must-deliver",
    }),
    { secret: SECRET_B },
  );

  // A 在 9s 首次失败并进入 5s 退避；B 在 9s 正常投递。
  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);
  assert.equal(deliveredEmails(a.fetchMock).length, 0);
  assert.equal(deliveredEmails(b.fetchMock).length, 1);
  assert.match(deliveredEmails(b.fetchMock)[0].text, /b-must-deliver/);

  let stateA = await readState(a);
  assert.equal(stateA.outbox.length, 1);
  assert.equal(stateA.outbox[0].attempts, 1);
  assert.equal(stateA.outbox[0].next_attempt_at, T0 + 14000);

  // A 仍在退避重试期间，B 的新消息用 /wake 立即冲刷，照常投递，不受 A 重试影响。
  await advance(b, T0 + 10000);
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1022,
      user_id: USER_ID_B,
      message_id: 3,
      text: "b-second-while-a-retries",
    }),
    { secret: SECRET_B },
  );
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1023,
      user_id: USER_ID_B,
      message_id: 4,
      text: "/wake",
    }),
    { secret: SECRET_B },
  );
  await advance(b, T0 + 10001);
  assert.equal(deliveredEmails(b.fetchMock).length, 2);
  assert.match(deliveredEmails(b.fetchMock)[1].text, /b-second-while-a-retries/);

  // A 仍在自己的退避周期里，未因 B 成功而改变。
  stateA = await readState(a);
  assert.equal(stateA.outbox.length, 1);
  assert.equal(stateA.outbox[0].next_attempt_at, T0 + 14000);
  assert.equal(deliveredEmails(a.fetchMock).length, 0);
});

test("account A cooldown does not delay account B wake email", async () => {
  const world = createWorld([accountA(), accountB()]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1030, message_id: 1, text: "a-first" }),
  );
  await advance(a, T0 + 9000);
  assert.equal(deliveredEmails(a.fetchMock).length, 1);
  let stateA = await readState(a);
  assert.equal(stateA.cooldown_until, T0 + 9000 + 75000);

  await advance(b, T0 + 9000);
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1031,
      user_id: USER_ID_B,
      message_id: 2,
      text: "b-not-in-cooldown",
    }),
    { secret: SECRET_B },
  );
  // B 的下一次 alarm 只由 B 自己的 9s 去抖决定，与 A 的 75s 冷却无关。
  assert.equal(b.storage.alarm, T0 + 9000 + 9000);
  await advance(b, T0 + 18000);
  assert.equal(deliveredEmails(b.fetchMock).length, 1);
  assert.match(deliveredEmails(b.fetchMock)[0].text, /b-not-in-cooldown/);

  stateA = await readState(a);
  assert.equal(stateA.cooldown_until, T0 + 9000 + 75000);
});

test("disabled account drops webhook with 200 and never touches DO or mail", async () => {
  const world = createWorld([accountA(), accountB({ enabled: false })]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  const result = await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 1040,
      user_id: USER_ID_B,
      message_id: 1,
      text: "disabled-account-message",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.ignored, true);
  assert.equal(result.body.reason, "account_disabled");
  assert.equal(b.storage.puts, 0);
  assert.equal(b.storage.data.size, 0);
  assert.equal(b.storage.alarm, null);
  assert.equal(world.namespace.lastId, undefined);

  await advance(b, T0 + 120000);
  assert.equal(deliveredEmails(b.fetchMock).length, 0);
});

test("unknown account_id path drops with 404 and never calls DO", async () => {
  const world = createWorld([accountA()]);
  const a = world.get(ACCOUNT_A);

  const result = await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1050, message_id: 1, text: "ghost-account" }),
    { path: "/webhook/acct-ghost", secret: SECRET },
  );
  assert.equal(result.response.status, 404);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error, "not_found");
  assert.equal(world.namespace.lastId, undefined);
  assert.equal(a.storage.puts, 0);
});

test("allowlists are per account: same chat_id routes by path account and never leaks across accounts", async () => {
  // 两个账号都允许同一个 chat_id / 同一个用户，但各自收件邮箱与 Secret 独立。
  const sharedChat = GROUP_CHAT_ID;
  const world = createWorld([
    accountA({ allowed_chat_ids: `${PRIVATE_CHAT_ID},${sharedChat}` }),
    accountB({
      allowed_user_id: String(USER_ID),
      allowed_chat_ids: `${sharedChat},${GROUP_CHAT_ID_B}`,
    }),
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 1060,
      message_id: 31,
      chat_id: sharedChat,
      chat_type: "supergroup",
      text: "same-chat-for-a",
    }),
  );
  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 1061,
      message_id: 32,
      chat_id: sharedChat,
      chat_type: "supergroup",
      text: "same-chat-for-b",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );

  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);

  const emailsA = deliveredEmails(a.fetchMock);
  const emailsB = deliveredEmails(b.fetchMock);
  assert.equal(emailsA.length, 1);
  assert.equal(emailsB.length, 1);
  assert.deepEqual(emailsA[0].to, [TO_EMAIL]);
  assert.deepEqual(emailsB[0].to, [TO_EMAIL_B]);
  assert.equal(emailsA[0].text.includes("same-chat-for-a"), true);
  assert.equal(emailsA[0].text.includes("same-chat-for-b"), false);
  assert.equal(emailsB[0].text.includes("same-chat-for-b"), true);
  assert.equal(emailsB[0].text.includes("same-chat-for-a"), false);
  assert.match(emailsA[0].text, /ACCOUNT_ID: acct-a/);
  assert.match(emailsB[0].text, /ACCOUNT_ID: acct-b/);

  // B 的白名单只认 B 的配置：A 独有用户/会话发到 B 路径会被丢弃。
  const world2 = createWorld([
    accountA({ allowed_chat_ids: `${PRIVATE_CHAT_ID},${GROUP_CHAT_ID}` }),
    accountB(),
  ]);
  const a2 = world2.get(ACCOUNT_A);
  const b2 = world2.get(ACCOUNT_B);
  const droppedOnB = await sendWebhook(
    a2,
    makeMessageUpdate({
      update_id: 1062,
      message_id: 33,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      text: "a-chat-sent-to-b",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );
  assert.equal(droppedOnB.response.status, 200);
  assert.equal(b2.storage.puts, 0);
  assert.equal(b2.storage.alarm, null);

  // 反过来，B 的用户/会话发到 A 路径也丢弃。
  const droppedOnA = await sendWebhook(
    a2,
    makeMessageUpdate({
      update_id: 1063,
      message_id: 34,
      user_id: USER_ID_B,
      chat_id: PRIVATE_CHAT_ID,
      text: "b-user-sent-to-a",
    }),
  );
  assert.equal(droppedOnA.response.status, 200);
  assert.equal(a2.storage.puts, 0);
});

test("new account works by configuration only (ACCOUNTS_JSON + suffixed secrets), no code change", async () => {
  const accountC = {
    account_id: "acct-c",
    wake_from: "wake-c@example.test",
    wake_to: "muse-c@example.test",
    mail_channel: "resend",
    enabled: true,
    secret: "webhook-secret-placeholder-c",
    allowed_user_id: "555000111",
    allowed_chat_ids: "-100555000111",
    resend_api_key: "resend-key-placeholder-c",
  };
  const world = createWorld([accountA(), accountC]);
  const a = world.get(ACCOUNT_A);
  const c = world.get("acct-c");
  assert.ok(c);

  const result = await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 1070,
      user_id: 555000111,
      chat_id: -100555000111,
      chat_type: "supergroup",
      message_id: 41,
      text: "hello-new-account-c",
    }),
    { path: "/webhook/acct-c", secret: "webhook-secret-placeholder-c" },
  );
  assert.equal(result.response.status, 200);

  await advance(c, T0 + 9000);
  const emails = deliveredEmails(c.fetchMock);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].from, "wake-c@example.test");
  assert.deepEqual(emails[0].to, ["muse-c@example.test"]);
  assert.match(emails[0].subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-c\] 1条 /);
  assert.match(emails[0].text, /ACCOUNT_ID: acct-c/);
  assert.match(emails[0].text, /ROUTE_ACCOUNT_ID: acct-c/);
  assert.match(emails[0].text, /hello-new-account-c/);
  assert.equal(c.fetchMock.resendCalls[0].headers.Authorization, "Bearer resend-key-placeholder-c");
  assert.equal(a.storage.puts, 0);
});

test("per-account MAIL_CHANNEL: account A uses Resend while account B uses send_email binding", async () => {
  const binding = createEmailBindingMock();
  const world = createWorld([
    accountA(),
    accountB({ mail_channel: "send_email", resend_api_key: undefined, binding }),
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1080, message_id: 51, text: "a-via-resend" }),
  );
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 1081,
      user_id: USER_ID_B,
      message_id: 52,
      text: "b-via-binding",
    }),
    { secret: SECRET_B },
  );

  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);

  assert.equal(deliveredEmails(a.fetchMock).length, 1);
  assert.equal(b.fetchMock.resendCalls.length, 0);
  assert.equal(binding.calls.length, 1);
  assert.equal(binding.calls[0].from, FROM_EMAIL_B);
  assert.equal(binding.calls[0].to, TO_EMAIL_B);
  assert.match(binding.calls[0].subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-b\] 1条 /);
  assert.match(binding.calls[0].text, /ACCOUNT_ID: acct-b/);
  assert.match(binding.calls[0].text, /b-via-binding/);
});

test("callback_query uses the bot token of the path account; account without token still works", async () => {
  const world = createWorld([
    accountA(),
    accountB(),
    accountB({ account_id: "acct-c", bot_token: undefined, allowed_chat_ids: `${PRIVATE_CHAT_ID}` }),
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);
  const c = world.get("acct-c");

  await sendWebhook(
    a,
    makeCallbackUpdate({ update_id: 1090, message_id: 61, data: "cmd:status" }),
  );
  assert.equal(a.fetchMock.answerCalls.length, 1);
  assert.equal(
    a.fetchMock.answerCalls[0].url,
    `https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`,
  );
  assert.equal(b.fetchMock.answerCalls.length, 0);

  await sendWebhook(
    a,
    makeCallbackUpdate({
      update_id: 1091,
      user_id: USER_ID_B,
      message_id: 62,
      data: "cmd:status",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: SECRET_B },
  );
  assert.equal(b.fetchMock.answerCalls.length, 1);
  assert.equal(
    b.fetchMock.answerCalls[0].url,
    `https://api.telegram.org/bot${BOT_TOKEN_B}/answerCallbackQuery`,
  );

  await sendWebhook(
    a,
    makeCallbackUpdate({
      update_id: 1092,
      user_id: USER_ID_B,
      message_id: 63,
      data: "cmd:help",
    }),
    {
      path: "/webhook/acct-c",
      secret: SECRET_B,
    },
  );
  assert.equal(c.fetchMock.answerCalls.length, 0);
  await advance(c, T0 + 9000);
  const emailsC = deliveredEmails(c.fetchMock);
  assert.equal(emailsC.length, 1);
  assert.match(emailsC[0].text, /ACCOUNT_ID: acct-c/);
  assert.match(emailsC[0].text, /callback_data: cmd:help/);
});

test("disabling an account after queueing clears pending work and sends nothing", async () => {
  const world = createWorld([accountA(), accountB()]);
  const a = world.get(ACCOUNT_A);

  await sendWebhook(
    a,
    makeMessageUpdate({ update_id: 1100, message_id: 71, text: "queued-then-disabled" }),
  );
  assert.equal(a.storage.puts, 1);

  // 模拟配置热更新：把账号 A 标记为 disabled。
  const entries = JSON.parse(world.env.ACCOUNTS_JSON);
  entries[0].enabled = false;
  world.env.ACCOUNTS_JSON = JSON.stringify(entries);

  await advance(a, T0 + 9000);
  assert.equal(deliveredEmails(a.fetchMock).length, 0);
  const state = await readState(a);
  assert.equal(state.pending.length, 0);
  assert.equal(state.outbox.length, 0);
  assert.equal(a.storage.alarm, null);
});

test("GET /health reports enabled account count and per-account status without leaking config values", async () => {
  const world = createWorld([
    accountA(),
    accountB({ enabled: false }),
  ]);

  const response = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/health", { method: "GET" }),
    world.env,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "muse-tg-wake");
  assert.equal(body.version, VERSION);
  assert.equal(body.status, "ok");
  assert.equal(body.accounts.enabled, 1);
  assert.equal(body.accounts.total, 2);
  assert.deepEqual(body.accounts.items, [
    { account_id: "acct-a", enabled: true },
    { account_id: "acct-b", enabled: false },
  ]);

  const serialized = JSON.stringify(body);
  for (const sensitive of [
    SECRET,
    SECRET_B,
    String(USER_ID),
    String(USER_ID_B),
    String(PRIVATE_CHAT_ID),
    String(GROUP_CHAT_ID),
    String(GROUP_CHAT_ID_B),
    FROM_EMAIL,
    TO_EMAIL,
    FROM_EMAIL_B,
    TO_EMAIL_B,
    RESEND_KEY,
    RESEND_KEY_B,
    QUEUE_SECRET,
    QUEUE_SECRET_B,
    BOT_TOKEN,
    BOT_TOKEN_B,
  ]) {
    assert.equal(serialized.includes(sensitive), false);
  }
});
