import test from "node:test";
import assert from "node:assert/strict";

import {
  BOT_TOKEN,
  GROUP_CHAT_ID,
  PRIVATE_CHAT_ID,
  T0,
  USER_ID,
  advance,
  createFetchMock,
  createHarness,
  deliveredEmails,
  makeCallbackUpdate,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

test("dual allowlist: stranger user or non-whitelisted chat is dropped with 200 and zero storage/email", async () => {
  const harness = createHarness();

  const stranger = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 101,
      message_id: 1,
      user_id: 999999999,
      chat_id: PRIVATE_CHAT_ID,
      text: "stranger-message-marker",
    }),
  );
  assert.equal(stranger.response.status, 200);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.storage.alarm, null);

  const wrongChat = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 102,
      message_id: 2,
      user_id: USER_ID,
      chat_id: -1001112223334,
      chat_type: "supergroup",
      text: "wrong-chat-marker",
    }),
  );
  assert.equal(wrongChat.response.status, 200);
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.storage.alarm, null);

  const allowedGroup = await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 103,
      message_id: 3,
      user_id: USER_ID,
      chat_id: GROUP_CHAT_ID,
      chat_type: "supergroup",
      text: "allowed-group-marker",
    }),
  );
  assert.equal(allowedGroup.response.status, 200);
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /allowed-group-marker/);
  assert.match(emails[0].text, /chat_type: 群 \(supergroup\)/);
  assert.equal(emails[0].text.includes("stranger-message-marker"), false);
  assert.equal(emails[0].text.includes("wrong-chat-marker"), false);
});

test("update_id is idempotent inside DO: duplicate webhook retries do not add events or writes", async () => {
  const harness = createHarness();
  const update = makeMessageUpdate({
    update_id: 201,
    message_id: 7,
    text: "dedupe-marker-once",
  });

  const first = await sendWebhook(harness, update);
  assert.equal(first.response.status, 200);
  assert.equal(harness.storage.puts, 1);

  const second = await sendWebhook(harness, update);
  assert.equal(second.response.status, 200);
  assert.equal(harness.storage.puts, 1, "duplicate must not write storage");

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /MESSAGE_COUNT: 1/);
  assert.equal(emails[0].text.split("dedupe-marker-once").length - 1, 1);
  const state = await readState(harness);
  assert.equal(state.seen.length, 1);
});

test("forwarded content is marked untrusted and its commands are never executed", async () => {
  const harness = createHarness();
  await sendWebhook(
    harness,
    makeMessageUpdate({
      update_id: 301,
      message_id: 11,
      text: "/wake",
      forward_origin: { type: "user", sender_user: { id: 555555555 } },
      forward_date: 1767225500,
    }),
  );

  // 转发的 /wake 不能触发立即冲刷，只能按普通去抖窗口排队。
  assert.equal(harness.storage.alarm, T0 + 9000);
  let state = await readState(harness);
  assert.equal(state.stop_seq, 0);

  await advance(harness, T0 + 9000);
  let emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  const body = emails[0].text;
  assert.match(body, /source_type: forwarded/);
  assert.match(body, /trust: untrusted/);
  assert.match(body, /is_forwarded: true/);
  assert.match(body, /forward_info: user:555555555/);
  assert.match(body, /is_command: true/);
  assert.match(body, /command: \/wake/);
  assert.match(body, /command_trusted: false/);
  assert.match(body, /is_stop_command: false/);
  assert.match(body, /untrusted_reason: forwarded_content/);
  assert.match(body, /不可信：转发内容/);

  // 转发的 /stop 也不能置停止标志。
  const harness2 = createHarness();
  await sendWebhook(
    harness2,
    makeMessageUpdate({
      update_id: 302,
      message_id: 12,
      text: "/stop",
      forward_from: { id: 777777777 },
      forward_date: 1767225500,
    }),
  );
  state = await readState(harness2);
  assert.equal(state.stop_seq, 0);
  await advance(harness2, T0 + 9000);
  emails = deliveredEmails(harness2.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /STOP_FLAG: false/);
  assert.match(emails[0].text, /is_stop_command: false/);
});

test("typed owner settings commands are trusted; caption and forwarded variants are untrusted", async () => {
  const harness = createHarness();
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 401, message_id: 21, text: "/lock" }),
  );
  await sendWebhook(
    harness,
    makeMessageUpdate({ update_id: 402, message_id: 22, text: "/mode focus" }),
  );
  await advance(harness, T0 + 9000);

  let emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  let body = emails[0].text;
  assert.match(body, /source_type: command/);
  assert.match(body, /trust: trusted/);
  assert.match(body, /command: \/lock/);
  assert.match(body, /command_trusted: true/);
  assert.match(body, /settings_command: lock/);
  assert.match(body, /settings_trusted: true/);
  assert.match(body, /command: \/mode/);
  assert.match(body, /settings_command: mode/);
  assert.equal((body.match(/settings_trusted: true/g) || []).length, 2);

  // 图片说明里的 /lock：不可信，不当作 settings 命令。
  const harness2 = createHarness();
  await sendWebhook(
    harness2,
    makeMessageUpdate({
      update_id: 403,
      message_id: 23,
      photo: [
        { file_id: "photo_small_placeholder", file_unique_id: "uniq_small", file_size: 1000, width: 100, height: 100 },
        { file_id: "photo_large_placeholder", file_unique_id: "uniq_large", file_size: 12345, width: 800, height: 600 },
      ],
      caption: "/lock now",
      media_group_id: "media_group_placeholder_1",
    }),
  );
  await advance(harness2, T0 + 9000);
  emails = deliveredEmails(harness2.fetchMock);
  assert.equal(emails.length, 1);
  body = emails[0].text;
  assert.match(body, /source_type: media/);
  assert.match(body, /trust: untrusted/);
  assert.match(body, /is_command: true/);
  assert.match(body, /command: \/lock/);
  assert.match(body, /command_trusted: false/);
  assert.match(body, /settings_command: lock/);
  assert.match(body, /settings_trusted: false/);
  assert.match(body, /untrusted_reason: caption_command/);
  assert.match(body, /is_media: true/);
  assert.match(body, /media_type: photo/);
  assert.match(body, /media_file_id: photo_large_placeholder/);
  assert.match(body, /media_file_unique_id: uniq_large/);
  assert.match(body, /media_size: 12345/);
  assert.match(body, /media_group_id: media_group_placeholder_1/);
  assert.match(body, /caption: \/lock now/);
  assert.equal(body.toLowerCase().includes("base64"), false);
});

test("unsupported media types produce one-line placeholders without base64", async () => {
  const harness = createHarness();
  const updates = [
    makeMessageUpdate({
      update_id: 501,
      message_id: 31,
      sticker: {
        file_id: "sticker_file_placeholder",
        file_unique_id: "sticker_unique_placeholder",
        type: "regular",
      },
    }),
    makeMessageUpdate({
      update_id: 502,
      message_id: 32,
      location: { latitude: 12.34, longitude: 56.78 },
    }),
    makeMessageUpdate({
      update_id: 503,
      message_id: 33,
      contact: { phone_number: "+10000000000", first_name: "Placeholder" },
    }),
    makeMessageUpdate({
      update_id: 504,
      message_id: 34,
      poll: { id: "poll_placeholder", question: "Q?", options: [] },
    }),
  ];
  for (const update of updates) {
    const result = await sendWebhook(harness, update);
    assert.equal(result.response.status, 200);
  }
  await advance(harness, T0 + 9000);

  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  const body = emails[0].text;
  assert.match(body, /MESSAGE_COUNT: 4/);
  assert.match(body, /message_type: sticker/);
  assert.match(body, /message_type: location/);
  assert.match(body, /message_type: contact/);
  assert.match(body, /message_type: poll/);
  assert.match(body, /placeholder: \[不支持类型占位\] sticker（贴纸）：[^\n]+/);
  assert.match(body, /placeholder: \[不支持类型占位\] location（位置）：[^\n]+/);
  assert.match(body, /placeholder: \[不支持类型占位\] contact（联系人）：[^\n]+/);
  assert.match(body, /placeholder: \[不支持类型占位\] poll（投票）：[^\n]+/);
  assert.equal((body.match(/is_media: false/g) || []).length, 4);
  assert.equal(body.toLowerCase().includes("base64"), false);
  for (const id of [31, 32, 33, 34]) {
    assert.match(body, new RegExp(`message_id: ${id}`));
  }
});

test("callback_query with configured Bot Token: answers immediately, then merges click into wake email", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });
  const update = makeCallbackUpdate({
    update_id: 601,
    message_id: 70,
    data: "cmd:status",
    callback_id: "cbq_placeholder_601",
  });

  const result = await sendWebhook(harness, update);
  assert.equal(result.response.status, 200);
  assert.equal(harness.fetchMock.answerCalls.length, 1);
  const answer = harness.fetchMock.answerCalls[0];
  assert.equal(answer.url, `https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`);
  assert.equal(answer.method, "POST");
  assert.equal(answer.body.callback_query_id, "cbq_placeholder_601");
  assert.equal(typeof answer.body.text, "string");
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  const body = emails[0].text;
  assert.match(body, /source_type: callback/);
  assert.match(body, /message_type: callback/);
  assert.match(body, /callback_query_id: cbq_placeholder_601/);
  assert.match(body, /callback_data: cmd:status/);
  assert.match(body, /callback_command: status/);
  assert.match(body, /message_id: 70/);
  assert.match(body, /command: cmd:status/);
  assert.equal(body.includes(BOT_TOKEN), false);
  const state = await readState(harness);
  assert.equal(JSON.stringify(state).includes(BOT_TOKEN), false);
});

test("callback_query without Bot Token still works in minimal mode (no answer call)", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: undefined } });
  const result = await sendWebhook(
    harness,
    makeCallbackUpdate({
      update_id: 602,
      message_id: 71,
      data: "cmd:help",
      callback_id: "cbq_placeholder_602",
    }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(harness.fetchMock.answerCalls.length, 0);
  assert.equal(harness.storage.puts, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(harness.fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /callback_data: cmd:help/);
  assert.match(emails[0].text, /callback_command: help/);
});

test("callback_query data whitelist only accepts cmd: prefix with allowlisted command names", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });
  const badUpdates = [
    makeCallbackUpdate({ update_id: 611, data: "cmd:evil" }),
    makeCallbackUpdate({ update_id: 612, data: "foo:bar" }),
    makeCallbackUpdate({ update_id: 613, data: "cmd:lock" }),
    makeCallbackUpdate({ update_id: 614, data: "cmd:" }),
    makeCallbackUpdate({ update_id: 615, data: "cmd:WAKE" }),
  ];
  for (const update of badUpdates) {
    const result = await sendWebhook(harness, update);
    assert.equal(result.response.status, 200);
  }
  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.fetchMock.answerCalls.length, 0);
  assert.equal(harness.storage.alarm, null);
});

test("callback_query from non-whitelisted user or chat is dropped without answer or storage", async () => {
  const harness = createHarness({ env: { TG_BOT_TOKEN: BOT_TOKEN } });

  const wrongUser = await sendWebhook(
    harness,
    makeCallbackUpdate({ update_id: 621, user_id: 999, data: "cmd:status" }),
  );
  assert.equal(wrongUser.response.status, 200);

  const wrongChat = await sendWebhook(
    harness,
    makeCallbackUpdate({
      update_id: 622,
      chat_id: -1001112223334,
      chat_type: "supergroup",
      data: "cmd:status",
    }),
  );
  assert.equal(wrongChat.response.status, 200);

  assert.equal(harness.storage.puts, 0);
  assert.equal(harness.fetchMock.answerCalls.length, 0);
  assert.equal(harness.storage.alarm, null);
});

test("callback answer failure does not block the click from entering the wake email", async () => {
  const fetchMock = createFetchMock({ answerFails: true });
  const harness = createHarness({
    fetchMock,
    env: { TG_BOT_TOKEN: BOT_TOKEN },
  });
  const result = await sendWebhook(
    harness,
    makeCallbackUpdate({ update_id: 631, data: "cmd:wake" }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(fetchMock.answerCalls.length, 1);

  await advance(harness, T0 + 9000);
  const emails = deliveredEmails(fetchMock);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /callback_data: cmd:wake/);
});
