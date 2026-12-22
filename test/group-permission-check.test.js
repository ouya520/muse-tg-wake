import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runGroupPermissionChecks,
  maskUrl,
  READ_ONLY_METHODS,
} from "../src/group-permission-check.js";

const TOKEN = "123456789:AAFakeTokenForTestsOnly_1234567890";
const BASE = {
  botToken: TOKEN,
  expectedBotId: 123456789,
  expectedUsername: "@dearmuseworkbot",
  expectedWebhookUrl: "https://tg-wake.example.com/telegram/dearmuseworkbot",
  groupChatId: -1001234567890,
  now: 1_800_000_000_000,
};

function mockFetch(handlers, calls = []) {
  return async (url, init) => {
    const method = String(url).split("/").pop();
    calls.push(method);
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected method ${method}`);
    const result = await handler(JSON.parse(init.body ?? "{}"), init);
    if (result instanceof Error) throw result;
    return { status: 200, json: async () => result };
  };
}

const okMe = { ok: true, result: { id: 123456789, is_bot: true, username: "dearmuseworkbot" } };
const okHook = {
  ok: true,
  result: {
    url: "https://tg-wake.example.com/telegram/dearmuseworkbot",
    pending_update_count: 0,
    allowed_updates: ["message"],
    max_connections: 4,
  },
};
const okMember = {
  ok: true,
  result: { status: "administrator", can_delete_messages: true, can_pin_messages: true },
};

test("全部正常：三项 pass，overall pass，只调用只读方法", async () => {
  const calls = [];
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch(
      { getMe: () => okMe, getWebhookInfo: () => okHook, getChatMember: () => okMember },
      calls,
    ),
  });
  assert.equal(r.overall, "pass");
  assert.deepEqual(r.checks.map((c) => c.status), ["pass", "pass", "pass"]);
  assert.ok(calls.every((m) => READ_ONLY_METHODS.includes(m)));
  assert.ok(!calls.includes("setWebhook") && !calls.includes("sendMessage"));
});

test("Bot 身份不一致：getMe fail，其他项不受影响", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => ({ ok: true, result: { id: 999, is_bot: true, username: "otherbot" } }),
      getWebhookInfo: () => okHook,
      getChatMember: () => okMember,
    }),
  });
  assert.equal(r.checks[0].status, "fail");
  assert.match(r.checks[0].reason, /不一致/);
  assert.equal(r.checks[1].status, "pass");
  assert.equal(r.overall, "fail");
});

test("webhook URL 不符：fail 且 URL 打码", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => ({
        ok: true,
        result: { url: "https://evil.example.com/hook?secret=abc123", pending_update_count: 0 },
      }),
      getChatMember: () => okMember,
    }),
  });
  assert.equal(r.checks[1].status, "fail");
  assert.ok(!JSON.stringify(r).includes("abc123"));
});

test("webhook 有积压和 last_error：warn，展示计数与脱敏摘要", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => ({
        ok: true,
        result: {
          url: BASE.expectedWebhookUrl,
          pending_update_count: 17,
          last_error_date: 1_799_999_000,
          last_error_message: `Wrong response from the webhook: 502 token ${TOKEN}`,
          allowed_updates: ["message"],
          max_connections: 4,
        },
      }),
      getChatMember: () => okMember,
    }),
  });
  assert.equal(r.checks[1].status, "warn");
  assert.equal(r.checks[1].details.pending_update_count, 17);
  assert.ok(r.checks[1].details.last_error_at);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test("Bot 普通成员（member）能发消息：pass", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => okHook,
      getChatMember: () => ({ ok: true, result: { status: "member" } }),
    }),
  });
  assert.equal(r.checks[2].status, "pass");
  assert.match(r.checks[2].reason, /普通成员.*能发消息/);
});

test("Bot 被限制无发消息权限：fail 并指出缺什么", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => okHook,
      getChatMember: () => ({
        ok: true,
        result: { status: "restricted", is_member: true, can_send_messages: false },
      }),
    }),
  });
  assert.equal(r.checks[2].status, "fail");
  assert.match(r.checks[2].reason, /can_send_messages/);
});

test("Bot 已被踢出：fail", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => okHook,
      getChatMember: () => ({ ok: true, result: { status: "kicked" } }),
    }),
  });
  assert.equal(r.checks[2].status, "fail");
  assert.match(r.checks[2].reason, /踢出/);
});

test("API 报错部分失败：一项 fail 其他照常", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => ({ ok: false, error_code: 401, description: "Unauthorized" }),
      getChatMember: () => okMember,
    }),
  });
  assert.equal(r.checks[0].status, "pass");
  assert.equal(r.checks[1].status, "fail");
  assert.match(r.checks[1].reason, /401/);
  assert.equal(r.checks[2].status, "pass");
});

test("API 超时降级：该项 fail 报超时", async () => {
  const hang = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/getMe")) return hang(url, init);
    return mockFetch({ getWebhookInfo: () => okHook, getChatMember: () => okMember })(url, init);
  };
  const r = await runGroupPermissionChecks({ ...BASE, fetchImpl, timeoutMs: 20 });
  assert.equal(r.checks[0].status, "fail");
  assert.match(r.checks[0].reason, /超时/);
  assert.equal(r.checks[1].status, "pass");
});

test("响应不含 token：全量序列化无 token、无 secret", async () => {
  const r = await runGroupPermissionChecks({
    ...BASE,
    fetchImpl: mockFetch({
      getMe: () => okMe,
      getWebhookInfo: () => okHook,
      getChatMember: () => okMember,
    }),
  });
  const s = JSON.stringify(r);
  assert.ok(!s.includes(TOKEN));
  assert.ok(!s.includes("AAFakeToken"));
});

test("maskUrl：query 打码、token 形态路径段打码", () => {
  assert.equal(
    maskUrl("https://x.example.com/hook?a=1&b=2"),
    "https://x.example.com/hook?a=***&b=***",
  );
  assert.ok(!maskUrl(`https://api.telegram.org/bot${TOKEN}/getMe`).includes(TOKEN));
});
