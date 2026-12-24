import assert from "node:assert/strict";
import test from "node:test";

import { buildBatches } from "../src/mail.js";
import { parseUpdate } from "../src/telegram.js";
import { GROUP_CHAT_ID, PRIVATE_CHAT_ID, T0, USER_ID, makeMessageUpdate } from "./helpers.js";

function event(text, chatId = PRIVATE_CHAT_ID, chatType = "private") {
  const parsed = parseUpdate(
    makeMessageUpdate({
      update_id: 501,
      message_id: 1,
      user_id: USER_ID,
      chat_id: chatId,
      chat_type: chatType,
      text,
    }),
    { allowedUserId: String(USER_ID), allowedChatIds: new Set([String(PRIVATE_CHAT_ID), String(GROUP_CHAT_ID)]), receivedAt: T0 },
  );
  assert.equal(parsed.status, "ok");
  return parsed.event;
}

test("唤醒邮件顶部执行指令 + 主题需回复标记", () => {
  const [batch] = buildBatches([event("测试")], { accountId: "acct-a", now: T0 });
  assert.match(batch.subject, /^\[TG唤醒\]\[需回复\]\[BRIDGE\]\[acct-a\] 1条 /);
  const lines = batch.text.split("\n");
  assert.equal(lines[0], "===== MUSE TG WAKE =====");
  assert.match(lines[1], /^ACTION_REQUIRED: 必须执行勿只看/);
  assert.match(batch.text, /拉队列/);
  assert.match(batch.text, /Telegram回复/);
  assert.match(batch.text, /ack\+seen/);
  assert.match(batch.text, /复查未ack=0/);
  assert.match(batch.text, /DEDUP_RULE: 仅核实已seen\+acked才可判重复不回/);
});

test("/stop 批次指令为停任务不回复，主题 STOP 标记", () => {
  const [batch] = buildBatches([event("/stop")], {
    accountId: "acct-a",
    now: T0,
    stop: true,
    stopSeq: 1,
  });
  assert.match(batch.subject, /^\[TG唤醒\]\[STOP\]\[BRIDGE\]/);
  assert.match(batch.text, /ACTION_REQUIRED: \/stop批次：停当前任务勿回复/);
});
