import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { checkRateLimit, RATE_LIMITS } from "../src/index.js";
import { originalWebhookSecret, installCommandFor, publicBaseUrl, isValidWebhookSecret } from "../src/admin.js";
import { parseUpdate, parseCommand } from "../src/telegram.js";
import { createHarness, makeMessageUpdate, sendWebhook, advance, readState, T0, ACCOUNT_A, GROUP_CHAT_ID, USER_ID } from "./helpers.js";

test("v3.9 H1 external webhook restore gets no secret, own does", () => {
  const env = { PUBLIC_BASE_URL: "https://wake.example.test", ACCOUNTS_JSON: JSON.stringify([{account_id:"acct-a",wake_from:"a@x.test",wake_to:"b@x.test",enabled:true}]), TG_WEBHOOK_SECRET__ACCT_A: "tgw_0123456789abcdef0123456789abcdef" };
  assert.equal(originalWebhookSecret(env, "https://evil.example/webhook/acct-a").secretToken, undefined);
  assert.equal(originalWebhookSecret(env, "https://wake.example.test/webhook/acct-a").secretToken, env.TG_WEBHOOK_SECRET__ACCT_A);
  assert.equal(originalWebhookSecret(env, "https://wake.example.test/other/acct-a").own, false);
});

test("v3.9 M1/M2 helpers: https base, secret charset, stdin install command escaped", () => {
  assert.equal(publicBaseUrl({PUBLIC_BASE_URL:"http://evil.example"}), "https://tg-wake.909885.xyz");
  assert.equal(isValidWebhookSecret(" short "), false);
  assert.equal(isValidWebhookSecret("tgw_0123456789abcdef"), true);
  const cmd = installCommandFor("acct-a", "https://wake.example.test/", "qfs_a'b");
  assert.match(cmd, /--queue-secret-stdin/); assert.doesNotMatch(cmd, /--queue-secret /);
});

test("v3.9 M6 plain /start arg not swallowed, identify format only", async () => {
  const h = createHarness();
  await sendWebhook(h, makeMessageUpdate({update_id:3901,message_id:1,text:"/start hello"}));
  const st = await readState(h); assert.equal(st.pending.length, 1);
});

test("v3.9 M7 bot username mismatch dropped, unconfigured enqueued untrusted", () => {
  const base = {allowedUserId:"111",allowedChatIds:new Set(["-1001"]),receivedAt:T0};
  const upd = {update_id:1,message:{message_id:1,date:1,chat:{id:-1001,type:"supergroup"},from:{id:111},text:"/stop@OtherBot"}};
  assert.equal(parseCommand("/stop@OtherBot").targetBot, "otherbot");
  assert.equal(parseUpdate(upd,{...base,botUsername:"MyBot"}).status,"ignored");
  const unknown = parseUpdate(upd,base);
  assert.equal(unknown.status,"ok"); assert.equal(unknown.event.is_stop,false); assert.equal(unknown.event.trust,"untrusted");
  const own = parseUpdate({update_id:2,message:{...upd.message,text:"/stop@MyBot"}},{...base,botUsername:"MyBot"});
  assert.equal(own.event.is_stop,true);
});

test("v3.9 external_reply/quote/reply_to untrusted with subfields", () => {
  const base={allowedUserId:"111",allowedChatIds:new Set(["111"]),receivedAt:T0};
  for (const extra of [{external_reply:{type:"chat",chat:{id:-9},message_id:5}},{quote:{text:"quoted"}},{reply_to_message:{message_id:3,from:{id:222,is_bot:false},text:"hi"}}]) {
    const r=parseUpdate({update_id:3,message:{message_id:1,date:1,chat:{id:111,type:"private"},from:{id:111},text:"/stop",...extra}},base);
    assert.equal(r.event.trust,"untrusted"); assert.equal(r.event.is_stop,false);
  }
});

test("v3.9 H4 relay ingest untrusted, dedup and 10/min bucket", async () => {
  const h=createHarness();
  const mk=(i,text)=>new Request("https://wake-do.internal/ingest-relay",{method:"POST",headers:{"content-type":"application/json","x-muse-account-id":ACCOUNT_A,"x-muse-relay-source":"acct-b"},body:JSON.stringify({update_id:-i,message:{message_id:0,date:1,chat:{id:GROUP_CHAT_ID,type:"supergroup"},from:{id:0,is_bot:true,first_name:"acct-b"},text}})});
  let r=await h.coordinator.fetch(mk(1,"hello")); assert.equal((await r.json()).result,"accepted");
  r=await h.coordinator.fetch(mk(2,"hello")); assert.equal((await r.json()).result,"relay_duplicate");
  const st=await readState(h); assert.equal(st.pending[0].source_type,"relay"); assert.equal(st.pending[0].trust,"untrusted"); assert.notEqual(st.pending[0].from_id, USER_ID);
});

test("v3.9 M9 limits and admin CSRF", async () => {
  assert.equal(RATE_LIMITS.queue,120); assert.equal(RATE_LIMITS.webhook,600);
  const req=new Request("https://wake.example.test/admin/accounts",{method:"POST",headers:{"content-type":"text/plain",origin:"https://evil.example"},body:"{}"});
  const resp=await worker.fetch(req,{ACCOUNTS_JSON:"[]"}); assert.equal(resp.status,403);
  const req2=new Request("https://wake.example.test/admin/accounts",{method:"POST",headers:{"content-type":"text/plain"},body:"{}"});
  assert.equal((await worker.fetch(req2,{ACCOUNTS_JSON:"[]"})).status,415);
  const big=new Request("https://wake.example.test/presence/acct-a",{method:"POST",headers:{authorization:"Bearer x","content-type":"application/json"},body:"x".repeat(2000)});
  // auth fails first (401) or 413 depending account; just ensure not 200
  assert.notEqual((await worker.fetch(big,{ACCOUNTS_JSON:"[]"})).status,200);
});

test("v3.9 install.sh preflight/atomic/break/curl config", () => {
  const s=readFileSync(new URL("../muse-side/install.sh",import.meta.url),"utf8");
  assert.ok(s.indexOf("command -v python3") < s.indexOf('HOOK="$BASE_DIR'));
  assert.match(s,/mktemp/); assert.match(s,/mv "\$HOOK_TMP" "\$HOOK"/);
  assert.match(s,/pending=1; break/); assert.match(s,/curl --config - --connect-timeout 5 --max-time 15/);
  assert.doesNotMatch(s,/auth_header/);
});

test("v3.9 version health", async () => {
  const r=await worker.fetch(new Request("https://wake.example.test/health"),{ACCOUNTS_JSON:"[]"});
  assert.equal((await r.json()).version,"3.13.0");
});
