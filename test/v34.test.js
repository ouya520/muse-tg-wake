import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
const ADMIN_SECRET = "admin-secret-placeholder-v34";
function jsonResponse(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }
function env() { return { ACCOUNTS_JSON: JSON.stringify([{ account_id: "acct-a", enabled: true, wake_from: "wake@example.test", wake_to: "a@muse.ai", mail_channel: "resend" }]), ADMIN_SECRET, CF_API_TOKEN: "cf-token-placeholder-v34", CF_ACCOUNT_ID: "cf-account-placeholder", CF_WORKER_NAME: "wake-worker-placeholder", PUBLIC_BASE_URL: "https://wake.example.test" }; }
async function call(path, opts = {}) {
  const puts = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const t = String(url); const m = init.method || "GET";
    if (t.endsWith("/settings") && m === "GET") return jsonResponse({ success: true, result: { bindings: [] } });
    if (t.includes("/secrets") && m === "PUT") { puts.push(JSON.parse(init.body)); return jsonResponse({ success: true, result: {} }); }
    return jsonResponse({ ok: true });
  };
  try {
    const resp = await worker.fetch(new Request("https://wake.example.test" + path, { method: "POST", headers: { "x-admin-secret": opts.secret ?? ADMIN_SECRET, "content-type": "application/json" }, body: "{}" }), env(), { waitUntil() {} });
    return { resp, body: await resp.json(), puts };
  } finally { globalThis.fetch = orig; }
}
test("v3.4 rotate queue secret writes suffix secret and returns once", async () => {
  const { resp, body, puts } = await call("/admin/accounts/acct-a/rotate-queue-secret");
  assert.equal(resp.status, 200); assert.equal(body.ok, true);
  assert.match(body.queue_fetch_secret, /^qfs_/);
  assert.equal(puts.length, 1); assert.equal(puts[0].name, "QUEUE_FETCH_SECRET__ACCT_A"); assert.equal(puts[0].text, body.queue_fetch_secret);
  assert.ok(body.install_command.includes(body.queue_fetch_secret));
});
test("v3.4 rotate unknown account 404 and bad auth rejected", async () => {
  assert.equal((await call("/admin/accounts/nope/rotate-queue-secret")).resp.status, 404);
  const bad = await call("/admin/accounts/acct-a/rotate-queue-secret", { secret: "wrong" });
  assert.notEqual(bad.resp.status, 200); assert.equal(bad.puts.length, 0);
});
