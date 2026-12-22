import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { clearJwksCache } from "../src/admin.js";
import { resolveAccount } from "../src/config.js";

const ADMIN_SECRET = "admin-secret-placeholder-v22";
const CF_TOKEN = "cf-api-token-placeholder-v22";
const CF_ACCOUNT = "00000000000000000000000000000000";
const WORKER_NAME = "muse-tg-wake";
const TEAM_DOMAIN = "team-v22.example.test";
const ACCESS_AUD = "access-aud-placeholder-v22";
const BOT_TOKEN_B = "bot-token-placeholder-b-v22";
const RESEND_KEY_B = "resend-key-placeholder-b";
const SECRET_A = "webhook-secret-placeholder-a";
const QUEUE_SECRET_A = "queue-fetch-secret-placeholder-a";
const BOT_TOKEN_A = "bot-token-placeholder-a";
const RESEND_KEY_A = "resend-key-placeholder-a";

const ACCOUNT_A = Object.freeze({
  account_id: "acct-a",
  wake_from: "wake-a@example.test",
  wake_to: "muse-a@example.test",
  mail_channel: "resend",
  enabled: true,
});
const ACCOUNT_Z = Object.freeze({
  account_id: "acct-z",
  wake_from: "wake-z@example.test",
  wake_to: "muse-z@example.test",
  mail_channel: "cf",
  enabled: false,
});
const EXISTING_ACCOUNTS = [ACCOUNT_A];
const EXISTING_JSON = JSON.stringify(EXISTING_ACCOUNTS);

function baseEnv(overrides = {}) {
  return {
    ACCOUNTS_JSON: EXISTING_JSON,
    ADMIN_SECRET,
    CF_API_TOKEN: CF_TOKEN,
    CF_ACCOUNT_ID: CF_ACCOUNT,
    CF_WORKER_NAME: WORKER_NAME,
    RESEND_API_KEY__ACCT_A: RESEND_KEY_A,
    TG_BOT_TOKEN__ACCT_A: BOT_TOKEN_A,
    TG_WEBHOOK_SECRET__ACCT_A: SECRET_A,
    QUEUE_FETCH_SECRET__ACCT_A: QUEUE_SECRET_A,
    ...overrides,
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function defaultBindings(accountsJson) {
  return [
    { type: "plain_text", name: "DEBOUNCE_MS", text: "9000" },
    { type: "plain_text", name: "ACCOUNTS_JSON", text: accountsJson },
    { type: "secret_text", name: "ADMIN_SECRET" },
    {
      type: "durable_object_namespace",
      name: "WAKE_DO",
      class_name: "WakeCoordinator",
    },
  ];
}

function createAdminFetchMock(options = {}) {
  const calls = [];
  const state = {
    bindings: structuredClone(
      options.bindings ?? defaultBindings(options.accountsJson ?? EXISTING_JSON),
    ),
    secretPutCount: 0,
    patchCount: 0,
  };

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = init.method ?? "GET";

    if (target.endsWith("/cdn-cgi/access/certs")) {
      calls.push({ kind: "jwks", method, url: target });
      if (options.jwksFail) return jsonResponse({}, 500);
      return jsonResponse({ keys: options.jwks ?? [] });
    }

    if (target.startsWith("https://api.cloudflare.com/client/v4/accounts/")) {
      const parsed = new URL(target);
      const marker = `/workers/scripts/${WORKER_NAME}`;
      const index = parsed.pathname.indexOf(marker);
      assert.ok(index >= 0, `unexpected CF path: ${parsed.pathname}`);
      const suffix = parsed.pathname.slice(index + marker.length);

      if (method === "GET" && suffix === "/settings") {
        calls.push({ kind: "settings_get", method });
        if (options.failSettingsGet) {
          return jsonResponse(
            { success: false, errors: [{ code: 10000, message: "denied" }] },
            403,
          );
        }
        return jsonResponse({
          success: true,
          result: { bindings: structuredClone(state.bindings) },
        });
      }

      if (method === "PUT" && suffix === "/secrets") {
        const body = JSON.parse(init.body);
        state.secretPutCount += 1;
        calls.push({
          kind: "secret_put",
          method,
          name: body.name,
          text: body.text,
          type: body.type,
        });
        if (
          options.failSecretAt === state.secretPutCount ||
          options.failSecretName === body.name
        ) {
          return jsonResponse(
            { success: false, errors: [{ code: 10001, message: "secret failed" }] },
            500,
          );
        }
        return jsonResponse({
          success: true,
          result: { name: body.name, type: body.type },
        });
      }

      if (method === "DELETE" && suffix.startsWith("/secrets/")) {
        const name = decodeURIComponent(suffix.slice("/secrets/".length));
        calls.push({ kind: "secret_delete", method, name });
        if (options.failDelete) {
          return jsonResponse(
            { success: false, errors: [{ code: 10002 }] },
            500,
          );
        }
        return jsonResponse({ success: true, result: {} });
      }

      if (method === "PATCH" && suffix === "/settings") {
        state.patchCount += 1;
        assert.equal(typeof init.body?.get, "function", "expected FormData");
        const rawSettings = init.body.get("settings");
        const settings = JSON.parse(rawSettings);
        calls.push({
          kind: "settings_patch",
          method,
          patchIndex: state.patchCount,
          settings,
        });
        if (options.failPatchAt === state.patchCount || options.failPatchAlways) {
          return jsonResponse(
            { success: false, errors: [{ code: 10003, message: "patch failed" }] },
            500,
          );
        }
        state.bindings = settings.bindings;
        return jsonResponse({ success: true, result: { bindings: settings.bindings } });
      }

      throw new Error(`unexpected CF request: ${method} ${suffix}`);
    }

    if (target.startsWith("https://api.telegram.org/bot")) {
      const body = JSON.parse(init.body);
      const token = target.slice(
        "https://api.telegram.org/bot".length,
        target.indexOf("/setWebhook"),
      );
      calls.push({
        kind: "telegram_setwebhook",
        method,
        token,
        body,
      });
      if (options.failTelegram) {
        return jsonResponse(
          { ok: false, error_code: 401, description: "Unauthorized" },
          200,
        );
      }
      return jsonResponse({ ok: true, result: true });
    }

    throw new Error(`unexpected fetch target: ${target}`);
  };

  return { fetchImpl, calls, state };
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

function adminRequest(
  path,
  { method = "GET", headers = {}, body, adminSecret, jwt } = {},
) {
  const requestHeaders = new Headers(headers);
  if (adminSecret !== undefined) {
    requestHeaders.set("X-Admin-Secret", adminSecret);
  }
  if (jwt !== undefined) {
    requestHeaders.set("Cf-Access-Jwt-Assertion", jwt);
  }
  let requestBody;
  if (body !== undefined) {
    requestHeaders.set("content-type", "application/json");
    requestBody = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://muse-tg-wake.example.test${path}`, {
    method,
    headers: requestHeaders,
    body: requestBody,
  });
}

function validPayload(overrides = {}) {
  return {
    account_id: "acct-b",
    wake_from: "wake-b@example.test",
    wake_to: "muse-b@example.test",
    mail_channel: "resend",
    allowed_user_id: "987654321",
    allowed_chat_ids: "987654321,-1001112223334",
    bot_token: BOT_TOKEN_B,
    resend_api_key: RESEND_KEY_B,
    enabled: true,
    ...overrides,
  };
}

function b64url(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buffer.toString("base64url");
}

async function createRsaKeyPair(kid = "kid-v22") {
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
  return {
    privateKey: pair.privateKey,
    jwk: {
      kty: publicJwk.kty,
      n: publicJwk.n,
      e: publicJwk.e,
      alg: "RS256",
      use: "sig",
      kid,
    },
  };
}

async function signAccessJwt(privateKey, kid, payloadOverrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid };
  const payload = {
    aud: ACCESS_AUD,
    iss: `https://${TEAM_DOMAIN}`,
    iat: nowSec - 10,
    exp: nowSec + 3600,
    email: "admin@example.test",
    ...payloadOverrides,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(
    JSON.stringify(payload),
  )}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(Buffer.from(signature))}`;
}

function parseAccountsFromPatchCall(call) {
  const binding = call.settings.bindings.find(
    (item) => item.type === "plain_text" && item.name === "ACCOUNTS_JSON",
  );
  assert.ok(binding, "ACCOUNTS_JSON binding must exist");
  return JSON.parse(binding.text);
}

test("admin endpoints return 503 when neither Access nor ADMIN_SECRET is configured", async () => {
  const env = baseEnv({ ADMIN_SECRET: undefined });
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const page = await worker.fetch(adminRequest("/admin"), env);
    assert.equal(page.status, 503);
    assert.equal((await page.json()).error, "admin_not_configured");

    const create = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        body: validPayload(),
      }),
      env,
    );
    assert.equal(create.status, 503);
    assert.equal((await create.json()).error, "admin_not_configured");
  });
  assert.equal(mock.calls.length, 0);
});

test("admin secret auth: missing/wrong returns 401, correct returns self-contained form page", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const missing = await worker.fetch(adminRequest("/admin"), env);
    assert.equal(missing.status, 401);
    // v2.6：无凭证的 GET 返回 HTML 登录页，用户可输入 Admin Secret。
    assert.match(missing.headers.get("content-type"), /text\/html/);
    const loginPage = await missing.text();
    assert.match(loginPage, /type="password"/);
    assert.match(loginPage, /sessionStorage/);

    const wrong = await worker.fetch(
      adminRequest("/admin", { adminSecret: "wrong-secret-placeholder" }),
      env,
    );
    assert.equal(wrong.status, 401);

    const ok = await worker.fetch(
      adminRequest("/admin", { adminSecret: ADMIN_SECRET }),
      env,
    );
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type"), /text\/html/);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.text();

    for (const field of [
      'name="account_id"',
      'name="wake_from"',
      'name="wake_to"',
      'name="mail_channel"',
      'name="allowed_user_id"',
      'name="allowed_chat_ids"',
      'name="bot_token"',
      'name="resend_api_key"',
      'name="enabled"',
    ]) {
      assert.ok(body.includes(field), `missing form field ${field}`);
    }
    assert.match(body, /<option value="resend">/);
    assert.match(body, /<option value="cf">/);

    // 自包含：无外部资源引用。
    assert.equal(body.includes("http://"), false);
    assert.equal(body.includes("https://"), false);
    assert.equal(/<link\b/i.test(body), false);
    assert.equal(/<script[^>]+src=/i.test(body), false);
    assert.equal(/<img\b/i.test(body), false);

    // 列出现有账号非敏感字段，但不泄露任何 Secret 值。
    assert.ok(body.includes("acct-a"));
    assert.ok(body.includes("wake-a@example.test"));
    assert.ok(body.includes("muse-a@example.test"));
    for (const secretValue of [
      ADMIN_SECRET,
      CF_TOKEN,
      SECRET_A,
      QUEUE_SECRET_A,
      BOT_TOKEN_A,
      RESEND_KEY_A,
    ]) {
      assert.equal(
        body.includes(secretValue),
        false,
        `page must not leak secret value ${secretValue}`,
      );
    }
  });
  assert.equal(mock.calls.length, 0);
});

test("Cloudflare Access JWT verification: valid passes, bad aud/expired/bad signature rejected", async () => {
  clearJwksCache();
  const { privateKey, jwk } = await createRsaKeyPair("kid-v22");
  const env = baseEnv({
    ADMIN_SECRET: undefined,
    CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    CF_ACCESS_AUD: ACCESS_AUD,
  });
  const mock = createAdminFetchMock({ jwks: [jwk] });

  await withFetch(mock.fetchImpl, async () => {
    const token = await signAccessJwt(privateKey, "kid-v22");
    const ok = await worker.fetch(adminRequest("/admin", { jwt: token }), env);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /id="account-form"/);
    assert.ok(
      mock.calls.some(
        (call) =>
          call.kind === "jwks" &&
          call.url === `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`,
      ),
    );

    // 即使同时带了错误的 X-Admin-Secret，Access 有效仍优先通过。
    const accessWins = await worker.fetch(
      adminRequest("/admin", { jwt: token, adminSecret: "wrong" }),
      env,
    );
    assert.equal(accessWins.status, 200);

    const badAud = await signAccessJwt(privateKey, "kid-v22", {
      aud: "other-aud",
    });
    const audRes = await worker.fetch(
      adminRequest("/admin", { jwt: badAud }),
      env,
    );
    assert.equal(audRes.status, 401);

    const expired = await signAccessJwt(privateKey, "kid-v22", {
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const expRes = await worker.fetch(
      adminRequest("/admin", { jwt: expired }),
      env,
    );
    assert.equal(expRes.status, 401);

    const tampered = `${token.slice(0, -4)}AAAA`;
    const sigRes = await worker.fetch(
      adminRequest("/admin", { jwt: tampered }),
      env,
    );
    assert.equal(sigRes.status, 401);

    const noJwt = await worker.fetch(adminRequest("/admin"), env);
    assert.equal(noJwt.status, 401);
  });
});

test("admin POST validation rejects missing/invalid fields without calling Cloudflare", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const missing = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: {},
      }),
      env,
    );
    assert.equal(missing.status, 400);
    const missingBody = await missing.json();
    assert.equal(missingBody.error, "validation_failed");
    for (const field of [
      "account_id",
      "wake_from",
      "wake_to",
      "allowed_user_id",
      "allowed_chat_ids",
      "bot_token",
      "resend_api_key",
    ]) {
      assert.ok(missingBody.fields[field], `expected field error for ${field}`);
    }

    const invalid = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload({
          account_id: "Bad ID!",
          wake_from: "not-an-email",
          wake_to: "also-bad",
          mail_channel: "smtp",
          allowed_user_id: "abc",
          allowed_chat_ids: "123,not-a-chat",
          bot_token: "has space",
          resend_api_key: "has space",
          enabled: "maybe",
        }),
      }),
      env,
    );
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.fields.account_id, "invalid_format");
    assert.equal(invalidBody.fields.wake_from, "invalid_email");
    assert.equal(invalidBody.fields.wake_to, "invalid_email");
    assert.equal(invalidBody.fields.mail_channel, "invalid_channel");
    assert.equal(invalidBody.fields.allowed_user_id, "invalid_user_id");
    assert.equal(invalidBody.fields.allowed_chat_ids, "invalid_chat_ids");
    assert.equal(invalidBody.fields.bot_token, "invalid_token");
    assert.equal(invalidBody.fields.resend_api_key, "invalid_key");
    assert.equal(invalidBody.fields.enabled, "invalid_boolean");

    const badJson = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: "{not-json",
      }),
      env,
    );
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, "bad_json");

    // cf 通道不要求 resend_api_key：应通过字段校验（因后端未配置返回 503 而非 400）
    const cfMissingKey = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload({ mail_channel: "cf", resend_api_key: "" }),
      }),
      baseEnv({ CF_API_TOKEN: undefined }),
    );
    assert.equal(cfMissingKey.status, 503);
  });
  assert.equal(mock.calls.length, 0);
});

test("admin POST returns 503 when Cloudflare backend env is incomplete", async () => {
  const env = baseEnv({ CF_API_TOKEN: undefined, CF_WORKER_NAME: "" });
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, "admin_backend_not_configured");
    assert.deepEqual(body.missing, ["CF_API_TOKEN", "CF_WORKER_NAME"]);
  });
  assert.equal(mock.calls.length, 0);
});

test("admin POST rejects duplicate account_id without writing secrets", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload({ account_id: "acct-a" }),
      }),
      env,
    );
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, "account_exists");
  });
  assert.deepEqual(
    mock.calls.map((call) => call.kind),
    ["settings_get"],
  );
});

test("admin POST success writes secrets, updates ACCOUNTS_JSON preserving others, then setWebhook", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock({
    accountsJson: JSON.stringify([ACCOUNT_A, ACCOUNT_Z]),
  });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.account.account_id, "acct-b");
    assert.equal(body.account.mail_channel, "resend");
    assert.equal(body.account.enabled, true);
    assert.equal(
      body.webhook_url,
      "https://tg-wake.909885.xyz/webhook/acct-b",
    );
    assert.match(body.queue_fetch_secret, /^qfs_[a-f0-9]{48}$/);
    assert.match(body.queue_fetch_secret_notice, /显示一次/);
    assert.deepEqual(body.steps.secrets_written, [
      "TG_WEBHOOK_SECRET__ACCT_B",
      "ALLOWED_USER_ID__ACCT_B",
      "ALLOWED_CHAT_IDS__ACCT_B",
      "QUEUE_FETCH_SECRET__ACCT_B",
      "TG_BOT_TOKEN__ACCT_B",
      "RESEND_API_KEY__ACCT_B",
    ]);

    // 调用顺序：读配置 -> 写 Secret -> 更新配置 -> setWebhook
    assert.deepEqual(
      mock.calls.map((call) => call.kind),
      [
        "settings_get",
        "secret_put",
        "secret_put",
        "secret_put",
        "secret_put",
        "secret_put",
        "secret_put",
        "settings_patch",
        "telegram_setwebhook",
      ],
    );

    const secretPuts = mock.calls.filter((call) => call.kind === "secret_put");
    const secretMap = Object.fromEntries(
      secretPuts.map((call) => [call.name, call.text]),
    );
    assert.equal(secretMap.TG_WEBHOOK_SECRET__ACCT_B.length >= 32, true);
    assert.equal(secretMap.ALLOWED_USER_ID__ACCT_B, "987654321");
    assert.equal(
      secretMap.ALLOWED_CHAT_IDS__ACCT_B,
      "987654321,-1001112223334",
    );
    assert.equal(
      secretMap.QUEUE_FETCH_SECRET__ACCT_B,
      body.queue_fetch_secret,
    );
    assert.equal(secretMap.TG_BOT_TOKEN__ACCT_B, BOT_TOKEN_B);
    assert.equal(secretMap.RESEND_API_KEY__ACCT_B, RESEND_KEY_B);
    for (const call of secretPuts) {
      assert.equal(call.type, "secret_text");
    }

    const patchCall = mock.calls.find((call) => call.kind === "settings_patch");
    assert.deepEqual(patchCall.settings.keep_bindings, ["secret_text", "secret_key"]);
    assert.equal(
      patchCall.settings.bindings.some((b) => b.type === "secret_text"),
      false,
    );
    assert.equal(
      patchCall.settings.bindings.some(
        (b) => b.type === "plain_text" && b.name === "DEBOUNCE_MS" && b.text === "9000",
      ),
      true,
    );
    assert.equal(
      patchCall.settings.bindings.some(
        (b) => b.type === "durable_object_namespace" && b.name === "WAKE_DO",
      ),
      true,
    );
    const accounts = parseAccountsFromPatchCall(patchCall);
    assert.equal(accounts.length, 3);
    assert.deepEqual(accounts[0], ACCOUNT_A);
    assert.deepEqual(accounts[1], ACCOUNT_Z);
    assert.deepEqual(accounts[2], {
      account_id: "acct-b",
      wake_from: "wake-b@example.test",
      wake_to: "muse-b@example.test",
      mail_channel: "resend",
      enabled: true,
    });

    const tgCall = mock.calls.find((call) => call.kind === "telegram_setwebhook");
    assert.equal(tgCall.token, BOT_TOKEN_B);
    assert.equal(tgCall.body.url, "https://tg-wake.909885.xyz/webhook/acct-b");
    assert.equal(
      tgCall.body.secret_token,
      secretMap.TG_WEBHOOK_SECRET__ACCT_B,
    );
    assert.deepEqual(tgCall.body.allowed_updates, ["message", "callback_query"]);

    // 响应与任何错误都不得回显除 QUEUE_FETCH_SECRET 外的 Secret。
    const responseText = JSON.stringify(body);
    for (const value of [
      BOT_TOKEN_B,
      RESEND_KEY_B,
      CF_TOKEN,
      ADMIN_SECRET,
      secretMap.TG_WEBHOOK_SECRET__ACCT_B,
    ]) {
      assert.equal(responseText.includes(value), false);
    }

    // 用更新后的 ACCOUNTS_JSON 与生成的 Secret 构造新环境，新账号可直接解析使用。
    const nextEnv = {
      ACCOUNTS_JSON: JSON.stringify(accounts),
      TG_WEBHOOK_SECRET__ACCT_B: secretMap.TG_WEBHOOK_SECRET__ACCT_B,
      ALLOWED_USER_ID__ACCT_B: secretMap.ALLOWED_USER_ID__ACCT_B,
      ALLOWED_CHAT_IDS__ACCT_B: secretMap.ALLOWED_CHAT_IDS__ACCT_B,
      QUEUE_FETCH_SECRET__ACCT_B: secretMap.QUEUE_FETCH_SECRET__ACCT_B,
      TG_BOT_TOKEN__ACCT_B: secretMap.TG_BOT_TOKEN__ACCT_B,
      RESEND_API_KEY__ACCT_B: secretMap.RESEND_API_KEY__ACCT_B,
    };
    const resolved = resolveAccount(nextEnv, "acct-b");
    assert.ok(resolved);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.webhook_secret, secretMap.TG_WEBHOOK_SECRET__ACCT_B);
    assert.equal(resolved.queue_fetch_secret, body.queue_fetch_secret);
    assert.equal(resolved.allowed_user_id, "987654321");
    assert.equal(resolved.allowed_chat_ids.has("-1001112223334"), true);
    assert.equal(resolved.bot_token, BOT_TOKEN_B);
    assert.equal(resolved.resend_api_key, RESEND_KEY_B);
  });
});

test("admin POST maps mail_channel=cf to send_email, skips RESEND_API_KEY, honors PUBLIC_BASE_URL", async () => {
  const env = baseEnv({ PUBLIC_BASE_URL: "https://wake.example.test/" });
  const mock = createAdminFetchMock();
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload({
          mail_channel: "cf",
          resend_api_key: "",
        }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.account.mail_channel, "send_email");
    assert.equal(body.webhook_url, "https://wake.example.test/webhook/acct-b");
    const secretNames = mock.calls
      .filter((call) => call.kind === "secret_put")
      .map((call) => call.name);
    assert.equal(secretNames.includes("RESEND_API_KEY__ACCT_B"), false);
    const patchCall = mock.calls.find((call) => call.kind === "settings_patch");
    const accounts = parseAccountsFromPatchCall(patchCall);
    assert.equal(accounts[1].mail_channel, "send_email");
    const tgCall = mock.calls.find((call) => call.kind === "telegram_setwebhook");
    assert.equal(tgCall.body.url, "https://wake.example.test/webhook/acct-b");
  });
});

test("admin POST secret write failure stops before config/webhook and cleans written secrets", async () => {
  const env = baseEnv({ CF_SECRET_RETRY_BACKOFF_MS: "0" });
  // v3.3：用 failSecretName 让该 Secret 每次都失败，验证重试 2 次后仍失败并回滚串行前缀。
  const mock = createAdminFetchMock({ failSecretName: "ALLOWED_CHAT_IDS__ACCT_B" });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.failed_step, "secrets");
    assert.equal(body.failed_secret, "ALLOWED_CHAT_IDS__ACCT_B");
    assert.equal(body.completed.config_updated, false);
    assert.equal(body.completed.webhook_set, false);
    // v3.3：改回串行写入，失败时只回滚此前已写入的前缀 Secret。
    assert.deepEqual(body.rollback.secrets_deleted, [
      "TG_WEBHOOK_SECRET__ACCT_B",
      "ALLOWED_USER_ID__ACCT_B",
    ]);
    assert.match(body.hint, /账号未上线/);
    assert.equal(body.detail.http_status, 500);
    // v3.3：失败响应带上重试次数与 CF 错误码/信息（不含 Secret 值）。
    assert.equal(body.retries, 2);
    assert.deepEqual(body.detail.cf_error_codes, [10001]);
    assert.deepEqual(body.detail.cf_error_messages, ["secret failed"]);
    const failedSecretPuts = mock.calls.filter(
      (call) => call.kind === "secret_put" && call.name === "ALLOWED_CHAT_IDS__ACCT_B",
    );
    assert.equal(failedSecretPuts.length, 3, "1 initial attempt + 2 retries");
    const kinds = mock.calls.map((call) => call.kind);
    assert.equal(kinds.includes("settings_patch"), false);
    assert.equal(kinds.includes("telegram_setwebhook"), false);
    const text = JSON.stringify(body);
    assert.equal(text.includes(CF_TOKEN), false);
    assert.equal(text.includes(BOT_TOKEN_B), false);
    assert.equal(text.includes(RESEND_KEY_B), false);
  });
});

test("admin POST config update failure stops before setWebhook and cleans written secrets", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock({ failPatchAt: 1 });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.failed_step, "config");
    assert.equal(body.completed.config_updated, false);
    assert.equal(body.completed.webhook_set, false);
    assert.equal(body.rollback.secrets_deleted.length, 6);
    assert.match(body.hint, /账号未上线/);
    const kinds = mock.calls.map((call) => call.kind);
    assert.equal(kinds.includes("telegram_setwebhook"), false);
  });
});

test("admin POST setWebhook failure rolls back ACCOUNTS_JSON and cleans secrets", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock({ failTelegram: true });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.failed_step, "setWebhook");
    assert.equal(body.detail.code, "telegram_setwebhook_failed");
    assert.equal(body.detail.telegram_description, "Unauthorized");
    assert.equal(body.completed.config_updated, true);
    assert.equal(body.completed.webhook_set, false);
    assert.equal(body.rollback.config_restored, true);
    assert.equal(body.rollback.secrets_deleted.length, 6);
    assert.match(body.hint, /已回滚 ACCOUNTS_JSON/);

    const patchCalls = mock.calls.filter((call) => call.kind === "settings_patch");
    assert.equal(patchCalls.length, 2);
    const rollbackAccounts = parseAccountsFromPatchCall(patchCalls[1]);
    assert.deepEqual(rollbackAccounts, [ACCOUNT_A]);

    const text = JSON.stringify(body);
    for (const value of [BOT_TOKEN_B, RESEND_KEY_B, CF_TOKEN, ADMIN_SECRET]) {
      assert.equal(text.includes(value), false);
    }
  });
});

test("admin POST setWebhook failure reports manual hint when config rollback also fails", async () => {
  const env = baseEnv();
  const mock = createAdminFetchMock({ failTelegram: true, failPatchAt: 2 });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload(),
      }),
      env,
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.failed_step, "setWebhook");
    assert.equal(body.rollback.config_restored, false);
    assert.equal(body.rollback.secrets_deleted.length, 6);
    assert.match(body.hint, /控制台/);
    assert.match(body.hint, /ACCOUNTS_JSON/);
  });
});

test("admin POST preserves multiple existing accounts and does not duplicate ACCOUNTS_JSON binding", async () => {
  const env = baseEnv({ ACCOUNTS_JSON: JSON.stringify([ACCOUNT_A, ACCOUNT_Z]) });
  const mock = createAdminFetchMock({
    accountsJson: JSON.stringify([ACCOUNT_A, ACCOUNT_Z]),
    bindings: defaultBindings(JSON.stringify([ACCOUNT_A, ACCOUNT_Z])),
  });
  await withFetch(mock.fetchImpl, async () => {
    const res = await worker.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        adminSecret: ADMIN_SECRET,
        body: validPayload({ account_id: "acct-b", mail_channel: "cf", resend_api_key: "" }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    const patchCall = mock.calls.find((call) => call.kind === "settings_patch");
    const accountsBindings = patchCall.settings.bindings.filter(
      (b) => b.type === "plain_text" && b.name === "ACCOUNTS_JSON",
    );
    assert.equal(accountsBindings.length, 1);
    const accounts = JSON.parse(accountsBindings[0].text);
    assert.equal(accounts.length, 3);
    assert.deepEqual(accounts[0], ACCOUNT_A);
    assert.deepEqual(accounts[1], ACCOUNT_Z);
    assert.equal(accounts[2].account_id, "acct-b");
  });
});
