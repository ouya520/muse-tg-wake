import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.js";
import { isGroupOnlyBatch } from "../src/durable-object.js";
import {
  GROUP_CHAT_ID,
  PRIVATE_CHAT_ID,
  USER_ID,
  advance,
  createHarness,
  deliveredEmails,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

test("群聊开关默认关，GROUP_CHAT_ENABLED=1 可恢复", () => {
  assert.equal(loadConfig({}).groupChatEnabled, false);
  assert.equal(loadConfig({ GROUP_CHAT_ENABLED: "1" }).groupChatEnabled, true);
  assert.equal(loadConfig({ GROUP_CHAT_ENABLED: "0" }).groupChatEnabled, false);
});

test("群停用：群消息不入队不唤醒，私聊完全正常", async () => {
  const harness = createHarness({ env: { GROUP_CHAT_ENABLED: "0" } });
  const group = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 201,
      message_id: 1,
      user_id: USER_ID,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      text: "group-marker-should-be-ignored",
    }),
  );
  assert.equal(group.response.status, 200);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.alarm, null);

  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 202,
      message_id: 2,
      user_id: USER_ID,
      chat_id: PRIVATE_CHAT_ID,
      text: "private-marker-normal",
    }),
  );
  await advance(harness, harness.clock.now() + 120_000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.ok(emails.some((e) => JSON.stringify(e).includes("private-marker-normal")));
  assert.ok(!emails.some((e) => JSON.stringify(e).includes("group-marker")));
  const state = await readState(harness);
  assert.ok(state.recent_batches.length >= 1);
  assert.ok(state.recent_batches.every((b) => !isGroupOnlyBatch(b)));
});

test("旧队列纯群批次判定：chat_types 与旧正文扫描，混合批次保留", () => {
  assert.equal(isGroupOnlyBatch({ chat_types: ["supergroup"] }), true);
  assert.equal(isGroupOnlyBatch({ chat_types: ["private", "supergroup"] }), false);
  assert.equal(
    isGroupOnlyBatch({ text: "chat_type: 群 (supergroup)\nhello" }),
    true,
  );
  assert.equal(
    isGroupOnlyBatch({ text: "chat_type: 私聊 (private)\nchat_type: 群 (group)" }),
    false,
  );
  assert.equal(isGroupOnlyBatch({ text: "no marker" }), false);
});
