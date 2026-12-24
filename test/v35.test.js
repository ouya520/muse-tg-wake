import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
function env() {
  const accounts = ["acct-a", "acct-b"].map((id) => ({ account_id: id, enabled: true, wake_from: "wake@example.test", wake_to: id + "@muse.ai", mail_channel: "resend" }));
  return { GROUP_CHAT_ENABLED: "1", ACCOUNTS_JSON: JSON.stringify(accounts),
    QUEUE_FETCH_SECRET__ACCT_A: "qfs-placeholder-a", ALLOWED_USER_ID__ACCT_A: "111", ALLOWED_CHAT_IDS__ACCT_A: "111,-1001",
    QUEUE_FETCH_SECRET__ACCT_B: "qfs-placeholder-b", ALLOWED_USER_ID__ACCT_B: "111", ALLOWED_CHAT_IDS__ACCT_B: "111,-1001",
    WAKE_DO: { idFromName: (n) => n, get: (n) => ({ fetch: async (req) => { env.last = { name: n, body: await req.json() }; return new Response(JSON.stringify({ ok: true }), { status: 200 }); } }) } };
}
test("v3.5 relay forwards group reply to other account queue", async () => {
  const e = env();
  const resp = await worker.fetch(new Request("https://wake.example.test/relay/acct-a", { method: "POST", headers: { authorization: "Bearer qfs-placeholder-a", "content-type": "application/json" }, body: JSON.stringify({ chat_id: -1001, text: "hello" }) }), e, { waitUntil() {} });
  const body = await resp.json();
  assert.equal(resp.status, 200); assert.deepEqual(body.relayed, ["acct-b"]);
  assert.match(env.last.body.message.text, /群广播·acct-a/);
});
test("v3.5 relay hop limit and bad auth", async () => {
  const e = env();
  const r1 = await worker.fetch(new Request("https://wake.example.test/relay/acct-a", { method: "POST", headers: { authorization: "Bearer qfs-placeholder-a", "content-type": "application/json" }, body: JSON.stringify({ chat_id: -1001, text: "x", hops: 3 }) }), e, { waitUntil() {} });
  assert.deepEqual((await r1.json()).relayed, []);
  const r2 = await worker.fetch(new Request("https://wake.example.test/relay/acct-a", { method: "POST", headers: { authorization: "Bearer wrong", "content-type": "application/json" }, body: "{}" }), e, { waitUntil() {} });
  assert.equal(r2.status, 401);
});
