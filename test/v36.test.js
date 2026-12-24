import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
test("v3.6 reply sends telegram and broadcasts in one call", async () => {
  const accounts = ["acct-a", "acct-b"].map((id) => ({ account_id: id, enabled: true, wake_from: "wake@example.test", wake_to: id + "@muse.ai", mail_channel: "resend" }));
  const ingested = []; let tg = null;
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { tg = { url: String(url), body: JSON.parse(init.body) }; return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200, headers: { "content-type": "application/json" } }); };
  const e = { GROUP_CHAT_ENABLED: "1", ACCOUNTS_JSON: JSON.stringify(accounts),
    QUEUE_FETCH_SECRET__ACCT_A: "qfs-placeholder-a", ALLOWED_USER_ID__ACCT_A: "111", ALLOWED_CHAT_IDS__ACCT_A: "111,-1001", TG_BOT_TOKEN__ACCT_A: "bot-token-placeholder",
    QUEUE_FETCH_SECRET__ACCT_B: "qfs-placeholder-b", ALLOWED_USER_ID__ACCT_B: "111", ALLOWED_CHAT_IDS__ACCT_B: "111,-1001",
    WAKE_DO: { idFromName: (n) => n, get: (n) => ({ fetch: async (req) => { ingested.push({ name: n, body: await req.json() }); return new Response("{}", { status: 200 }); } }) } };
  try {
    const resp = await worker.fetch(new Request("https://wake.example.test/reply/acct-a", { method: "POST", headers: { authorization: "Bearer qfs-placeholder-a", "content-type": "application/json" }, body: JSON.stringify({ chat_id: -1001, text: "hi all" }) }), e, { waitUntil() {} });
    const body = await resp.json();
    assert.equal(resp.status, 200); assert.equal(body.message_id, 42); assert.deepEqual(body.relayed, ["acct-b"]);
    assert.equal(tg.body.text, "hi all"); assert.match(ingested[0].body.message.text, /群广播·acct-a/);
  } finally { globalThis.fetch = orig; }
});
