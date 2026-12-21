import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import {
  IDENTIFY_CODE_RE,
  accountIdFromIdentifyCode,
  makeIdentifyCode,
} from "../src/config.js";
import { extractStartCode } from "../src/telegram.js";
import { createWorld } from "./helpers.js";

const ADMIN_SECRET = "admin-secret-placeholder-v31";
const ACCOUNT_ID = "acct-a";

function createV31World() {
  const world = createWorld(
    [
      {
        account_id: ACCOUNT_ID,
        wake_from: "wake-a@example.test",
        wake_to: "muse-a@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: "webhook-secret-placeholder-a-v31",
        bot_token: "bot-token-placeholder-a-v31",
        allowed_user_id: "111111111",
        allowed_chat_ids: "-1001111111111",
        resend_api_key: "resend-key-placeholder-a-v31",
      },
      {
        account_id: "acct-b",
        wake_from: "wake-b@example.test",
        wake_to: "muse-b@example.test",
        mail_channel: "resend",
        enabled: true,
        secret: "webhook-secret-placeholder-b-v31",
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
    const status = next?.status ?? 200;
    const bodyText = next?.body ?? '{"ok":true}';
    return new Response(bodyText, {
      status,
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
  removeChild(child) {
    this.children = this.children.filter((item) => item !== child);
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
  select() {}
  scrollIntoView() {}
  reset() {
    for (const item of Object.values(this.elements)) item.value = "";
  }
}

function allText(el) {
  return [el.textContent || "", ...(el.children || []).map(allText)].join(" ");
}

function createAdminDom() {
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

  const form = make("account-form");
  for (const name of [
    "account_id", "wake_from", "wake_to", "mail_channel", "allowed_user_id",
    "allowed_chat_ids", "bot_token", "resend_api_key", "enabled",
  ]) {
    form.elements[name] = new FakeElement("input");
  }
  form.elements.enabled.checked = true;
  form.elements.mail_channel.value = "resend";

  const editForm = make("edit-form");
  for (const name of [
    "wake_from", "wake_to", "mail_channel", "allowed_user_id",
    "allowed_chat_ids", "bot_token", "resend_api_key", "enabled",
  ]) {
    editForm.elements[name] = new FakeElement("input");
  }

  const defaultsForm = make("defaults-form");
  defaultsForm.elements.default_wake_from = new FakeElement("input");
  defaultsForm.elements.default_resend_api_key = new FakeElement("input");

  make("admin_secret").value = ADMIN_SECRET;
  make("edit-account-id").value = "";
  make("confirm-input").value = "";

  const mkButton = (selector, id) => {
    const button = new FakeElement("button");
    button.attrs["data-account"] = id;
    button.attrs["data-enabled"] = "true";
    (doc._buttons[selector] ||= []).push(button);
    return button;
  };
  const deleteButton = mkButton(".delete-btn", ACCOUNT_ID);
  const toggleButton = mkButton(".toggle-btn", ACCOUNT_ID);
  const testButton = mkButton(".test-btn", ACCOUNT_ID);
  mkButton(".edit-btn", ACCOUNT_ID);

  return { doc, ids, make, deleteButton, toggleButton, testButton, form, editForm };
}

async function loadAdminScript(world) {
  const response = await worker.fetch(adminRequest("/admin"), world.env);
  assert.equal(response.status, 200);
  const html = await response.text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  return { html, script };
}

function runAdminScript(script, dom, { fetchImpl, storageValues = {}, reloads = { count: 0 } }) {
  const storageData = new Map(Object.entries(storageValues));
  const sessionStorage = {
    getItem: (key) => (storageData.has(key) ? storageData.get(key) : null),
    setItem: (key, value) => storageData.set(key, String(value)),
    removeItem: (key) => storageData.delete(key),
  };
  const win = {
    confirm() {
      throw new Error("native confirm should not be used");
    },
    location: {
      reload() {
        reloads.count += 1;
      },
    },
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
  return { sessionStorage, storageData, win, reloads };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("v3.1 DELETE contract: auth, confirm body and mismatch rejection", async () => {
  const world = createV31World();
  const unauth = await worker.fetch(
    adminRequest(`/admin/accounts/${ACCOUNT_ID}`, {
      method: "DELETE",
      adminSecret: null,
      body: { confirm: ACCOUNT_ID },
    }),
    world.env,
  );
  assert.equal(unauth.status, 401);

  const mismatch = await worker.fetch(
    adminRequest(`/admin/accounts/${ACCOUNT_ID}`, {
      method: "DELETE",
      body: { confirm: "acct-b" },
    }),
    world.env,
  );
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error, "confirmation_mismatch");
});

test("v3.1 admin page uses inline confirmation and reports HTTP status plus raw error", async () => {
  const world = createV31World();
  const { html, script } = await loadAdminScript(world);
  assert.equal(script.includes("window.confirm("), false);
  for (const marker of [
    "confirm-panel", "confirm-input", "confirm-ok", "confirm-cancel",
    "method: \"DELETE\"", "JSON.stringify({ confirm: id })", "adminHeaders(",
    "readJson(", "showFailure(", "flashAndReload(",
  ]) {
    assert.equal(script.includes(marker), true, `script missing ${marker}`);
  }
  assert.match(html, /请输入账号 ID 确认/);
  const scriptCheck = new Function(script);
  assert.equal(typeof scriptCheck, "function");
});

test("v3.1 delete button asks inline confirmation and sends authenticated DELETE", async () => {
  const world = createV31World();
  const { script } = await loadAdminScript(world);
  const dom = createAdminDom();
  const { fetchImpl, calls } = mockFetch([
    { status: 200, body: '{"ok":true,"account_id":"acct-a"}' },
  ]);
  const { reloads, storageData } = runAdminScript(script, dom, { fetchImpl });

  await dom.deleteButton.fire("click");
  assert.equal(dom.make("confirm-panel").hidden, false);
  assert.equal(dom.make("confirm-expected").textContent, ACCOUNT_ID);

  dom.make("confirm-input").value = "wrong-id";
  await dom.make("confirm-ok").fire("click");
  assert.equal(calls.length, 0);
  assert.match(allText(dom.make("op-result")), /确认输入不匹配/);

  dom.make("confirm-input").value = ACCOUNT_ID;
  await dom.make("confirm-ok").fire("click");
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `/admin/accounts/${ACCOUNT_ID}`);
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].headers["X-Admin-Secret"], ADMIN_SECRET);
  assert.equal(calls[0].body, JSON.stringify({ confirm: ACCOUNT_ID }));
  assert.equal(reloads.count, 1);
  assert.ok(storageData.get("__TG_WAKE_ADMIN_FLASH__"));
});

test("v3.1 delete failure shows HTTP status and server error text", async () => {
  const world = createV31World();
  const { script } = await loadAdminScript(world);
  const dom = createAdminDom();
  const { fetchImpl, calls } = mockFetch([
    {
      status: 500,
      body: '{"ok":false,"error":"account_delete_failed","failed_step":"deleteWebhook"}',
    },
  ]);
  const { reloads } = runAdminScript(script, dom, { fetchImpl });

  await dom.deleteButton.fire("click");
  dom.make("confirm-input").value = ACCOUNT_ID;
  await dom.make("confirm-ok").fire("click");
  await tick();

  const text = allText(dom.make("op-result"));
  assert.match(text, /HTTP 500/);
  assert.match(text, /account_delete_failed/);
  assert.match(text, /failed_step=deleteWebhook/);
  assert.equal(reloads.count, 0);
  assert.equal(dom.make("confirm-panel").hidden, true);
  assert.equal(calls.length, 1);
});

test("v3.1 edit/toggle/test buttons share auth header and error display", async () => {
  const world = createV31World();
  const { script } = await loadAdminScript(world);
  const dom = createAdminDom();
  const failure = {
    status: 400,
    body: '{"ok":false,"error":"validation_failed"}',
  };
  const { fetchImpl, calls } = mockFetch([failure, failure, failure]);
  runAdminScript(script, dom, { fetchImpl });

  await dom.testButton.fire("click");
  await tick();
  assert.match(allText(dom.make("test-result")), /HTTP 400/);
  assert.match(allText(dom.make("test-result")), /validation_failed/);
  assert.equal(calls[0].url, `/admin/accounts/${ACCOUNT_ID}/test`);
  assert.equal(calls[0].headers["X-Admin-Secret"], ADMIN_SECRET);

  await dom.toggleButton.fire("click");
  assert.equal(dom.make("confirm-panel").hidden, false);
  dom.make("confirm-input").value = ACCOUNT_ID;
  await dom.make("confirm-ok").fire("click");
  await tick();
  assert.match(allText(dom.make("op-result")), /HTTP 400/);
  assert.equal(calls[1].url, `/admin/accounts/${ACCOUNT_ID}/toggle`);
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].headers["X-Admin-Secret"], ADMIN_SECRET);

  dom.make("edit-account-id").value = ACCOUNT_ID;
  await dom.editForm.fire("submit");
  await tick();
  assert.match(allText(dom.make("edit-result")), /HTTP 400/);
  assert.match(allText(dom.make("edit-result")), /validation_failed/);
  assert.equal(calls[2].url, `/admin/accounts/${ACCOUNT_ID}`);
  assert.equal(calls[2].method, "PATCH");
  assert.equal(calls[2].headers["X-Admin-Secret"], ADMIN_SECRET);
});

test("v3.1 identify code is Telegram /start-safe and round-trips account_id", () => {
  const code = makeIdentifyCode(ACCOUNT_ID, `id_${"a".repeat(36)}`);

  // 识别码只含 [A-Za-z0-9_-]，没有点号；Telegram /start 深链参数不会被丢弃。
  assert.match(code, /^[A-Za-z0-9_-]+$/);
  assert.match(code, IDENTIFY_CODE_RE);
  assert.equal(code.includes("."), false);
  assert.equal(code, `acct-a-id_${"a".repeat(36)}`);

  // 深链 start 参数经 encodeURIComponent 后仍原样到达。
  const deepLink = `https://t.me/Wake_Test_Bot?start=${encodeURIComponent(code)}`;
  assert.equal(new URL(deepLink).searchParams.get("start"), code);

  // /start <code> 能被解析；account_id 可从尾部标记稳定还原（含连字符的账号）。
  assert.equal(
    extractStartCode({
      message: { text: `/start ${code}`, from: { id: 1 }, chat: { id: 1 } },
    }),
    code,
  );
  assert.equal(accountIdFromIdentifyCode(code), ACCOUNT_ID);
  assert.equal(
    accountIdFromIdentifyCode(
      makeIdentifyCode("wake-test-bot-2026-2", `id_${"b".repeat(36)}`),
    ),
    "wake-test-bot-2026-2",
  );

  // 旧的点号格式不再被接受，防止回归到会被 Telegram 丢弃的格式。
  assert.equal(accountIdFromIdentifyCode("acct-a.id_abcdef"), "");
  assert.equal(
    extractStartCode({ message: { text: "/start acct-a.id_abcdef" } }),
    null,
  );
});
