import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.js";
import {
  PRIVATE_CHAT_ID,
  USER_ID,
  advance,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

test("快速通道默认开，PRIVATE_FAST_LANE=0 关回旧参数", () => {
  assert.equal(loadConfig({}).privateFastLane, true);
  assert.equal(loadConfig({ PRIVATE_FAST_LANE: "0" }).privateFastLane, false);
  assert.equal(loadConfig({}).privateFastLaneMaxPerMin, 30);
});

test("私聊立即成批：不等去抖/冷却，连发第二条不被挡", async () => {
  const harness = createHarness({ env: { PRIVATE_FAST_LANE: "1" } });
  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 301,
      message_id: 1,
      user_id: USER_ID,
      chat_id: PRIVATE_CHAT_ID,
      text: "fast-one",
    }),
  );
  // 不推进时钟到去抖/冷却，只触发已排定的立即 alarm。
  await advance(harness, harness.clock.now() + 1);
  let state = await readState(harness);
  assert.equal(state.pending.length, 0);
  assert.equal(state.recent_batches.length, 1);

  // 冷却窗口内紧接着第二条：仍立即成批，不被前一条冷却挡住。
  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 302,
      message_id: 2,
      user_id: USER_ID,
      chat_id: PRIVATE_CHAT_ID,
      text: "fast-two",
    }),
  );
  await advance(harness, harness.clock.now() + 1);
  state = await readState(harness);
  assert.equal(state.pending.length, 0);
  assert.equal(state.recent_batches.length, 2);
  const emails = deliveredEmails(harness.fetchMock);
  assert.ok(emails.some((e) => JSON.stringify(e).includes("fast-one")));
  assert.ok(emails.some((e) => JSON.stringify(e).includes("fast-two")));
});

test("防滥用上限：超每分钟上限回落攒批不丢消息", async () => {
  const harness = createHarness({
    env: { PRIVATE_FAST_LANE: "1", PRIVATE_FAST_LANE_MAX_PER_MIN: "1" },
  });
  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 401,
      message_id: 1,
      user_id: USER_ID,
      chat_id: PRIVATE_CHAT_ID,
      text: "cap-one",
    }),
  );
  await advance(harness, harness.clock.now() + 1);
  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 402,
      message_id: 2,
      user_id: USER_ID,
      chat_id: PRIVATE_CHAT_ID,
      text: "cap-two-queued",
    }),
  );
  const state = await readState(harness);
  // 第二条超上限：留在 pending 走旧去抖/冷却，不丢。
  assert.equal(state.pending.length, 1);
});
