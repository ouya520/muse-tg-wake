import { doNameForAccount, secretSuffixFor } from "../src/config.js";
import { WakeCoordinator } from "../src/durable-object.js";

export const ACCOUNT_A = "acct-a";
export const ACCOUNT_B = "acct-b";

export const SECRET = "webhook-secret-placeholder-a";
export const SECRET_B = "webhook-secret-placeholder-b";
export const USER_ID = 123456789;
export const USER_ID_B = 987654321;
export const PRIVATE_CHAT_ID = 123456789;
export const GROUP_CHAT_ID = -1009876543210;
export const GROUP_CHAT_ID_B = -1001112223334;
export const BOT_TOKEN = "bot-token-placeholder-a";
export const BOT_TOKEN_B = "bot-token-placeholder-b";
export const RESEND_KEY = "resend-key-placeholder-a";
export const RESEND_KEY_B = "resend-key-placeholder-b";
export const QUEUE_SECRET = "queue-fetch-secret-placeholder-a";
export const QUEUE_SECRET_B = "queue-fetch-secret-placeholder-b";
export const FROM_EMAIL = "wake-a@example.test";
export const TO_EMAIL = "muse-a@example.test";
export const FROM_EMAIL_B = "wake-b@example.test";
export const TO_EMAIL_B = "muse-b@example.test";
export const T0 = 1_800_000_000_000; // 2027-01-15T08:00:00.000Z

export function createClock(start = T0) {
  let current = start;
  return {
    now: () => current,
    set: (value) => {
      current = value;
    },
    advance: (ms) => {
      current += ms;
    },
  };
}

export class FakeStorage {
  constructor() {
    this.data = new Map();
    this.alarm = null;
    this.puts = 0;
    this.deletes = 0;
    this.setAlarmCalls = 0;
  }

  async get(key) {
    return this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
  }

  async put(key, value) {
    this.puts += 1;
    this.data.set(key, structuredClone(value));
  }

  async delete(key) {
    this.deletes += 1;
    this.data.delete(key);
  }

  async setAlarm(time) {
    this.setAlarmCalls += 1;
    this.alarm = Number(time);
  }

  async deleteAlarm() {
    this.alarm = null;
  }

  async getAlarm() {
    return this.alarm;
  }
}

export function createFetchMock(options = {}) {
  const resendCalls = [];
  const answerCalls = [];
  const typingCalls = [];
  let resendCount = 0;

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);

    if (target.includes("api.resend.com/emails")) {
      resendCount += 1;
      const body = JSON.parse(init.body);
      const plan = options.resendPlan || [];
      const action = plan[resendCount - 1];
      const call = {
        index: resendCount,
        url: target,
        method: init.method,
        headers: init.headers || {},
        body,
        succeeded: false,
      };
      resendCalls.push(call);

      if (options.failAlways || action === "fail") {
        return new Response(JSON.stringify({ message: "mock failure" }), {
          status: 500,
        });
      }
      if (action && typeof action === "object" && action.status) {
        return new Response(JSON.stringify({ message: "mock failure" }), {
          status: action.status,
        });
      }
      call.succeeded = true;
      return new Response(JSON.stringify({ id: `email_${resendCount}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (target.includes("/answerCallbackQuery")) {
      answerCalls.push({
        url: target,
        method: init.method,
        headers: init.headers || {},
        body: JSON.parse(init.body || "{}"),
      });
      if (options.answerFails) throw new Error("mock answer failure");
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
      });
    }

    if (target.includes("/sendChatAction")) {
      typingCalls.push({
        url: target,
        method: init.method,
        headers: init.headers || {},
        body: JSON.parse(init.body || "{}"),
      });
      if (options.typingFails) {
        return new Response(JSON.stringify({ ok: false, description: "mock failure" }), {
          status: 500,
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
      });
    }

    throw new Error(`unexpected fetch target: ${target}`);
  };

  return { fetchImpl, resendCalls, answerCalls, typingCalls };
}

export function createEmailBindingMock(options = {}) {
  const calls = [];
  let count = 0;
  return {
    calls,
    async send(message) {
      count += 1;
      calls.push({ ...message, index: count });
      const plan = options.failPlan || [];
      if (options.failAlways || plan[count - 1]) {
        const error = new Error("mock binding failure");
        error.code = "E_DELIVERY_FAILED";
        throw error;
      }
      return { messageId: `binding_msg_${count}` };
    },
  };
}

export const DEFAULT_ACCOUNT_DEF = Object.freeze({
  account_id: ACCOUNT_A,
  wake_from: FROM_EMAIL,
  wake_to: TO_EMAIL,
  mail_channel: "resend",
  enabled: true,
  secret: SECRET,
  allowed_user_id: String(USER_ID),
  allowed_chat_ids: `${PRIVATE_CHAT_ID},${GROUP_CHAT_ID}`,
  resend_api_key: RESEND_KEY,
  queue_fetch_secret: QUEUE_SECRET,
  bot_token: undefined,
});

/**
 * 构造多账号测试环境：
 * - ACCOUNTS_JSON 只含非敏感项
 * - Secrets 以 `NAME__SUFFIX` 注入 env
 * - 每个账号一个独立 coordinator / storage / clock / fetchMock
 * - 共享 namespace 按 DO 名称分发到对应账号实例
 */
export function createWorld(defs, options = {}) {
  const env = { GROUP_CHAT_ENABLED: "1", PRIVATE_FAST_LANE: "0", ...(options.env || {}) };
  const entries = [];
  const byAccountId = new Map();
  const byDoName = new Map();

  for (const rawDef of defs) {
    const def = { ...rawDef };
    const suffix = secretSuffixFor(def.account_id);
    const entry = {
      account_id: def.account_id,
      wake_from: def.wake_from,
      wake_to: def.wake_to,
      enabled: def.enabled !== false,
    };
    if (def.mail_channel !== undefined) entry.mail_channel = def.mail_channel;
    entries.push(entry);

    if (def.secret !== undefined) env[`TG_WEBHOOK_SECRET__${suffix}`] = def.secret;
    if (def.allowed_user_id !== undefined) {
      env[`ALLOWED_USER_ID__${suffix}`] = String(def.allowed_user_id);
    }
    if (def.allowed_chat_ids !== undefined) {
      env[`ALLOWED_CHAT_IDS__${suffix}`] = String(def.allowed_chat_ids);
    }
    if (def.bot_token !== undefined) {
      env[`TG_BOT_TOKEN__${suffix}`] = def.bot_token;
    }
    if (def.resend_api_key !== undefined) {
      env[`RESEND_API_KEY__${suffix}`] = def.resend_api_key;
    }
    if (def.queue_fetch_secret !== undefined) {
      env[`QUEUE_FETCH_SECRET__${suffix}`] = def.queue_fetch_secret;
    }
    if (def.binding !== undefined) {
      env.WAKE_EMAIL = def.binding;
    }
    if (def.extraEnv) Object.assign(env, def.extraEnv);

    const clock = createClock(options.start ?? T0);
    const fetchMock =
      def.fetchMock || createFetchMock(def.fetchOptions || options.fetchOptions || {});
    const storage = new FakeStorage();
    const state = { storage, id: { name: doNameForAccount(def.account_id) } };
    const coordinator = new WakeCoordinator(state, env, {
      accountId: def.account_id,
      now: clock.now,
      fetch: fetchMock.fetchImpl,
      batchIdFactory: def.batchIdFactory ?? options.batchIdFactory,
    });
    const view = {
      accountId: def.account_id,
      def,
      clock,
      env,
      storage,
      state,
      coordinator,
      fetchMock,
      binding: def.binding,
      workerEnv: env,
    };
    byAccountId.set(def.account_id, view);
    byDoName.set(doNameForAccount(def.account_id), view);
  }

  env.ACCOUNTS_JSON = JSON.stringify(entries);

  const namespace = {
    idFromName(name) {
      namespace.lastName = name;
      namespace.lastId = name;
      return name;
    },
    get(id) {
      const view = byDoName.get(id);
      if (!view) throw new Error(`no DO stub for ${id}`);
      return { fetch: (request) => view.coordinator.fetch(request) };
    },
  };
  env.WAKE_DO = namespace;

  for (const view of byAccountId.values()) {
    view.namespace = namespace;
  }

  return {
    env,
    namespace,
    byAccountId,
    get(accountId) {
      return byAccountId.get(accountId);
    },
  };
}

function applyEnvOverridesToDef(baseDef, envOverrides = {}) {
  const def = { ...baseDef };
  const map = {
    TG_WEBHOOK_SECRET: "secret",
    ALLOWED_USER_ID: "allowed_user_id",
    ALLOWED_CHAT_IDS: "allowed_chat_ids",
    TG_BOT_TOKEN: "bot_token",
    RESEND_API_KEY: "resend_api_key",
    QUEUE_FETCH_SECRET: "queue_fetch_secret",
    MAIL_CHANNEL: "mail_channel",
    WAKE_FROM_EMAIL: "wake_from",
    WAKE_TO_EMAIL: "wake_to",
  };
  for (const [envKey, defKey] of Object.entries(map)) {
    if (Object.prototype.hasOwnProperty.call(envOverrides, envKey)) {
      def[defKey] = envOverrides[envKey];
    }
  }
  return def;
}

export function createHarness(overrides = {}) {
  const envOverrides = overrides.env || {};
  const def = applyEnvOverridesToDef(
    { ...DEFAULT_ACCOUNT_DEF, ...(overrides.account || {}) },
    envOverrides,
  );

  const globalEnv = {};
  const passthroughKeys = [
    "MAX_SEND_ATTEMPTS",
    "RETRY_BASE_MS",
    "RETRY_MAX_MS",
    "DEBOUNCE_MS",
    "MAX_DEBOUNCE_MS",
    "COOLDOWN_MS",
    "PRESENCE_TTL_MS",
    "GROUP_CHAT_ENABLED",
    "PRIVATE_FAST_LANE",
    "PRIVATE_FAST_LANE_MAX_PER_MIN",
  ];
  for (const key of passthroughKeys) {
    if (Object.prototype.hasOwnProperty.call(envOverrides, key)) {
      globalEnv[key] = envOverrides[key];
    }
  }
  if (Object.prototype.hasOwnProperty.call(envOverrides, "WAKE_EMAIL")) {
    globalEnv.WAKE_EMAIL = envOverrides.WAKE_EMAIL;
  }

  const world = createWorld([def], {
    start: overrides.start,
    env: globalEnv,
    fetchOptions: overrides.fetchOptions,
    batchIdFactory: overrides.batchIdFactory,
  });
  const view = world.get(def.account_id);
  if (overrides.fetchMock) {
    // 复用外部 fetchMock：重建 coordinator 绑定该 mock。
    view.fetchMock = overrides.fetchMock;
    view.coordinator = new WakeCoordinator(view.state, view.env, {
      accountId: def.account_id,
      now: view.clock.now,
      fetch: overrides.fetchMock.fetchImpl,
      batchIdFactory: overrides.batchIdFactory,
    });
    world.namespace.get = (id) => {
      const target = world.byAccountId.get(def.account_id);
      if (id !== doNameForAccount(def.account_id)) {
        throw new Error(`no DO stub for ${id}`);
      }
      return { fetch: (request) => target.coordinator.fetch(request) };
    };
  }
  view.world = world;
  return view;
}

export function makeMessageUpdate({
  update_id,
  user_id = USER_ID,
  chat_id = PRIVATE_CHAT_ID,
  chat_type = "private",
  message_id = 1,
  text,
  date = 1767225600,
  ...extra
}) {
  const message = {
    message_id,
    from: { id: user_id, is_bot: false, first_name: "Owner" },
    chat: { id: chat_id, type: chat_type },
    date,
    ...extra,
  };
  if (text !== undefined) message.text = text;
  return { update_id, message };
}

export function makeCallbackUpdate({
  update_id,
  user_id = USER_ID,
  chat_id = PRIVATE_CHAT_ID,
  chat_type = "private",
  message_id = 10,
  data,
  callback_id,
}) {
  return {
    update_id,
    callback_query: {
      id: callback_id ?? `cbq_${update_id}`,
      from: { id: user_id, is_bot: false, first_name: "Owner" },
      message: {
        message_id,
        chat: { id: chat_id, type: chat_type },
        date: 1767225600,
      },
      data,
    },
  };
}

export function webhookRequest(
  update,
  {
    secret = SECRET,
    method = "POST",
    path = `/webhook/${ACCOUNT_A}`,
    headers = {},
    rawBody,
  } = {},
) {
  const requestHeaders = new Headers(headers);
  if (secret !== null) {
    requestHeaders.set("X-Telegram-Bot-Api-Secret-Token", secret);
  }
  requestHeaders.set("content-type", "application/json");
  const body =
    rawBody !== undefined
      ? rawBody
      : method === "GET" || method === "HEAD"
        ? undefined
        : JSON.stringify(update);
  return new Request(`https://muse-tg-wake.example.test${path}`, {
    method,
    headers: requestHeaders,
    body,
  });
}

export async function sendWebhook(harness, update, options = {}) {
  const worker = (await import("../src/index.js")).default;
  const path = options.path ?? `/webhook/${harness.accountId}`;
  const response = await worker.fetch(
    webhookRequest(update, { ...options, path }),
    harness.env,
  );
  return { response, body: await response.json() };
}

export async function ingest(harness, update) {
  const response = await harness.coordinator.fetch(
    new Request("https://wake-do.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-muse-account-id": harness.accountId,
      },
      body: JSON.stringify(update),
    }),
  );
  return { response, body: await response.json() };
}

/**
 * 按时间顺序推进假时钟并执行所有 <= target 的 alarm。
 * 不直接跳过未到期的 alarm，用于验证“之前不发、到点才发”。
 */
export async function advance(harness, target, { maxSteps = 200 } = {}) {
  const { clock, coordinator, storage } = harness;
  let steps = 0;
  while (true) {
    const alarm = await storage.getAlarm();
    if (alarm === null || alarm > target) break;
    clock.set(Math.max(clock.now(), alarm));
    await coordinator.alarm();
    steps += 1;
    if (steps > maxSteps) {
      throw new Error("advance() exceeded max alarm steps");
    }
  }
  if (target > clock.now()) clock.set(target);
}

export async function readState(harness) {
  return harness.storage.get("state");
}

export function deliveredEmails(fetchMock) {
  return fetchMock.resendCalls.filter((call) => call.succeeded).map((call) => call.body);
}
