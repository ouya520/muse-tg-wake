import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { createWorld } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v33";
const ACCOUNT_ID = "acct-a";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withGlobalFetch(fetchImpl, cb) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await cb();
  } finally {
    globalThis.fetch = original;
  }
}

function createV33Env(overrides = {}) {
  return {
    ACCOUNTS_JSON: "[]",
    ADMIN_SECRET,
    CF_API_TOKEN: "cf-token-placeholder-v33",
    CF_ACCOUNT_ID: "cf-account-placeholder-v33",
    CF_WORKER_NAME: "wake-worker-placeholder-v33",
    PUBLIC_BASE_URL: "https://wake.example.test",
    ...overrides,
  };
}

function createCfMock(options = {}) {
  const calls = [];
  const attempts = {};
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = init.method || "GET";
    if (target.includes("/workers/scripts/") && target.endsWith("/settings")) {
      if (method === "GET") {
        return jsonResponse({ success: true, result: { bindings: [] } });
      }
      calls.push({ kind: "settings_patch" });
      return jsonResponse({ success: true, result: {} });
    }
    if (target.includes("/secrets") && method === "PUT") {
      const body = JSON.parse(init.body);
      attempts[body.name] = (attempts[body.name] || 0) + 1;
      calls.push({
        kind: "secret_put",
        name: body.name,
        attempt: attempts[body.name],
        at: Date.now(),
      });
      if (
        options.failName === body.name &&
        attempts[body.name] <= (options.failTimes ?? Infinity)
      ) {
        return jsonResponse(
          { success: false, errors: [{ code: 10001, message: "secret failed" }] },
          500,
        );
      }
      return jsonResponse({ success: true, result: {} });
    }
    if (target.includes("/secrets/") && method === "DELETE") {
      calls.push({ kind: "secret_delete" });
      return jsonResponse({ success: true, result: {} });
    }
    if (target.includes("api.telegram.org")) {
      calls.push({ kind: "telegram" });
      return jsonResponse({ ok: true, result: true });
    }
    return jsonResponse({ ok: true });
  };
  return { fetchImpl, calls, attempts };
}

const CREATE_BODY = Object.freeze({
  account_id: "acct-b",
  wake_from: "wake@example.test",
  wake_to: "muse@example.test",
  mail_channel: "resend",
  allowed_user_id: "123456789",
  allowed_chat_ids: "-1001111111111",
  bot_token: "bot-token-placeholder-v33",
  resend_api_key: "re-key-placeholder-v33",
  enabled: true,
});

function createRequest() {
  const headers = new Headers();
  headers.set("X-Admin-Secret", ADMIN_SECRET);
  headers.set("content-type", "application/json");
  return new Request("https://muse-tg-wake.example.test/admin/accounts", {
    method: "POST",
    headers,
    body: JSON.stringify(CREATE_BODY),
  });
}

async function createAccount(env, fetchImpl) {
  let result;
  await withGlobalFetch(fetchImpl, async () => {
    const response = await worker.fetch(createRequest(), env);
    result = { status: response.status, body: await response.json() };
  });
  return result;
}

test("v3.3 transient secret write failure is retried once and creation succeeds", async () => {
  const env = createV33Env({ CF_SECRET_RETRY_BACKOFF_MS: "0" });
  const mock = createCfMock({ failName: "ALLOWED_CHAT_IDS__ACCT_B", failTimes: 1 });

  const result = await createAccount(env, mock.fetchImpl);

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(mock.attempts.ALLOWED_CHAT_IDS__ACCT_B, 2, "failed once then retried");
  assert.equal(mock.calls.filter((c) => c.kind === "secret_put").length, 7);
  assert.equal(mock.calls.some((c) => c.kind === "settings_patch"), true);
  assert.equal(mock.calls.some((c) => c.kind === "telegram"), true);
});

test("v3.3 persistent secret failure retries 2 times, reports CF error detail and rolls back prefix", async () => {
  const env = createV33Env({ CF_SECRET_RETRY_BACKOFF_MS: "0" });
  const mock = createCfMock({ failName: "TG_BOT_TOKEN__ACCT_B", failTimes: 99 });

  const result = await createAccount(env, mock.fetchImpl);

  assert.equal(result.status, 502);
  const body = result.body;
  assert.equal(body.ok, false);
  assert.equal(body.failed_step, "secrets");
  assert.equal(body.failed_secret, "TG_BOT_TOKEN__ACCT_B");
  assert.equal(body.retries, 2);
  assert.equal(body.detail.http_status, 500);
  assert.deepEqual(body.detail.cf_error_codes, [10001]);
  assert.deepEqual(body.detail.cf_error_messages, ["secret failed"]);
  assert.equal(mock.attempts.TG_BOT_TOKEN__ACCT_B, 3, "1 initial + 2 retries");
  assert.deepEqual(body.rollback.secrets_deleted, [
    "TG_WEBHOOK_SECRET__ACCT_B",
    "ALLOWED_USER_ID__ACCT_B",
    "ALLOWED_CHAT_IDS__ACCT_B",
    "QUEUE_FETCH_SECRET__ACCT_B",
  ]);
  assert.equal(mock.calls.some((c) => c.kind === "settings_patch"), false);
  assert.equal(mock.calls.some((c) => c.kind === "telegram"), false);

  const text = JSON.stringify(body);
  assert.equal(text.includes("cf-token-placeholder-v33"), false);
  assert.equal(text.includes("bot-token-placeholder-v33"), false);
  assert.equal(text.includes("re-key-placeholder-v33"), false);
});

test("v3.3 retry backoff grows between attempts", async () => {
  const env = createV33Env({ CF_SECRET_RETRY_BACKOFF_MS: "50" });
  const mock = createCfMock({ failName: "ALLOWED_USER_ID__ACCT_B", failTimes: 99 });

  const result = await createAccount(env, mock.fetchImpl);
  assert.equal(result.status, 502);

  const times = mock.calls
    .filter((c) => c.kind === "secret_put" && c.name === "ALLOWED_USER_ID__ACCT_B")
    .map((c) => c.at);
  assert.equal(times.length, 3);
  const firstGap = times[1] - times[0];
  const secondGap = times[2] - times[1];
  assert.ok(firstGap >= 40, `first backoff too short: ${firstGap}ms`);
  assert.ok(secondGap >= 80, `second backoff should grow: ${secondGap}ms`);
  assert.ok(secondGap > firstGap, "backoff must increase exponentially");
});

/* ---------- 前端：保持进行中防重，并显示 CF 错误码/信息 ---------- */

class FakeElement {
  constructor(tag = "div", id = "") {
    this.tagName = tag;
    this.id = id;
    this.children = [];
    this.listeners = {};
    this.hidden = false;
    this.value = "";
    this.textContent = "";
    this.className = "";
    this.disabled = false;
    this.attrs = {};
    this.elements = {};
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  async fire(type, extra = {}) {
    for (const fn of this.listeners[type] || []) {
      await fn({ currentTarget: this, preventDefault() {}, ...extra });
    }
  }
  replaceChildren() {
    this.children = [];
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
      ? this.attrs[name]
      : null;
  }
  focus() {}
  scrollIntoView() {}
  reset() {
    for (const item of Object.values(this.elements)) item.value = "";
  }
}

function allText(el) {
  return [el.textContent || "", ...(el.children || []).map(allText)].join(" ");
}

function createDom() {
  const ids = {};
  const make = (id) => (ids[id] ||= new FakeElement("div", id));
  const doc = {
    getElementById: make,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    body: new FakeElement("body"),
  };
  const form = make("account-form");
  for (const name of [
    "account_id", "wake_from", "wake_to", "mail_channel", "allowed_user_id",
    "allowed_chat_ids", "bot_token", "resend_api_key", "enabled",
  ]) {
    form.elements[name] = new FakeElement("input");
  }
  form.elements.account_id.value = ACCOUNT_ID;
  form.elements.wake_from.value = "wake@example.test";
  form.elements.wake_to.value = "muse@example.test";
  form.elements.mail_channel.value = "resend";
  form.elements.allowed_user_id.value = "111111111";
  form.elements.allowed_chat_ids.value = "-1001111111111";
  form.elements.bot_token.value = "bot-token-placeholder-v33";
  form.elements.resend_api_key.value = "re-key-placeholder-v33";
  form.elements.enabled.checked = true;
  make("submit-btn").textContent = "创建账号";
  make("admin_secret").value = ADMIN_SECRET;
  make("edit-section").hidden = true;
  return Object.assign(doc, { make, form });
}

async function loadScript() {
  const world = createWorld(
    [
      {
        account_id: ACCOUNT_ID,
        wake_from: "wake-a@example.test",
        wake_to: "muse-a@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: "webhook-secret-placeholder-a-v33",
      },
    ],
    { start: 1_800_000_000_000 },
  );
  world.env.ADMIN_SECRET = ADMIN_SECRET;
  const headers = new Headers();
  headers.set("X-Admin-Secret", ADMIN_SECRET);
  const response = await worker.fetch(
    new Request("https://muse-tg-wake.example.test/admin", { headers }),
    world.env,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  return html.match(/<script>([\s\S]*?)<\/script>/)[1];
}

function runScript(script, dom, fetchImpl) {
  const sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const win = {
    confirm() { throw new Error("native confirm should not be used"); },
    location: { reload() {} },
  };
  const navigatorStub = { clipboard: { writeText: async () => {} } };
  new Function(
    "document", "sessionStorage", "window", "fetch", "navigator",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    script,
  )(
    dom, sessionStorage, win, fetchImpl, navigatorStub,
    setTimeout, clearTimeout, setInterval, clearInterval,
  );
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("v3.3 create UI keeps in-progress duplicate guard and shows CF error codes/messages", async () => {
  const script = await loadScript();
  const dom = createDom();
  let resolveFetch;
  const pending = new Promise((resolve) => { resolveFetch = resolve; });
  let callCount = 0;
  runScript(script, dom, async () => {
    callCount += 1;
    return pending;
  });

  const first = dom.form.fire("submit");
  assert.equal(dom.make("submit-btn").disabled, true);
  assert.match(dom.make("submit-btn").textContent, /创建中/);
  await dom.form.fire("submit");
  assert.equal(callCount, 1, "duplicate submit must be ignored");

  resolveFetch(
    jsonResponse(
      {
        ok: false,
        error: "provision_failed",
        failed_step: "secrets",
        failed_secret: "TG_BOT_TOKEN__ACCT_B",
        retries: 2,
        detail: {
          code: "cloudflare_api_error",
          http_status: 500,
          cf_error_codes: [10001],
          cf_error_messages: ["secret failed"],
        },
      },
      502,
    ),
  );
  await first;
  await tick();

  const text = allText(dom.make("result"));
  assert.match(text, /HTTP 502/);
  assert.match(text, /failed_step=secrets/);
  assert.match(text, /cf_error_codes=10001/);
  assert.match(text, /cf_error_messages=secret failed/);
  assert.match(text, /可重试/);
  assert.equal(dom.make("submit-btn").disabled, false);
  assert.equal(dom.make("submit-btn").textContent, "创建账号");
});
