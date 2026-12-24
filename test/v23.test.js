import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { VERSION } from "../src/config.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  QUEUE_SECRET,
  QUEUE_SECRET_B,
  T0,
  advance,
  createHarness,
  createWorld,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

async function presencePost(
  harness,
  path,
  { auth = `Bearer ${QUEUE_SECRET}`, method = "POST" } = {},
) {
  const headers = { "content-type": "application/json" };
  if (auth !== null) headers.Authorization = auth;
  const response = await worker.fetch(
    new Request(`https://muse-tg-wake.example.test${path}`, {
      method,
      headers,
      body: method === "POST" ? "{}" : undefined,
    }),
    harness.env,
  );
  const body = await response.json();
  return { response, body };
}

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

test("presence marks account online: wake mail skipped, batch only in queue with mail_skipped_presence=true, no retry", async () => {
  const harness = createHarness();

  const presence = await presencePost(harness, `/presence/${ACCOUNT_A}`);
  assert.equal(presence.response.status, 200);
  assert.equal(presence.body.ok, true);
  assert.equal(presence.body.account_id, ACCOUNT_A);
  assert.equal(presence.body.last_presence_at, T0);

  const stateAfterPresence = await readState(harness);
  assert.equal(stateAfterPresence.last_presence_at, T0);

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3001, message_id: 51, text: "online-skip-me" }),
  );
  await advance(harness, T0 + 9000);

  assert.equal(harness.fetchMock.resendCalls.length, 0);
  assert.equal(deliveredEmails(harness.fetchMock).length, 0);

  const state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.pending.length, 0);
  // v3.7：跳过邮件后留一个 90 秒延迟兜底 alarm，未 ack 才补发。
  assert.equal(await harness.storage.getAlarm(), T0 + 9000 + 90000);

  const list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.response.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].mail_skipped_presence, true);
  assert.equal(list.body[0].email_sent, false);
  assert.equal(list.body[0].email_sent_at, null);
  assert.match(list.body[0].text, /online-skip-me/);
  assert.match(list.body[0].subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);

  // v3.7：90 秒未 ack 补发一封兜底唤醒邮件，之后不再重复。
  await advance(harness, T0 + 30 * 60 * 1000);
  assert.equal(harness.fetchMock.resendCalls.length, 1);
  const later = await readState(harness);
  assert.equal(later.dead_letters.length, 0);
  assert.equal(later.outbox.length, 0);
  assert.equal(later.recent_batches[0].fallback_email_sent, true);
  assert.ok((await harness.storage.getAlarm()) > T0, "v3.10 retention alarm scheduled");
});

test("offline (no presence) still sends wake mail and marks mail_skipped_presence=false", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3010, message_id: 52, text: "offline-send-me" }),
  );
  await advance(harness, T0 + 9000);

  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /offline-send-me/);

  const list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].mail_skipped_presence, false);
  assert.equal(list.body[0].email_sent, true);
});

test("expired presence beyond TTL sends wake mail again", async () => {
  const harness = createHarness();

  await presencePost(harness, `/presence/${ACCOUNT_A}`);
  harness.clock.set(T0 + 30001);

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3020, message_id: 53, text: "presence-expired" }),
  );
  await advance(harness, T0 + 30001 + 9000);

  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /presence-expired/);

  const list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].mail_skipped_presence, false);
  assert.equal(list.body[0].email_sent, true);
});

test("TTL boundary: exactly PRESENCE_TTL_MS skips mail, one millisecond over sends mail", async () => {
  // 去抖到点：消息在 T0，alarm 在 T0+9000 冲刷。默认 TTL=30000。
  // 边界内：presence 在 T0-21000 => 差值恰好 30000 <= 30000 => 跳过。
  const online = createHarness();
  online.clock.set(T0 - 21000);
  await presencePost(online, `/presence/${ACCOUNT_A}`);
  online.clock.set(T0);
  await sendWebhook(
    online,
    makeMessageUpdate({ update_id: 3030, message_id: 54, text: "ttl-exact" }),
  );
  await advance(online, T0 + 9000);
  assert.equal(online.fetchMock.resendCalls.length, 0);
  const skipped = await queueGet(online, `/queue/${ACCOUNT_A}`);
  assert.equal(skipped.body[0].mail_skipped_presence, true);
  assert.equal(skipped.body[0].email_sent, false);

  // 边界外：presence 在 T0-21001 => 差值 30001 > 30000 => 发邮件。
  const offline = createHarness();
  offline.clock.set(T0 - 21001);
  await presencePost(offline, `/presence/${ACCOUNT_A}`);
  offline.clock.set(T0);
  await sendWebhook(
    offline,
    makeMessageUpdate({ update_id: 3031, message_id: 55, text: "ttl-over" }),
  );
  await advance(offline, T0 + 9000);
  assert.equal(deliveredEmails(offline.fetchMock).length, 1);
  const sent = await queueGet(offline, `/queue/${ACCOUNT_A}`);
  assert.equal(sent.body[0].mail_skipped_presence, false);
  assert.equal(sent.body[0].email_sent, true);
});

test("PRESENCE_TTL_MS variable overrides the default TTL", async () => {
  // TTL=5000：去抖 9000 后已过期，应发邮件。
  const shortTtl = createHarness({ env: { PRESENCE_TTL_MS: "5000" } });
  await presencePost(shortTtl, `/presence/${ACCOUNT_A}`);
  await sendWebhook(
    shortTtl,
    makeMessageUpdate({ update_id: 3040, message_id: 56, text: "ttl-var-send" }),
  );
  await advance(shortTtl, T0 + 9000);
  assert.equal(deliveredEmails(shortTtl.fetchMock).length, 1);
  const sentList = await queueGet(shortTtl, `/queue/${ACCOUNT_A}`);
  assert.equal(sentList.body[0].mail_skipped_presence, false);

  // TTL=9000：去抖 9000 后差值恰好等于 TTL，应跳过。
  const exactTtl = createHarness({ env: { PRESENCE_TTL_MS: "9000" } });
  await presencePost(exactTtl, `/presence/${ACCOUNT_A}`);
  await sendWebhook(
    exactTtl,
    makeMessageUpdate({ update_id: 3041, message_id: 57, text: "ttl-var-skip" }),
  );
  await advance(exactTtl, T0 + 9000);
  assert.equal(exactTtl.fetchMock.resendCalls.length, 0);
  const skipList = await queueGet(exactTtl, `/queue/${ACCOUNT_A}`);
  assert.equal(skipList.body[0].mail_skipped_presence, true);
});

test("/wake immediate flush also honors presence skip; /stop flag is acked on skipped batch", async () => {
  const harness = createHarness();

  await presencePost(harness, `/presence/${ACCOUNT_A}`);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3050, message_id: 58, text: "/wake" }),
  );
  await advance(harness, T0 + 1);

  assert.equal(harness.fetchMock.resendCalls.length, 0);
  let state = await readState(harness);
  assert.equal(state.outbox.length, 0);
  const firstList = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(firstList.body.length, 1);
  assert.equal(firstList.body[0].mail_skipped_presence, true);
  assert.match(firstList.body[0].text, /\/wake/);

  // 在线状态下 /stop：立即冲刷但跳过邮件，停止标志仍应被确认，避免污染后续离线批次。
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3051, message_id: 59, text: "/stop" }),
  );
  await advance(harness, T0 + 2);
  assert.equal(harness.fetchMock.resendCalls.length, 0);
  state = await readState(harness);
  assert.equal(state.stop_seq, 1);
  assert.equal(state.stop_acked_seq, 0);
  assert.equal(state.outbox.length, 0);

  const stopList = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(stopList.body.length, 2);
  assert.equal(stopList.body[1].stop, true);
  assert.equal(stopList.body[1].mail_skipped_presence, true);

  // 超出 TTL 后离线发消息：正常发邮件，且不再带 STOP_FLAG。
  harness.clock.set(T0 + 30002);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 3052, message_id: 60, text: "after-stop-offline" }),
  );
  await advance(harness, T0 + 30002 + 9000 + 300000);

  const emails = deliveredEmails(harness.fetchMock);
  // v3.9: unacked /stop gets 30s fallback mail first; normal batch follows without STOP_FLAG.
  assert.ok(emails.length >= 2);
  assert.ok(emails.some((e) => /STOP_FLAG: true/.test(e.text)));
  const normal = emails.find((e) => /after-stop-offline/.test(e.text));
  assert.ok(normal); assert.match(normal.text, /STOP_FLAG: false/);
  const thirdList = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(thirdList.body[2].mail_skipped_presence, false);
  assert.equal(thirdList.body[2].email_sent, true);
});

test("presence API auth: 401 on missing/wrong/cross-account secret, 404 on unknown/disabled, 405 on wrong method", async () => {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      secret: "secret-a-placeholder",
      allowed_user_id: "111",
      allowed_chat_ids: "123456789",
      resend_api_key: "resend-a-placeholder",
      queue_fetch_secret: QUEUE_SECRET,
    },
    {
      account_id: ACCOUNT_B,
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      secret: "secret-b-placeholder",
      allowed_user_id: "222",
      allowed_chat_ids: "-1001112223334",
      resend_api_key: "resend-b-placeholder",
      queue_fetch_secret: QUEUE_SECRET_B,
    },
    {
      account_id: "acct-off",
      wake_from: "wake-off@example.test",
      wake_to: "muse-off@example.test",
      enabled: false,
      secret: "secret-off-placeholder",
      allowed_user_id: "333",
      allowed_chat_ids: "333",
      queue_fetch_secret: "queue-off-placeholder",
    },
    {
      account_id: "acct-no-secret",
      wake_from: "wake-ns@example.test",
      wake_to: "muse-ns@example.test",
      secret: "secret-ns-placeholder",
      allowed_user_id: "444",
      allowed_chat_ids: "444",
      resend_api_key: "resend-ns-placeholder",
    },
  ]);
  const a = world.get(ACCOUNT_A);
  const putsBefore = a.storage.puts;

  const noAuth = await presencePost(a, `/presence/${ACCOUNT_A}`, { auth: null });
  assert.equal(noAuth.response.status, 401);

  const wrong = await presencePost(a, `/presence/${ACCOUNT_A}`, {
    auth: "Bearer wrong-secret",
  });
  assert.equal(wrong.response.status, 401);

  const cross = await presencePost(a, `/presence/${ACCOUNT_A}`, {
    auth: `Bearer ${QUEUE_SECRET_B}`,
  });
  assert.equal(cross.response.status, 401);

  const unknown = await presencePost(a, "/presence/acct-ghost");
  assert.equal(unknown.response.status, 404);

  const disabled = await presencePost(a, "/presence/acct-off", {
    auth: "Bearer queue-off-placeholder",
  });
  assert.equal(disabled.response.status, 404);

  const noConfiguredSecret = await presencePost(a, "/presence/acct-no-secret", {
    auth: "Bearer anything",
  });
  assert.equal(noConfiguredSecret.response.status, 401);

  const wrongMethod = await presencePost(a, `/presence/${ACCOUNT_A}`, {
    method: "GET",
  });
  assert.equal(wrongMethod.response.status, 405);

  // 所有失败请求都不写存储（没有把 A 的 DO 状态改掉）。
  assert.equal(a.storage.puts, putsBefore);
  const state = await readState(a);
  assert.equal(state, undefined);

  // 正确凭据可用，且 B 用自己的 secret 也能用。
  const okA = await presencePost(a, `/presence/${ACCOUNT_A}`);
  assert.equal(okA.response.status, 200);
  const b = world.get(ACCOUNT_B);
  const okB = await presencePost(b, `/presence/${ACCOUNT_B}`, {
    auth: `Bearer ${QUEUE_SECRET_B}`,
  });
  assert.equal(okB.response.status, 200);
  assert.equal(okB.body.account_id, ACCOUNT_B);
});

test("presence is isolated per account: online A skips mail while offline B still receives wake mail", async () => {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-a@example.test",
      wake_to: "muse-a@example.test",
      secret: "secret-a-placeholder",
      allowed_user_id: "111",
      allowed_chat_ids: "123456789",
      resend_api_key: "resend-a-placeholder",
      queue_fetch_secret: QUEUE_SECRET,
    },
    {
      account_id: ACCOUNT_B,
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      secret: "secret-b-placeholder",
      allowed_user_id: "222",
      allowed_chat_ids: "-1001112223334",
      resend_api_key: "resend-b-placeholder",
      queue_fetch_secret: QUEUE_SECRET_B,
    },
  ]);
  const a = world.get(ACCOUNT_A);
  const b = world.get(ACCOUNT_B);

  // A 在线（只对 A 发 presence）；B 从未上报在线。
  const ok = await presencePost(a, `/presence/${ACCOUNT_A}`);
  assert.equal(ok.response.status, 200);

  await sendWebhook(
    a,
    makeMessageUpdate({
      update_id: 3060,
      user_id: 111,
      message_id: 61,
      text: "only-a-online",
    }),
    { secret: "secret-a-placeholder" },
  );
  await sendWebhook(
    b,
    makeMessageUpdate({
      update_id: 3060,
      user_id: 222,
      chat_id: -1001112223334,
      chat_type: "supergroup",
      message_id: 62,
      text: "only-b-offline",
    }),
    { path: `/webhook/${ACCOUNT_B}`, secret: "secret-b-placeholder" },
  );

  await advance(a, T0 + 9000);
  await advance(b, T0 + 9000);

  assert.equal(a.fetchMock.resendCalls.length, 0);
  const listA = await queueGet(a, `/queue/${ACCOUNT_A}`);
  assert.equal(listA.body.length, 1);
  assert.equal(listA.body[0].mail_skipped_presence, true);
  assert.match(listA.body[0].text, /only-a-online/);

  const emailsB = deliveredEmails(b.fetchMock);
  assert.equal(emailsB.length, 1);
  assert.match(emailsB[0].text, /only-b-offline/);
  assert.doesNotMatch(emailsB[0].text, /only-a-online/);
  const listB = await queueGet(b, `/queue/${ACCOUNT_B}`, {
    auth: `Bearer ${QUEUE_SECRET_B}`,
  });
  assert.equal(listB.body.length, 1);
  assert.equal(listB.body[0].mail_skipped_presence, false);
  assert.equal(listB.body[0].email_sent, true);

  // A 的 presence secret 不能用于 B 路径，且不会改变 B 的在线状态。
  const cross = await presencePost(a, `/presence/${ACCOUNT_B}`);
  assert.equal(cross.response.status, 401);
  const stateB = await readState(b);
  assert.equal(stateB.last_presence_at, null);
});

test("multiple online flushes accumulate skipped batches in queue without sending any mail", async () => {
  const harness = createHarness();

  await presencePost(harness, `/presence/${ACCOUNT_A}`);
  for (let i = 0; i < 3; i += 1) {
    await sendWebhook(
      harness,
      makeMessageUpdate({
        update_id: 3070 + i,
        message_id: 70 + i,
        text: `online-burst-${i}`,
      }),
    );
    await advance(harness, harness.clock.now() + 9000);
    // 每次冲刷后重新上报 presence，保持在在线窗口内。
    await presencePost(harness, `/presence/${ACCOUNT_A}`);
  }

  assert.equal(harness.fetchMock.resendCalls.length, 0);
  const list = await queueGet(harness, `/queue/${ACCOUNT_A}`);
  assert.equal(list.body.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(list.body[i].mail_skipped_presence, true);
    assert.equal(list.body[i].email_sent, false);
    assert.match(list.body[i].text, new RegExp(`online-burst-${i}`));
  }
});

test("health stays unchanged in v2.3: no presence fields, version bumped", async () => {
  const harness = createHarness();
  await presencePost(harness, `/presence/${ACCOUNT_A}`);

  const response = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/health", { method: "GET" }),
    harness.env,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.version, VERSION);
  assert.equal(body.version, "3.15.0");
  assert.equal(typeof body.alerts_enabled, "boolean");
  assert.deepEqual(Object.keys(body).sort(), [
    "accounts",
    "alerts_enabled",
    "group_chat_enabled",
    "mode",
    "ok",
    "private_fast_lane",
    "service",
    "status",
    "time",
    "version",
    "wake_gas_enabled",
  ]);
  assert.deepEqual(body.accounts.items, [{ account_id: "acct-a", enabled: true }]);
});
