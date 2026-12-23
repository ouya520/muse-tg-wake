export const SERVICE_NAME = "muse-tg-wake";
export const VERSION = "3.12.1";

/** 每个账号一个独立 DO 实例；DO 名称由 account_id 派生，保证队列/去重/冷却/重试按账号隔离。 */
export const DO_NAME_PREFIX = "muse-tg-wake:account:";
export const DO_STATE_KEY = "state";

/** 单封唤醒邮件正文上限（硬限制，不通过环境变量放宽）。 */
export const BODY_CHAR_LIMIT = 6000;

/** 每账号 DO 保留的最近已聚合批次数量（队列拉取接口）。 */
export const RECENT_BATCH_MAX = 20;

/** update_id 幂等记录保留时长与最大条数。 */
export const SEEN_TTL_MS = 48 * 60 * 60 * 1000;
export const SEEN_MAX = 5000;

/** v2.7 识别码临时区有效期：10 分钟。 */
export const IDENTIFY_TTL_MS = 10 * 60 * 1000;

/** account_id 只允许小写字母、数字、下划线、连字符；用于路径段与 Secret 后缀推导。 */
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/**
 * v3.1：识别码只允许 [A-Za-z0-9_-]。Telegram 的 /start 深链参数不接受点号，
 * 原 `<account_id>.id_<hex>` 中的点号会让参数被丢弃，导致自动回填失效。
 * 新格式为 `<account_id>-id_<hex>`，仅用连字符/下划线分隔，深链可完整传递。
 */
export const IDENTIFY_CODE_RE = /^[A-Za-z0-9_-]{4,128}$/;

/** 生成识别码：随机段自带 id_ 前缀，便于从尾部稳定解析 account_id。 */
export function makeIdentifyCode(accountId, randomPart) {
  return `${accountId}-${randomPart}`;
}

/**
 * 从识别码解析 account_id：匹配尾部 `-id_<hex>` 之前的段。
 * 由于 account_id 自身可含 `-`/`_`，用「末端固定标记 + 贪婪前缀」避免歧义；
 * 解析不出合法 account_id 时返回空串，由调用方按既有约定拒绝。
 */
export function accountIdFromIdentifyCode(code) {
  if (typeof code !== "string") return "";
  const match = /^(.+)-id_([0-9a-f]{4,128})$/.exec(code);
  const accountId = match ? match[1] : "";
  return ACCOUNT_ID_RE.test(accountId) ? accountId : "";
}

export const DEFAULT_CONFIG = Object.freeze({
  debounceMs: 9000,
  maxDebounceMs: 30000,
  cooldownMs: 75000,
  maxSendAttempts: 5,
  retryBaseMs: 5000,
  retryMaxMs: 300000,
  bodyCharLimit: BODY_CHAR_LIMIT,
  sendTimeoutMs: 10000,
  sendLeaseMs: 60000,
  callbackAnswerTimeoutMs: 3000,
  typingTimeoutMs: 3000,
  presenceTtlMs: 30000,
  fallbackMailMs: 90000,
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function intFromEnv(env, key, fallback) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 报警分级默认阈值（L1 < L2 < L3，时长秒 / 积压条）。 */
export const ALERT_LEVEL_DEFAULTS = Object.freeze([
  Object.freeze({ level: 1, minAgeSec: 180, minBacklog: 5 }),
  Object.freeze({ level: 2, minAgeSec: 600, minBacklog: 10 }),
  Object.freeze({ level: 3, minAgeSec: 1800, minBacklog: 20 }),
]);

function normalizeAlertLevels(env) {
  const levels = ALERT_LEVEL_DEFAULTS.map((d) => ({
    level: d.level,
    minAgeSec: clamp(intFromEnv(env, `ALERT_L${d.level}_AGE_SEC`, d.minAgeSec), 30, 86400),
    minBacklog: clamp(intFromEnv(env, `ALERT_L${d.level}_BACKLOG`, d.minBacklog), 1, 1000),
  }));
  const monotonic = levels.every(
    (l, i) => i === 0 || (l.minAgeSec > levels[i - 1].minAgeSec && l.minBacklog > levels[i - 1].minBacklog),
  );
  if (!monotonic) {
    console.warn("[config] alert thresholds not monotonic (need L1<L2<L3), falling back to defaults");
    return ALERT_LEVEL_DEFAULTS.map((d) => ({ ...d }));
  }
  return levels;
}

function normalizeAlertTelegramChatId(env) {
  const raw = String(env?.ALERT_TELEGRAM_CHAT_ID ?? "").trim();
  if (!raw) return "";
  if (!/^-?\d{1,20}$/.test(raw)) {
    console.warn("[config] ALERT_TELEGRAM_CHAT_ID format invalid, falling back to disabled");
    return "";
  }
  return raw;
}

/**
 * 读取非敏感运行参数（全局生效）。
 * 去抖固定约束在 8-10 秒，封顶固定不超过 30 秒；冷却固定约束在 60-90 秒；
 * 正文上限固定 6000 字符。这些约束避免误配破坏产品语义。
 */
export function loadConfig(env = {}) {
  // v2.4 放宽原 8-10s 约束，允许一键部署模板中的 3000ms 默认值；上限仍为 10000ms。
  const debounceMs = clamp(
    intFromEnv(env, "DEBOUNCE_MS", DEFAULT_CONFIG.debounceMs),
    3000,
    10000,
  );
  const maxDebounceMs = clamp(
    intFromEnv(env, "MAX_DEBOUNCE_MS", DEFAULT_CONFIG.maxDebounceMs),
    debounceMs,
    30000,
  );
  // v2.4 放宽原 60-90s 约束，允许一键部署模板中的 25000ms 默认值；上限仍为 90000ms。
  const cooldownMs = clamp(
    intFromEnv(env, "COOLDOWN_MS", DEFAULT_CONFIG.cooldownMs),
    10000,
    90000,
  );
  const maxSendAttempts = clamp(
    intFromEnv(env, "MAX_SEND_ATTEMPTS", DEFAULT_CONFIG.maxSendAttempts),
    1,
    10,
  );
  const retryBaseMs = clamp(
    intFromEnv(env, "RETRY_BASE_MS", DEFAULT_CONFIG.retryBaseMs),
    100,
    60000,
  );
  const retryMaxMs = clamp(
    intFromEnv(env, "RETRY_MAX_MS", DEFAULT_CONFIG.retryMaxMs),
    retryBaseMs,
    3600000,
  );

  // 在线判定窗口：now - last_presence_at <= presenceTtlMs 视为在线，跳过唤醒邮件只进队列。
  const presenceTtlMs = clamp(
    intFromEnv(env, "PRESENCE_TTL_MS", DEFAULT_CONFIG.presenceTtlMs),
    0,
    3600000,
  );

  // v3.7 延迟邮件兜底：在线跳过邮件的批次若超时未 ack，补发唤醒邮件。
  const fallbackMailMs = clamp(
    intFromEnv(env, "FALLBACK_MAIL_MS", DEFAULT_CONFIG.fallbackMailMs),
    30000,
    600000,
  );

  return {
    debounceMs,
    maxDebounceMs,
    cooldownMs,
    maxSendAttempts,
    retryBaseMs,
    retryMaxMs,
    bodyCharLimit: BODY_CHAR_LIMIT,
    sendTimeoutMs: DEFAULT_CONFIG.sendTimeoutMs,
    sendLeaseMs: DEFAULT_CONFIG.sendLeaseMs,
    callbackAnswerTimeoutMs: DEFAULT_CONFIG.callbackAnswerTimeoutMs,
    typingTimeoutMs: DEFAULT_CONFIG.typingTimeoutMs,
    presenceTtlMs,
    fallbackMailMs,
    // 防漏回报警邮件开关：默认关（不改变现行行为），验收部署时显式
    // ALERTS_ENABLED=1/true/on 开启；开启后仍经分级+去抖才发。
    alertsEnabled: ["1", "true", "on"].includes(
      String(env.ALERTS_ENABLED ?? "").trim().toLowerCase(),
    ),
    // 报警分级阈值可调（env 覆盖，非法/缺失用默认；单位秒/条）。
    // v3.12.1 单调性校验：L1 < L2 < L3（时长与积压两维都须严格递增），
    // 异常时整组回退默认并打日志，不崩溃、不打印配置值。
    alertLevels: normalizeAlertLevels(env),
    alertCooldownMs: clamp(intFromEnv(env, "ALERT_COOLDOWN_MS", 900000), 60000, 86400000),
    // 报警第二通道（可选）：设 ALERT_TELEGRAM_CHAT_ID 后报警同时私聊该 chat，
    // 用本账号 bot_token 发送；不设则只有邮件。chat_id 非密钥，但日志不打印其值。
    // v3.12.1 基础格式校验：只接受整数 chat_id（私聊为正、群为负），
    // 异常时回退默认（空 = 不启用第二通道）并打日志，不崩溃。
    alertTelegramChatId: normalizeAlertTelegramChatId(env),
  };
}

/** account_id -> Secret 后缀：acct-a -> ACCT_A。 */
export function secretSuffixFor(accountId) {
  return String(accountId ?? "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

export function doNameForAccount(accountId) {
  return `${DO_NAME_PREFIX}${accountId}`;
}

export function parseAccountIdFromDoName(name) {
  if (typeof name !== "string" || !name.startsWith(DO_NAME_PREFIX)) return null;
  const id = name.slice(DO_NAME_PREFIX.length);
  return ACCOUNT_ID_RE.test(id) ? id : null;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeEnabled(value) {
  if (value === undefined) return true;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  // 非法值按禁用处理（fail closed）。
  return false;
}

function normalizeChannel(value, fallback) {
  const raw = value === undefined || value === null || String(value).trim() === ""
    ? fallback
    : value;
  const channel = String(raw ?? "").trim().toLowerCase();
  if (channel === "") return "resend";
  if (channel === "resend" || channel === "send_email") return channel;
  return null;
}

/**
 * 解析 ACCOUNTS_JSON。只含非敏感配置：
 * account_id / wake_from / wake_to / mail_channel / enabled。
 * 任何字段非法或重复的账号都会被排除（fail closed），错误只记录代码，不记录配置值。
 */
export function loadAccounts(env = {}) {
  const result = { accounts: [], byId: new Map(), errors: [] };
  const raw = env?.ACCOUNTS_JSON;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    result.errors.push("accounts_json_missing");
    return result;
  }

  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    result.errors.push("accounts_json_invalid");
    return result;
  }

  let list;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.accounts)) {
    list = parsed.accounts;
  } else {
    result.errors.push("accounts_json_not_array");
    return result;
  }

  const seenIds = new Set();
  const seenSuffixes = new Set();

  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      result.errors.push("account_entry_invalid");
      continue;
    }
    const accountId = typeof entry.account_id === "string" ? entry.account_id : "";
    if (!ACCOUNT_ID_RE.test(accountId)) {
      result.errors.push("account_id_invalid");
      continue;
    }
    if (seenIds.has(accountId)) {
      result.errors.push("account_id_duplicate");
      continue;
    }
    const suffix = secretSuffixFor(accountId);
    if (!suffix || seenSuffixes.has(suffix)) {
      result.errors.push("account_secret_suffix_collision");
      continue;
    }
    if (!isNonEmptyString(entry.wake_from) || !isNonEmptyString(entry.wake_to)) {
      result.errors.push("account_mail_address_invalid");
      continue;
    }
    const mailChannel = normalizeChannel(entry.mail_channel, undefined);
    if (mailChannel === null) {
      result.errors.push("account_mail_channel_invalid");
      continue;
    }

    const account = {
      account_id: accountId,
      secret_suffix: suffix,
      wake_from: entry.wake_from.trim(),
      wake_to: entry.wake_to.trim(),
      mail_channel: mailChannel,
      enabled: normalizeEnabled(entry.enabled),
      bot_username: typeof entry.bot_username === "string" && /^[A-Za-z0-9_]{3,32}$/.test(entry.bot_username.trim().replace(/^@/, "")) ? entry.bot_username.trim().replace(/^@/, "") : "",
    };
    seenIds.add(accountId);
    seenSuffixes.add(suffix);
    result.accounts.push(account);
    result.byId.set(accountId, account);
  }

  return result;
}

export function readAccountSecret(env, account, name) {
  const key = `${name}__${account.secret_suffix}`;
  const value = env?.[key];
  if (value === undefined || value === null) return "";
  return String(value);
}

/**
 * 按 account_id 动态解析账号配置与对应 Secrets。
 * 只读取 `${NAME}__${SUFFIX}` 形式的按账号 Secret，绝不回退到全局同名变量，避免跨账号借用。
 */
export function resolveAccount(env, accountId) {
  if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) return null;
  const { byId } = loadAccounts(env);
  const base = byId.get(accountId);
  if (!base) return null;

  const allowedChatIds = new Set(
    readAccountSecret(env, base, "ALLOWED_CHAT_IDS")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );

  return {
    ...base,
    webhook_secret: readAccountSecret(env, base, "TG_WEBHOOK_SECRET"),
    allowed_user_id: readAccountSecret(env, base, "ALLOWED_USER_ID").trim(),
    allowed_chat_ids: allowedChatIds,
    bot_token: readAccountSecret(env, base, "TG_BOT_TOKEN"),
    resend_api_key: readAccountSecret(env, base, "RESEND_API_KEY"),
    queue_fetch_secret: readAccountSecret(env, base, "QUEUE_FETCH_SECRET"),
  };
}

/** 健康检查用摘要：只暴露 account_id 与 enabled，不含邮箱、ID、密钥等任何配置值。 */
export function summarizeAccounts(env = {}) {
  const { accounts, errors } = loadAccounts(env);
  const items = accounts.map((account) => ({
    account_id: account.account_id,
    enabled: account.enabled,
  }));
  return {
    enabled: items.filter((item) => item.enabled).length,
    total: items.length,
    items,
    config_ok: errors.length === 0,
  };
}
