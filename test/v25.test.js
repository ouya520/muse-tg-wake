import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";
import { clearJwksCache } from "../src/admin.js";
import { VERSION } from "../src/config.js";
import { createInitialState } from "../src/durable-object.js";
import { createWorld, ACCOUNT_A } from "./helpers.js";

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const ADMIN_SECRET = "admin-secret-placeholder-v25";
const WEBHOOK_SECRET = "webhook-secret-placeholder-v25";
const BOT_TOKEN = "bot-token-placeholder-v25";
const RESEND_KEY = "resend-key-placeholder-v25";
const QUEUE_SECRET = "queue-fetch-secret-placeholder-v25";
const USER_ID = "123456789";
const CHAT_ID = "-1009876543210";
const WAKE_FROM = "wake-v25@example.test";
const WAKE_TO = "muse-v25@example.test";
const TEAM_DOMAIN = "team-v25.example.test";
const ACCESS_AUD = "access-aud-placeholder-v25";

function createSetupWorld(options = {}) {
  const world = createWorld(
    [
      {
        account_id: ACCOUNT_A,
        wake_from: WAKE_FROM,
        wake_to: WAKE_TO,
        mail_channel: "resend",
        enabled: true,
        secret: WEBHOOK_SECRET,
        allowed_user_id: USER_ID,
        allowed_chat_ids: CHAT_ID,
        bot_token: BOT_TOKEN,
        resend_api_key: RESEND_KEY,
        queue_fetch_secret: QUEUE_SECRET,
      },
    ],
    { start: Date.now() },
  );
  if (!options.noAdminSecret) world.env.ADMIN_SECRET = ADMIN_SECRET;
  if (options.access) {
    world.env.CF_ACCESS_TEAM_DOMAIN = TEAM_DOMAIN;
    world.env.CF_ACCESS_AUD = ACCESS_AUD;
  }
  return world;
}

async function seedStatus(world, { presence = true, acked = true } = {}) {
  const now = Date.now();
  const state = createInitialState();
  if (presence) state.last_presence_at = now - 12_000;
  state.recent_batches.push({
    // 故意把占位 Secret 与 chat_id 塞进 DO 的文本字段：
    // 自检页经过字段白名单，绝不把这些原值渲染出来。
    batch_id: "batch-placeholder-v25",
    account_id: ACCOUNT_A,
    subject: `subject ${RESEND_KEY}`,
    text: `text ${BOT_TOKEN} ${QUEUE_SECRET} ${CHAT_ID}`,
    created_at: new Date(now - 60_000).toISOString(),
    created_ts: now - 60_000,
    part: 1,
    total: 1,
    stop: false,
    message_ids: [CHAT_ID],
    email_sent: true,
    email_sent_at: now - 59_000,
    mail_skipped_presence: false,
    acked,
    acked_at: acked ? now - 30_000 : null,
  });
  await world.get(ACCOUNT_A).storage.put("state", state);
}

function setupRequest(pathname = "/setup", { adminSecret, jwt, method = "GET" } = {}) {
  const headers = new Headers();
  if (adminSecret !== undefined) headers.set("X-Admin-Secret", adminSecret);
  if (jwt !== undefined) headers.set("Cf-Access-Jwt-Assertion", jwt);
  return new Request(`https://muse-tg-wake.example.test${pathname}`, {
    method,
    headers,
  });
}

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

async function issueAccessJwt() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = {
    kty: publicJwk.kty,
    n: publicJwk.n,
    e: publicJwk.e,
    alg: "RS256",
    use: "sig",
    kid: "kid-v25",
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "kid-v25" };
  const payload = {
    aud: ACCESS_AUD,
    iss: `https://${TEAM_DOMAIN}`,
    iat: nowSec - 10,
    exp: nowSec + 3600,
    email: "admin@example.test",
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(
    JSON.stringify(payload),
  )}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return { jwt: `${signingInput}.${b64url(Buffer.from(signature))}`, jwk };
}

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("/setup returns 503 when neither Access nor ADMIN_SECRET is configured", async () => {
  const world = createSetupWorld({ noAdminSecret: true });
  const response = await worker.fetch(setupRequest(), world.env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "admin_not_configured",
  });
});

test("/setup rejects wrong admin secret with 401 and non-GET with 405", async () => {
  const world = createSetupWorld();
  const wrong = await worker.fetch(
    setupRequest("/setup", { adminSecret: "wrong-secret-placeholder" }),
    world.env,
  );
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { ok: false, error: "unauthorized" });

  const method = await worker.fetch(
    setupRequest("/setup", { adminSecret: ADMIN_SECRET, method: "POST" }),
    world.env,
  );
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET");
});

test("/setup renders per-account traffic lights from DO status without leaking any secret, chat_id or user_id", async () => {
  const world = createSetupWorld();
  await seedStatus(world);

  const response = await worker.fetch(
    setupRequest("/setup", { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(
    response.headers.get("content-security-policy"),
    /default-src 'none'/,
  );

  const page = await response.text();
  // 结构与红绿灯字段。
  assert.match(page, /muse-tg-wake 自检/);
  assert.match(page, /v3\.13\.0/);
  assert.match(page, /管理鉴权自检/);
  assert.match(page, /CF_ACCESS_TEAM_DOMAIN/);
  assert.match(page, /CF_ACCESS_AUD/);
  assert.match(page, /ADMIN_SECRET/);
  for (const field of [
    "enabled",
    "webhook 路径",
    "wake_from",
    "wake_to",
    "mail_channel",
    "白名单",
    "bot_token",
    "resend_key",
    "queue_secret",
    "最近在线",
    "最近批次时间",
    "ack 状态",
  ]) {
    assert.ok(page.includes(field), `missing field: ${field}`);
  }
  assert.match(page, /已启用/);
  assert.match(page, /\/webhook\/acct-a/);
  assert.ok(page.includes(WAKE_FROM));
  assert.ok(page.includes(WAKE_TO));
  assert.match(page, /resend/);
  assert.match(page, /已配/);
  assert.match(page, /在线（\d+ 秒前）/);
  assert.match(page, /已 ack/);

  // 自包含：无脚本、无外链资源。
  assert.doesNotMatch(page, /<script\b/i);
  assert.doesNotMatch(page, /<link\b/i);
  assert.doesNotMatch(page, /<img\b/i);

  // 绝不出现任何 Secret 值、chat_id、user_id，包括 DO 文本字段里的注入值。
  for (const leaked of [
    ADMIN_SECRET,
    WEBHOOK_SECRET,
    BOT_TOKEN,
    RESEND_KEY,
    QUEUE_SECRET,
    USER_ID,
    CHAT_ID,
  ]) {
    assert.ok(!page.includes(leaked), `setup page leaked: ${leaked}`);
  }
});

test("/setup shows offline / unacked state and Access status, and accepts a valid Access JWT", async () => {
  clearJwksCache();
  const world = createSetupWorld({ access: true });
  await seedStatus(world, { presence: false, acked: false });
  const { jwt, jwk } = await issueAccessJwt();

  const fetchImpl = async (url) => {
    if (String(url).endsWith("/cdn-cgi/access/certs")) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  await withFetch(fetchImpl, async () => {
    const setupResponse = await worker.fetch(setupRequest("/setup", { jwt }), world.env);
    assert.equal(setupResponse.status, 200);
    const page = await setupResponse.text();
    assert.match(page, /离线（从未上报）/);
    assert.match(page, /未 ack/);
    assert.match(page, /已配/); // Access 团队域名与 AUD 均已配

    const adminResponse = await worker.fetch(
      setupRequest("/admin", { adminSecret: ADMIN_SECRET }),
      world.env,
    );
    assert.equal(adminResponse.status, 200);
    const adminPage = await adminResponse.text();
    assert.doesNotMatch(adminPage, /id="admin_secret"/);
    assert.match(adminPage, /免密提交/);
  });
});

test("muse-side/install.sh has voice flags and the send_voice handling procedure", () => {
  const installScript = path.join(projectDir, "muse-side", "install.sh");
  execFileSync("bash", ["-n", installScript], { stdio: "pipe" });
  const source = fs.readFileSync(installScript, "utf8");
  assert.match(source, /--voice-reply/);
  assert.match(source, /--no-voice-reply/);
  assert.match(source, /VOICE_REPLY/);
  assert.match(source, /send_voice/);
  assert.match(source, /tts/);
  assert.match(source, /ogg opus/);
  assert.match(source, /runtime\/outbox/);

  const commonArgs = [
    installScript,
    "--account",
    "acct-a",
    "--queue-secret",
    "queue-secret-placeholder-v25",
    "--worker-url",
    "https://worker.example.test",
  ];

  const tmpOn = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v25-on-"));
  try {
    const on = spawnSync("bash", [...commonArgs, "--chat-dir", tmpOn], {
      encoding: "utf8",
    });
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /voice_reply=1/);
    const doc = fs.readFileSync(path.join(tmpOn, "WAKE-HANDLING.md"), "utf8");
    assert.match(doc, /语音回复（v2\.5 默认开启）/);
    assert.match(doc, /先发文字/);
    assert.match(doc, /send_voice/);
    assert.match(doc, /ogg opus/);
    assert.match(doc, /runtime\/outbox/);
    assert.match(doc, /长回复只读摘要/);
    assert.match(doc, /失败降级/);
  } finally {
    fs.rmSync(tmpOn, { recursive: true, force: true });
  }

  const tmpOff = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v25-off-"));
  try {
    const off = spawnSync(
      "bash",
      [...commonArgs, "--chat-dir", tmpOff, "--no-voice-reply"],
      { encoding: "utf8" },
    );
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /voice_reply=0/);
    const doc = fs.readFileSync(path.join(tmpOff, "WAKE-HANDLING.md"), "utf8");
    assert.match(doc, /语音回复（v2\.5 已关闭）/);
    assert.doesNotMatch(doc, /语音回复（v2\.5 默认开启）/);
    assert.match(doc, /只发文字回复/);
  } finally {
    fs.rmSync(tmpOff, { recursive: true, force: true });
  }
});

test("v2.5 README documents /setup, Access self-hosted app steps and the public deploy URL", () => {
  const readme = fs.readFileSync(path.join(projectDir, "README.md"), "utf8");
  assert.equal(VERSION, "3.13.0");
  assert.match(
    readme,
    /https:\/\/deploy\.workers\.cloudflare\.com\/\?url=https:\/\/github\.com\/ouya520\/muse-tg-wake/,
  );
  assert.match(readme, /GET \/setup/);
  assert.match(readme, /Self-hosted application/);
  assert.match(readme, /\/admin\*/);
  assert.match(readme, /\/setup\*/);
  assert.match(readme, /邮箱一次性验证码/);
  assert.match(readme, /CF_ACCESS_TEAM_DOMAIN/);
  assert.match(readme, /CF_ACCESS_AUD/);
  assert.match(readme, /不再显示 Admin Secret 输入框/);
});
