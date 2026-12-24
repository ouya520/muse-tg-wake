import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

function envWith(ingested) {
  const accounts = ["acct-a", "acct-b"].map((id) => ({ account_id: id, enabled: true, wake_from: "wake@example.test", wake_to: id + "@muse.ai", mail_channel: "resend" }));
  return { GROUP_CHAT_ENABLED: "1", ACCOUNTS_JSON: JSON.stringify(accounts),
    QUEUE_FETCH_SECRET__ACCT_A: "qfs-a", ALLOWED_USER_ID__ACCT_A: "111", ALLOWED_CHAT_IDS__ACCT_A: "111,-1001", TG_BOT_TOKEN__ACCT_A: "bot-a",
    QUEUE_FETCH_SECRET__ACCT_B: "qfs-b", ALLOWED_USER_ID__ACCT_B: "111", ALLOWED_CHAT_IDS__ACCT_B: "111,-1001",
    WAKE_DO: { idFromName: (n) => n, get: (n) => ({ fetch: async (req) => { ingested.push({ name: n, body: await req.json() }); return new Response("{}", { status: 200 }); } }) } };
}
async function call(path, body, ingested) {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const resp = await worker.fetch(new Request("https://wake.example.test" + path, { method: "POST", headers: { authorization: "Bearer qfs-a", "content-type": "application/json" }, body: JSON.stringify(body) }), envWith(ingested), { waitUntil() {} });
    return { status: resp.status, body: await resp.json() };
  } finally { globalThis.fetch = orig; }
}
test("v3.8 private reply is sent but never broadcast", async () => {
  const ingested = [];
  const r = await call("/reply/acct-a", { chat_id: 111, text: "private hi" }, ingested);
  assert.equal(r.status, 200); assert.deepEqual(r.body.relayed, []); assert.equal(ingested.length, 0);
});
test("v3.8 relay private chat not broadcast, group negative hops clamped", async () => {
  const ingested = [];
  const priv = await call("/relay/acct-a", { chat_id: 111, text: "secret" }, ingested);
  assert.deepEqual(priv.body.relayed, []); assert.equal(ingested.length, 0);
  const grp = await call("/relay/acct-a", { chat_id: -1001, text: "group hi", hops: -5 }, ingested);
  assert.deepEqual(grp.body.relayed, ["acct-b"]);
  assert.match(ingested[0].body.message.text, /hops=1/);
  assert.ok(ingested[0].body.update_id < 0);
});
test("v3.8 install.sh acks only after handler success", () => {
  const s = readFileSync(new URL("../muse-side/install.sh", import.meta.url), "utf8");
  assert.match(s, /if trigger_wake/);
  assert.match(s, /left unacked/);
  assert.match(s, /only report presence when queue is clean/);
});
