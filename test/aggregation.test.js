import test from "node:test";
import assert from "node:assert/strict";

import {
  T0,
  advance,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

test("debounce: first message opens 9s window; a new message resets it and both merge into one email", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 701, message_id: 1, text: "first-message" }),
  );
  assert.equal(harness.storage.alarm, T0 + 9000);

  await advance(harness, T0 + 5000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 702, message_id: 2, text: "second-message" }),
  );
  assert.equal(harness.storage.alarm, T0 + 14000);

  await advance(harness, T0 + 13999);
  assert.equal(deliveredEmails(harness.fetchMock).length, 0);

  await advance(harness, T0 + 14000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].subject.startsWith("[TG唤醒][需回复][BRIDGE][acct-a] 2条 "), true);
  assert.match(emails[0].text, /MESSAGE_COUNT: 2/);
  assert.match(emails[0].text, /BATCH_PART: 1\/1/);
  assert.match(emails[0].text, /CREATED_AT: 2027-01-15T08:00:14\.000Z/);
  const firstIndex = emails[0].text.indexOf("first-message");
  const secondIndex = emails[0].text.indexOf("second-message");
  assert.ok(firstIndex > -1 && secondIndex > firstIndex, "messages keep arrival order");
});

test("debounce cap: continuous messages still flush at the 30s ceiling", async () => {
  const harness = createHarness();
  // 每 5 秒一条（间隔 < 9 秒去抖），计时不断重置，但必须在 30 秒封顶时发出。
  const offsets = [0, 5000, 10000, 15000, 20000, 25000];

  for (let i = 0; i < offsets.length; i += 1) {
    await advance(harness, T0 + offsets[i]);
    await sendWebhook(
      harness,
      makeMessageUpdate({
        update_id: 710 + i,
        message_id: 10 + i,
        text: `burst-message-${i}`,
      }),
    );
    assert.ok(
      harness.storage.alarm <= T0 + 30000,
      `alarm must never exceed 30s cap, got ${harness.storage.alarm - T0}`,
    );
  }
  assert.equal(harness.storage.alarm, T0 + 30000);

  await advance(harness, T0 + 29999);
  assert.equal(deliveredEmails(harness.fetchMock).length, 0);

  await advance(harness, T0 + 30000);
  await advance(harness, T0 + 30000 + 76000);
  const emails = deliveredEmails(harness.fetchMock);
  // v3.14.1 邮件头加执行指令行后正文预算略减，6 条可能拆 2 批；总量必须齐。
  assert.ok(emails.length >= 1);
  const totalCount = emails.reduce(
    (sum, e) => sum + Number(/MESSAGE_COUNT: (\d+)/.exec(e.text)?.[1] || 0),
    0,
  );
  assert.equal(totalCount, 6);
  const allText = emails.map((e) => e.text).join("\n");
  for (let i = 0; i < offsets.length; i += 1) {
    assert.match(allText, new RegExp(`burst-message-${i}`));
  }
});

test("cooldown: messages during 75s cooldown accumulate and merge at cooldown end", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 720, message_id: 20, text: "wake-one" }),
  );
  await advance(harness, T0 + 9000);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);

  let state = await readState(harness);
  assert.equal(state.cooldown_until, T0 + 9000 + 75000);

  await advance(harness, T0 + 10000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 721, message_id: 21, text: "cool-msg-1" }),
  );
  assert.equal(harness.storage.alarm, T0 + 84000);

  await advance(harness, T0 + 20000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 722, message_id: 22, text: "cool-msg-2" }),
  );
  assert.equal(harness.storage.alarm, T0 + 84000);

  await advance(harness, T0 + 83999);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);

  await advance(harness, T0 + 84000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 2);
  assert.match(emails[1].text, /MESSAGE_COUNT: 2/);
  assert.match(emails[1].text, /cool-msg-1/);
  assert.match(emails[1].text, /cool-msg-2/);
  assert.match(emails[1].text, /CREATED_AT: 2027-01-15T08:01:24\.000Z/);
  state = await readState(harness);
  assert.equal(state.cooldown_until, T0 + 84000 + 75000);
});

test("cooldown: a message arriving near cooldown end is released at cooldown end, not after extra debounce", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 730, message_id: 30, text: "wake-one" }),
  );
  await advance(harness, T0 + 9000);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);

  await advance(harness, T0 + 80000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 731, message_id: 31, text: "late-in-cooldown" }),
  );
  // 单看去抖要到 89s，但它在冷却期内到达，应在 84s 冷却结束时合并发出。
  assert.equal(harness.storage.alarm, T0 + 84000);

  await advance(harness, T0 + 83999);
  assert.equal(deliveredEmails(harness.fetchMock).length, 1);

  await advance(harness, T0 + 84000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 2);
  assert.match(emails[1].text, /late-in-cooldown/);
  assert.match(emails[1].text, /CREATED_AT: 2027-01-15T08:01:24\.000Z/);
});

test("/wake flushes queue immediately, including bypassing cooldown", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 740, message_id: 40, text: "queued-before-wake" }),
  );
  assert.equal(harness.storage.alarm, T0 + 9000);

  await advance(harness, T0 + 1000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 741, message_id: 41, text: "/wake" }),
  );
  assert.equal(harness.storage.alarm, T0 + 1001);

  await advance(harness, T0 + 1001);
  let emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /MESSAGE_COUNT: 2/);
  assert.match(emails[0].text, /queued-before-wake/);
  assert.match(emails[0].text, /command: \/wake/);
  assert.match(emails[0].text, /command_trusted: true/);
  assert.match(emails[0].text, /CREATED_AT: 2027-01-15T08:00:01\.001Z/);

  let state = await readState(harness);
  assert.equal(state.cooldown_until, T0 + 1001 + 75000);

  // 冷却期内再次 /wake：仍要立即冲刷，不等冷却结束。
  await advance(harness, T0 + 20000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 742, message_id: 42, text: "cool-queued" }),
  );
  assert.equal(harness.storage.alarm, T0 + 76001);

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 743, message_id: 43, text: "/wake" }),
  );
  assert.equal(harness.storage.alarm, T0 + 20001);

  await advance(harness, T0 + 20001);
  emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 2);
  assert.match(emails[1].text, /MESSAGE_COUNT: 2/);
  assert.match(emails[1].text, /cool-queued/);
  assert.match(emails[1].text, /CREATED_AT: 2027-01-15T08:00:20\.001Z/);
  state = await readState(harness);
  assert.equal(state.cooldown_until, T0 + 20001 + 75000);
});

test("/stop sets stop flag, flushes immediately, and annotates the wake email; next batch is normal", async () => {
  const harness = createHarness();

  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 750, message_id: 50, text: "work-in-progress" }),
  );
  await advance(harness, T0 + 1000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 751, message_id: 51, text: "/stop" }),
  );
  let state = await readState(harness);
  assert.equal(state.stop_seq, 1);
  assert.equal(harness.storage.alarm, T0 + 1001);

  await advance(harness, T0 + 1001);
  let emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /STOP_FLAG: true/);
  assert.match(emails[0].text, /STOP_MARKER: >>> \[STOP\] 主人发送了 \/stop/);
  assert.match(emails[0].text, /is_stop_command: true/);
  assert.match(emails[0].text, /command: \/stop/);
  assert.match(emails[0].text, /command_trusted: true/);
  state = await readState(harness);
  assert.equal(state.stop_seq, 1);
  assert.equal(state.stop_acked_seq, 1);

  await advance(harness, T0 + 20000);
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 752, message_id: 52, text: "after-stop-normal" }),
  );
  await advance(harness, T0 + 76001);
  emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 2);
  assert.match(emails[1].text, /STOP_FLAG: false/);
  assert.match(emails[1].text, /STOP_MARKER: -/);
  assert.match(emails[1].text, /after-stop-normal/);
});

test("/stop alone immediately emits a stop-annotated wake email", async () => {
  const harness = createHarness();
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 760, message_id: 60, text: "/stop" }),
  );
  assert.equal(harness.storage.alarm, T0 + 1);
  await advance(harness, T0 + 1);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /STOP_FLAG: true/);
  assert.match(emails[0].text, /MESSAGE_COUNT: 1/);
});
