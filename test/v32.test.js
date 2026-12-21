import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { createWorld } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v32";
const ACCOUNT_ID = "acct-a";

function createV32World() {
  const world = createWorld(
    [
      {
        account_id: ACCOUNT_ID,
        wake_from: "wake-a@example.test",
        wake_to: "muse-a@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: "webhook-secret-placeholder-a-v32",
        bot_token: "bot-token-placeholder-a-v32",
        allowed_user_id: "111111111",
        allowed_chat_ids: "-1001111111111",
        resend_api_key: "resend-key-placeholder-a-v32",
      },
    ],
    { start: 1_800_000_000_000 },
  );
  world.env.ADMIN_SECRET = ADMIN_SECRET;
  return world;
}

function adminRequest(path, { method = "GET", adminSecret = ADMIN_SECRET, body } = {}) {
  const headers = new Headers();
  if (adminSecret) headers.set("X-Admin-Secret", adminSecret);
  let requestBody;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    requestBody = JSON.stringify(body);
  }
  return new Request(`https://muse-tg-wake.example.test${path}`, {
    method,
    headers,
    body: requestBody,
  });
}

function mockFetch(responses) {
  const calls = [];
  let index = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body,
    });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(next?.body ?? '{"ok":true}', {
      status: next?.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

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
  setAttribute(name, value) {
    this.attrs[name] = value;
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

function createEditDom() {
  const ids = {};
  const make = (id) => (ids[id] ||= new FakeElement("div", id));
  const doc = {
    getElementById: make,
    querySelectorAll(selector) {
      return doc._buttons[selector] || [];
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    body: new FakeElement("body"),
    _buttons: {},
  };

  const editForm = make("edit-form");
  for (const name of [
    "wake_from", "wake_to", "mail_channel", "allowed_user_id",
    "allowed_chat_ids", "bot_token", "resend_api_key", "enabled",
  ]) {
    editForm.elements[name] = new FakeElement("input");
  }

  const accountForm = make("account-form");
  for (const name of [
    "account_id", "wake_from", "wake_to", "mail_channel", "allowed_user_id",
    "allowed_chat_ids", "bot_token", "resend_api_key", "enabled",
  ]) {
    accountForm.elements[name] = new FakeElement("input");
  }
  accountForm.elements.account_id.value = ACCOUNT_ID;
  accountForm.elements.wake_from.value = "wake@example.test";
  accountForm.elements.wake_to.value = "muse@example.test";
  accountForm.elements.mail_channel.value = "resend";
  accountForm.elements.allowed_user_id.value = "111111111";
  accountForm.elements.allowed_chat_ids.value = "-1001111111111";
  accountForm.elements.bot_token.value = "bot-token-placeholder-v32";
  accountForm.elements.resend_api_key.value = "re-key-placeholder-v32";
  accountForm.elements.enabled.checked = true;
  make("submit-btn").textContent = "创建账号";

  make("admin_secret").value = ADMIN_SECRET;
  make("edit-account-id").value = "";
  // 镜像服务端 HTML 里 <section id="edit-section" hidden> 的初始状态。
  make("edit-section").hidden = true;
  make("edit-cancel");

  const editButton = new FakeElement("button");
  editButton.attrs["data-account"] = ACCOUNT_ID;
  editButton.attrs["data-enabled"] = "true";
  editButton.attrs["data-wake-from"] = "wake-a@example.test";
  editButton.attrs["data-wake-to"] = "muse-a@example.test";
  editButton.attrs["data-mail-channel"] = "resend";
  (doc._buttons[".edit-btn"] ||= []).push(editButton);

  return { doc, make, editForm, editButton, accountForm };
}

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

async function loadAdminScript(world) {
  const response = await worker.fetch(adminRequest("/admin"), world.env);
  assert.equal(response.status, 200);
  const html = await response.text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  return { html, script };
}

function runAdminScript(script, dom, { fetchImpl }) {
  const sessionStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  const win = {
    confirm() {
      throw new Error("native confirm should not be used");
    },
    location: { reload() {} },
  };
  const navigatorStub = { clipboard: { writeText: async () => {} } };
  new Function(
    "document", "sessionStorage", "window", "fetch", "navigator",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    script,
  )(
    dom.doc, sessionStorage, win, fetchImpl, navigatorStub,
    setTimeout, clearTimeout, setInterval, clearInterval,
  );
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("v3.2 served admin page has edit section hidden by default and a cancel button", async () => {
  const world = createV32World();
  const { html, script } = await loadAdminScript(world);
  assert.match(html, /<section id="edit-section" hidden>/);
  assert.match(html, /<button type="button" id="edit-cancel">取消<\/button>/);
  for (const marker of [
    'var editSection = document.getElementById("edit-section")',
    'var editCancel = document.getElementById("edit-cancel")',
    "editSection.hidden = false",
    "editSection.hidden = true",
    "editCancel.addEventListener",
  ]) {
    assert.equal(script.includes(marker), true, `script missing ${marker}`);
  }
  assert.equal(typeof new Function(script), "function");
});

test("v3.2 clicking edit expands and fills the section; cancel collapses it", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  runAdminScript(script, dom, { fetchImpl: mockFetch([]).fetchImpl });

  assert.equal(dom.make("edit-section").hidden, true, "edit section must start collapsed");

  await dom.editButton.fire("click");
  assert.equal(dom.make("edit-section").hidden, false);
  assert.equal(dom.make("edit-account-id").value, ACCOUNT_ID);
  assert.equal(dom.make("edit-wake-from").value, "wake-a@example.test");
  assert.equal(dom.make("edit-wake-to").value, "muse-a@example.test");
  assert.equal(dom.make("edit-mail-channel").value, "resend");
  assert.equal(dom.make("edit-enabled").checked, true);

  await dom.make("edit-cancel").fire("click");
  assert.equal(dom.make("edit-section").hidden, true);
  assert.equal(dom.make("edit-result").hidden, true);
});

test("v3.2 successful save collapses the edit section and reports to list area", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  const { fetchImpl, calls } = mockFetch([
    {
      status: 200,
      body: '{"ok":true,"updated_secret_fields":[],"webhook_reset":false}',
    },
  ]);
  runAdminScript(script, dom, { fetchImpl });

  await dom.editButton.fire("click");
  assert.equal(dom.make("edit-section").hidden, false);
  await dom.editForm.fire("submit");
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `/admin/accounts/${ACCOUNT_ID}`);
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].headers["X-Admin-Secret"], ADMIN_SECRET);
  assert.equal(dom.make("edit-section").hidden, true);
  assert.match(allText(dom.make("op-result")), /已保存修改/);
});

test("v3.2 failed save keeps the edit section open with error shown", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  const { fetchImpl, calls } = mockFetch([
    { status: 400, body: '{"ok":false,"error":"validation_failed"}' },
  ]);
  runAdminScript(script, dom, { fetchImpl });

  await dom.editButton.fire("click");
  await dom.editForm.fire("submit");
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(dom.make("edit-section").hidden, false, "failure must keep the panel open");
  assert.match(allText(dom.make("edit-result")), /HTTP 400/);
  assert.match(allText(dom.make("edit-result")), /validation_failed/);
  assert.equal(dom.make("edit-submit").disabled, false);
});

test("v3.3 account creation writes secrets serially (one PUT in flight at a time)", async () => {
  const world = createV32World();
  world.env.CF_API_TOKEN = "cf-token-placeholder-v32";
  world.env.CF_ACCOUNT_ID = "cf-account-placeholder-v32";
  world.env.CF_WORKER_NAME = "wake-worker-placeholder-v32";
  world.env.PUBLIC_BASE_URL = "https://wake.example.test";
  world.env.ACCOUNTS_JSON = "[]";
  world.env.CF_SECRET_RETRY_BACKOFF_MS = "0";

  let putCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = init.method || "GET";
    if (target.includes("/workers/scripts/") && target.endsWith("/settings")) {
      return jsonResponse({ success: true, result: { bindings: [] } });
    }
    if (target.includes("/secrets") && method === "PUT") {
      putCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return jsonResponse({ success: true, result: {} });
    }
    return jsonResponse({ ok: true });
  };

  let result;
  await withGlobalFetch(fetchImpl, async () => {
    const response = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        body: {
          account_id: "acct-serial",
          wake_from: "wake@example.test",
          wake_to: "muse@example.test",
          mail_channel: "resend",
          allowed_user_id: "123456789",
          allowed_chat_ids: "-1001111111111",
          bot_token: "bot-token-placeholder-v32",
          resend_api_key: "re-key-placeholder-v32",
          enabled: true,
        },
      }),
      world.env,
    );
    result = { status: response.status, body: await response.json() };
  });

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(putCount, 6);
  assert.equal(maxInFlight, 1, "secret PUTs must be serial, never concurrent");
  assert.equal(result.body.steps.secrets_written.length, 6);
});

test("v3.2 create form marks resend_api_key required when global default is missing", async () => {
  const world = createV32World();
  const { html, script } = await loadAdminScript(world);
  assert.match(html, /id="resend-required-notice"/);
  assert.match(html, /必填：全局默认未配置/);
  assert.equal(script.includes("var resendDefaultConfigured = false"), true);

  const dom = createEditDom();
  dom.accountForm.elements.resend_api_key.value = "";
  const { fetchImpl, calls } = mockFetch([]);
  runAdminScript(script, dom, { fetchImpl });
  await dom.accountForm.fire("submit");

  assert.equal(calls.length, 0, "client-side required check must skip the request");
  const text = allText(dom.make("result"));
  assert.match(text, /resend_api_key 必填/);
  assert.match(text, /全局默认/);
  assert.equal(dom.make("submit-btn").disabled, false);
});

test("v3.2 create button shows progress and blocks duplicate submits; failure offers retry", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  let resolveFetch;
  const pending = new Promise((resolve) => { resolveFetch = resolve; });
  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    return pending;
  };
  runAdminScript(script, dom, { fetchImpl });

  const first = dom.accountForm.fire("submit");
  assert.equal(dom.make("submit-btn").disabled, true);
  assert.match(dom.make("submit-btn").textContent, /创建中/);
  await dom.accountForm.fire("submit");
  assert.equal(callCount, 1, "duplicate submit must be ignored while in progress");

  resolveFetch(
    new Response('{"ok":false,"error":"provision_failed"}', {
      status: 502,
      headers: { "content-type": "application/json" },
    }),
  );
  await first;
  await tick();

  assert.equal(dom.make("submit-btn").disabled, false);
  assert.equal(dom.make("submit-btn").textContent, "创建账号");
  const text = allText(dom.make("result"));
  assert.match(text, /HTTP 502/);
  assert.match(text, /可重试/);
  assert.equal(text.includes("network_error"), false);
});

test("v3.2 network failure warns to check list before retrying", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("connection reset"); };
  try {
    runAdminScript(script, dom, { fetchImpl: globalThis.fetch });
    await dom.accountForm.fire("submit");
    await tick();
  } finally {
    globalThis.fetch = original;
  }
  const text = allText(dom.make("result"));
  assert.match(text, /network_error/);
  assert.match(text, /账号可能已在后台创建/);
  assert.match(text, /避免重复创建/);
  assert.equal(dom.make("submit-btn").disabled, false);
  assert.equal(dom.make("submit-btn").textContent, "创建账号");
});

test("v3.2 successful creation renders success without spurious network_error", async () => {
  const world = createV32World();
  const { script } = await loadAdminScript(world);
  const dom = createEditDom();
  const successBody = {
    ok: true,
    account: {
      account_id: ACCOUNT_ID,
      wake_from: "wake@example.test",
      wake_to: "muse@example.test",
      mail_channel: "resend",
      enabled: true,
    },
    webhook_url: "https://wake.example.test/webhook/acct-a",
    queue_fetch_secret: "qfs_placeholder_v32",
    queue_fetch_secret_notice: "仅显示一次",
    install_command: "bash muse-side/install.sh --account acct-a",
    verification_mail: { ok: true },
  };
  const { fetchImpl, calls } = mockFetch([
    { status: 200, body: JSON.stringify(successBody) },
  ]);
  runAdminScript(script, dom, { fetchImpl });
  await dom.accountForm.fire("submit");
  await tick();

  assert.equal(calls.length, 1);
  const text = allText(dom.make("result"));
  assert.match(text, /创建成功/);
  assert.equal(text.includes("network_error"), false);
  assert.equal(dom.make("submit-btn").disabled, false);
  assert.equal(dom.accountForm.elements.bot_token.value, "");
  assert.equal(dom.accountForm.elements.resend_api_key.value, "");
});
