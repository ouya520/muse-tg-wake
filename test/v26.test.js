import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { VERSION } from "../src/config.js";
import { createWorld, ACCOUNT_A } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v26";
const WEBHOOK_SECRET = "webhook-secret-placeholder-v26";
const QUEUE_SECRET = "queue-secret-placeholder-v26";

function createLoginWorld(options = {}) {
  const world = createWorld([
    {
      account_id: ACCOUNT_A,
      wake_from: "wake-v26@example.test",
      wake_to: "muse-v26@example.test",
      mail_channel: "resend",
      enabled: true,
      secret: WEBHOOK_SECRET,
      allowed_user_id: "123456789",
      allowed_chat_ids: "-1009876543210",
      queue_fetch_secret: QUEUE_SECRET,
    },
  ]);
  if (!options.noAdminSecret) world.env.ADMIN_SECRET = ADMIN_SECRET;
  return world;
}

function loginRequest(pathname, { adminSecret, method = "GET", body } = {}) {
  const headers = new Headers();
  if (adminSecret !== undefined) headers.set("X-Admin-Secret", adminSecret);
  let requestBody;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    requestBody = JSON.stringify(body);
  }
  return new Request(`https://muse-tg-wake.example.test${pathname}`, {
    method,
    headers,
    body: requestBody,
  });
}

async function readLoginPage(response, expectedPath) {
  assert.equal(response.status, 401);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(
    response.headers.get("content-security-policy"),
    /form-action 'none'/,
  );
  const page = await response.text();
  assert.match(page, /muse-tg-wake 管理登录/);
  assert.match(page, /type="password"/);
  assert.match(page, /sessionStorage/);
  assert.match(page, /X-Admin-Secret/);
  assert.match(page, new RegExp(`"/${expectedPath}"`));
  assert.match(page, /Admin Secret 不正确，请重试/);
  // Secret 不出现在 HTML、URL 或外部资源里。
  assert.ok(!page.includes(ADMIN_SECRET));
  assert.doesNotMatch(page, /<script[^>]+src=/i);
  assert.doesNotMatch(page, /<link\b/i);
  assert.doesNotMatch(page, /<img\b/i);
  return page;
}

test("unauthenticated GET /admin renders a self-contained HTML login page", async () => {
  const world = createLoginWorld();
  const response = await worker.fetch(loginRequest("/admin"), world.env);
  await readLoginPage(response, "admin");
});

test("unauthenticated GET /setup renders the same HTML login page", async () => {
  const world = createLoginWorld();
  const response = await worker.fetch(loginRequest("/setup"), world.env);
  await readLoginPage(response, "setup");
});

test("POST /admin/accounts without credentials still returns JSON 401", async () => {
  const world = createLoginWorld();
  const response = await worker.fetch(
    loginRequest("/admin/accounts", { method: "POST", body: { account_id: "acct-x" } }),
    world.env,
  );
  assert.equal(response.status, 401);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "unauthorized",
  });
});

test("correct X-Admin-Secret renders the admin form and the setup self-check", async () => {
  const world = createLoginWorld();
  const admin = await worker.fetch(
    loginRequest("/admin", { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(admin.status, 200);
  const adminPage = await admin.text();
  for (const field of [
    'name="account_id"',
    'name="wake_from"',
    'name="wake_to"',
    'name="bot_token"',
    'name="resend_api_key"',
  ]) {
    assert.ok(adminPage.includes(field), `missing ${field}`);
  }

  const setup = await worker.fetch(
    loginRequest("/setup", { adminSecret: ADMIN_SECRET }),
    world.env,
  );
  assert.equal(setup.status, 200);
  const setupPage = await setup.text();
  assert.match(setupPage, /muse-tg-wake 自检/);
  assert.match(setupPage, new RegExp(`v${VERSION.replace(/\./g, "\\.")}`));
  assert.match(setupPage, /queue_secret/);
});

test("GET pages still return 503 when no admin authentication is configured", async () => {
  const world = createLoginWorld({ noAdminSecret: true });
  for (const pathname of ["/admin", "/setup"]) {
    const response = await worker.fetch(loginRequest(pathname), world.env);
    assert.equal(response.status, 503);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "admin_not_configured",
    });
  }
});

test("a provided but wrong secret stays a JSON 401 (retry is handled by the login page)", async () => {
  const world = createLoginWorld();
  for (const pathname of ["/admin", "/setup"]) {
    const response = await worker.fetch(
      loginRequest(pathname, { adminSecret: "wrong-secret-placeholder" }),
      world.env,
    );
    assert.equal(response.status, 401);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "unauthorized",
    });
  }
});
