import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker, { readJsonLimited } from "../src/index.js";
import { computeNextAlarm, trimRecentBatches } from "../src/durable-object.js";
import {
  ACCOUNT_A,
  QUEUE_SECRET,
  T0,
  advance,
  createFetchMock,
  createHarness,
  makeMessageUpdate,
  readState,
  sendWebhook,
} from "./helpers.js";

const projectDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const installScript = path.join(projectDir, "muse-side", "install.sh");

test("v3.8.1 trimRecentBatches never evicts unacked batches over 200", () => {
  const batches = [];
  for (let i = 0; i < 250; i++) batches.push({ batch_id: `u${i}`, acked: false });
  for (let i = 0; i < 50; i++) batches.push({ batch_id: `a${i}`, acked: true });
  const state = { recent_batches: batches };
  const warnings = [];
  const unacked = trimRecentBatches(state, (msg) => warnings.push(msg));
  assert.equal(unacked, 250);
  assert.equal(state.recent_batches.length, 250);
  assert.ok(state.recent_batches.every((b) => !b.acked));
  assert.equal(state.recent_batches[0].batch_id, "u0", "oldest unacked retained");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /250 unacked/);
});

test("v3.8.1 trimRecentBatches still trims acked down to the recent cap", () => {
  const state = {
    recent_batches: Array.from({ length: 30 }, (_, i) => ({ batch_id: `a${i}`, acked: true })),
  };
  trimRecentBatches(state, () => assert.fail("no warning expected"));
  assert.equal(state.recent_batches.length, 20);
  assert.equal(state.recent_batches[0].batch_id, "a10");
});

test("v3.8.1 fallback dead letter retries after 10 minutes", async () => {
  const fetchMock = createFetchMock({ resendPlan: ["fail"] });
  const harness = createHarness({
    fetchMock,
    env: { MAX_SEND_ATTEMPTS: "1", RETRY_BASE_MS: "5000", RETRY_MAX_MS: "300000" },
  });
  const post = (p, body = {}) =>
    worker.fetch(
      new Request(`https://muse-tg-wake.example.test${p}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${QUEUE_SECRET}` },
        body: JSON.stringify(body),
      }),
      harness.env,
    );
  await post(`/presence/${ACCOUNT_A}`);
  await sendWebhook(harness, makeMessageUpdate({ update_id: 38101, message_id: 81, text: "fallback-dead" }));
  await advance(harness, T0 + 9000);
  assert.equal(fetchMock.resendCalls.length, 0, "online: mail skipped");
  const fallbackAt = T0 + 9000 + 90000;
  await advance(harness, fallbackAt);
  assert.equal(fetchMock.resendCalls.length, 1, "fallback mail attempted once");
  let state = await readState(harness);
  assert.equal(state.dead_letters.length, 1);
  const recent = state.recent_batches[0];
  assert.equal(recent.acked, false);
  assert.equal(recent.fallback_queued_at, null);
  assert.equal(recent.fallback_retry_at, fallbackAt + 10 * 60 * 1000);
  // No retry before the 10-minute mark; alarm is scheduled for it.
  assert.equal(
    computeNextAlarm(
      { outbox: [], pending: [], recent_batches: [recent] },
      fallbackAt,
      90000,
    ),
    fallbackAt + 10 * 60 * 1000,
  );
  await advance(harness, fallbackAt + 10 * 60 * 1000 - 1);
  assert.equal(fetchMock.resendCalls.length, 1, "must wait 10 minutes");
  await advance(harness, fallbackAt + 10 * 60 * 1000);
  assert.equal(fetchMock.resendCalls.length, 2, "dead-letter fallback retried at 10 minutes");
  assert.equal(fetchMock.resendCalls[1].succeeded, true);
  state = await readState(harness);
  assert.equal(state.recent_batches[0].fallback_email_sent, true);
});

function chunkedRequest(url, chunks, headers = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: stream,
    duplex: "half",
  });
}

test("v3.8.1 readJsonLimited enforces 16KB on actual bytes without content-length", async () => {
  const big = JSON.stringify({ chat_id: -1001, text: "x".repeat(20000) });
  const req = chunkedRequest("https://wake.example.test/relay/acct-a", [
    big.slice(0, 8000),
    big.slice(8000, 16000),
    big.slice(16000),
  ]);
  assert.equal(req.headers.get("content-length"), null);
  const result = await readJsonLimited(req);
  assert.deepEqual(result, { ok: false, status: 413 });

  const small = JSON.stringify({ chat_id: -1001, text: "hi" });
  const okReq = chunkedRequest("https://wake.example.test/relay/acct-a", [small]);
  const ok = await readJsonLimited(okReq);
  assert.equal(ok.ok, true);
  assert.equal(ok.body.text, "hi");

  const exact = JSON.stringify({ text: "y".repeat(16384 - 11) });
  assert.equal(new TextEncoder().encode(exact).byteLength, 16384);
  const exactReq = chunkedRequest("https://wake.example.test/relay/acct-a", [exact]);
  assert.equal((await readJsonLimited(exactReq)).ok, true, "exactly 16KB allowed");
});

test("v3.8.1 /relay and /reply reject chunked bodies over 16KB with 413", async () => {
  const accounts = [{ account_id: "acct-a", enabled: true, wake_from: "wake@example.test", wake_to: "a@muse.ai", mail_channel: "resend" }];
  const env = {
    ACCOUNTS_JSON: JSON.stringify(accounts),
    QUEUE_FETCH_SECRET__ACCT_A: "qfs-a",
    ALLOWED_USER_ID__ACCT_A: "111",
    ALLOWED_CHAT_IDS__ACCT_A: "111,-1001",
    TG_BOT_TOKEN__ACCT_A: "bot-a",
    WAKE_DO: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}", { status: 200 }) }) },
  };
  const big = JSON.stringify({ chat_id: -1001, text: "x".repeat(20000) });
  for (const p of ["/relay/acct-a", "/reply/acct-a"]) {
    const req = chunkedRequest(`https://wake.example.test${p}`, [big], {
      authorization: "Bearer qfs-a",
      "transfer-encoding": "chunked",
    });
    const resp = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(resp.status, 413, p);
    assert.equal((await resp.json()).error, "payload_too_large");
  }
});

test("v3.8.1 install.sh ack_batch only advances cursor on HTTP 200", () => {
  const s = readFileSync(installScript, "utf8");
  assert.match(s, /curl_auth -sS -o \/dev\/null -w '%\{http_code\}' -X POST "\$WORKER_URL\/queue\/\$ACCOUNT\/ack"/);
  assert.match(s, /if \[ "\$code" = "200" \]; then\s*\n\s*printf '%s' "\$id" > "\$CURSOR_FILE"/);
  assert.match(s, /cursor not advanced, will retry/);
  // The unconditional cursor write after ack in process_item is gone:
  // cursor is written exactly once, inside ack_batch's 200 branch.
  assert.equal(s.match(/> "\$CURSOR_FILE"/g).length, 1);
});

test("v3.8.1 install.sh accepts queue-secret via stdin, env and file", () => {
  const cases = [
    {
      name: "stdin",
      args: ["--queue-secret-stdin"],
      input: "stdin-secret-placeholder\n",
      env: {},
      expect: "stdin-secret-placeholder",
    },
    {
      name: "env",
      args: [],
      input: "",
      env: { MUSE_TG_WAKE_QUEUE_SECRET: "env-secret-placeholder" },
      expect: "env-secret-placeholder",
    },
  ];
  for (const c of cases) {
    const tmp = mkdtempSync(path.join(tmpdir(), `tgw-v381-${c.name}-`));
    try {
      const result = spawnSync(
        "bash",
        [installScript, "--account", "acct-a", ...c.args, "--worker-url", "https://tg-wake.example.test", "--chat-dir", tmp],
        { input: c.input, env: { ...process.env, ...c.env }, encoding: "utf8" },
      );
      assert.equal(result.status, 0, `${c.name}: ${result.stderr}`);
      const secretFile = path.join(tmp, "queue-secret.txt");
      assert.equal(readFileSync(secretFile, "utf8").trim(), c.expect);
      assert.equal(statSync(secretFile).mode & 0o777, 0o600);
      const hook = readFileSync(path.join(tmp, "muse-tg-wake-hook.sh"), "utf8");
      assert.match(hook, /ACCOUNT="acct-a"/);
      assert.ok(!hook.includes("__ACCOUNT__") && !hook.includes("__BASE_DIR__"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  // file source + literal replacement with sed-hostile characters in the path
  const tmp = mkdtempSync(path.join(tmpdir(), "tgw-v381-file-|&-"));
  try {
    const secretPath = path.join(tmp, "input-secret.txt");
    execFileSync("bash", ["-c", `printf '%s\\n' 'file-secret-placeholder' > "$1"`, "_", secretPath]);
    const chatDir = path.join(tmp, "chat|dir&x");
    const result = spawnSync(
      "bash",
      [installScript, "--account", "acct-a", "--queue-secret-file", secretPath, "--worker-url", "https://tg-wake.example.test", "--chat-dir", chatDir],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path.join(chatDir, "queue-secret.txt"), "utf8").trim(), "file-secret-placeholder");
    const hook = readFileSync(path.join(chatDir, "muse-tg-wake-hook.sh"), "utf8");
    assert.ok(hook.includes(`BASE_DIR="${chatDir}"`), "literal path with | and & preserved");
    execFileSync("bash", ["-n", path.join(chatDir, "muse-tg-wake-hook.sh")]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.8.1 lightweight rate limit blunts abuse per IP and route group", async () => {
  const { checkRateLimit, RATE_LIMITS } = await import("../src/index.js");
  const req = (ip) =>
    new Request("https://wake.example.test/identify-webhook/x", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
    });
  const now = 1700000000000;
  for (let i = 0; i < RATE_LIMITS.identify; i++) {
    assert.equal(checkRateLimit(req("203.0.113.9"), "identify", now), true);
  }
  assert.equal(checkRateLimit(req("203.0.113.9"), "identify", now), false, "over limit blocked");
  assert.equal(checkRateLimit(req("203.0.113.10"), "identify", now), true, "other IP unaffected");
  assert.equal(checkRateLimit(req("203.0.113.9"), "admin", now), true, "other group unaffected");
  assert.equal(checkRateLimit(req("203.0.113.9"), "identify", now + 60000), true, "next window resets");
});
