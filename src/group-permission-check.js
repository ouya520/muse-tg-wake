// muse-tg-wake 群权限自检（独立可集成实现，未部署）
//
// 纯只读：只调用 getMe / getWebhookInfo / getChatMember，绝不 setWebhook、
// 不发消息、不改群设置。Bot token 只在服务端拼 Telegram API URL 时使用，
// 不出现在返回值、错误信息或日志里；webhook URL 展示前打码 query。
//
// 集成假设（本地无 v3.9.0 代码，按架构描述）：
// - admin 已有鉴权中间件，自检接口挂在其后，如 POST /admin/api/group-permission-check；
// - 服务端按账号/Bot 从现有密钥存储取 botToken 与配置
//   { expectedBotId, expectedUsername, expectedWebhookUrl, groupChatId }，
//   前端只传账号标识，不传 token；
// - 页面按钮调用接口后按 checks[].status 渲染通过/警告/不通过。

export const READ_ONLY_METHODS = Object.freeze([
  "getMe",
  "getWebhookInfo",
  "getChatMember",
]);

const STATUS_RANK = { pass: 0, warn: 1, fail: 2 };

function worst(statuses) {
  return statuses.reduce(
    (acc, s) => (STATUS_RANK[s] > STATUS_RANK[acc] ? s : acc),
    "pass",
  );
}

/** 打码 URL：保留 origin+path，query 值全掩，疑似 token 的路径段也掩。 */
export function maskUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    const path = u.pathname
      .split("/")
      .map((seg) =>
        /\d{5,}:[A-Za-z0-9_-]{20,}/.test(seg)
          ? seg.replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, "***")
          : seg,
      )
      .join("/");
    const query = [...u.searchParams.keys()]
      .map((k) => `${k}=***`)
      .join("&");
    return u.origin + path + (query ? `?${query}` : "");
  } catch {
    return "***";
  }
}

/** 脱敏摘要：截断、去掉 token 形态与带 query 的 URL。 */
export function sanitizeSummary(text, maxLen = 120) {
  if (!text || typeof text !== "string") return null;
  const cleaned = text
    .replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, "***")
    .replace(/https?:\/\/\S+/g, (m) => maskUrl(m) ?? "***")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) + "…" : cleaned;
}

function normalizeUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function callTelegram({ botToken, method, params, fetchImpl, timeoutMs }) {
  if (!READ_ONLY_METHODS.includes(method)) {
    throw new Error(`method_not_allowed:${method}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params ?? {}),
        signal: controller.signal,
        redirect: "manual",
      },
    );
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) {
      const code = data?.error_code ?? res.status ?? "unknown";
      throw new Error(`telegram_error:${code}`);
    }
    return data.result;
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("telegram_timeout");
    if (typeof err?.message === "string" && err.message.startsWith("telegram_")) {
      throw err;
    }
    // 网络层错误只报类别，绝不带 URL/token。
    throw new Error("telegram_network_error");
  } finally {
    clearTimeout(timer);
  }
}

function checkResult(id, status, reason, details = {}) {
  return { id, status, reason, details };
}

async function checkGetMe(ctx) {
  const me = await callTelegram({ ...ctx, method: "getMe" });
  const details = {
    bot_id: me?.id ?? null,
    username: me?.username ?? null,
    is_bot: Boolean(me?.is_bot),
  };
  const problems = [];
  if (ctx.expectedBotId != null && String(me?.id) !== String(ctx.expectedBotId)) {
    problems.push(`bot_id 不一致（配置 ${ctx.expectedBotId}，实际 ${me?.id ?? "未知"}）`);
  }
  const expectedName = ctx.expectedUsername?.replace(/^@/, "").toLowerCase();
  if (expectedName && (me?.username ?? "").toLowerCase() !== expectedName) {
    problems.push(
      `username 不一致（配置 @${expectedName}，实际 @${me?.username ?? "未知"}）`,
    );
  }
  if (!me?.is_bot) problems.push("getMe 返回的不是 Bot 账号");
  if (problems.length > 0) {
    return { check: checkResult("getMe", "fail", problems.join("；"), details), me };
  }
  return {
    check: checkResult("getMe", "pass", "Bot 身份与配置一致", details),
    me,
  };
}

async function checkWebhook(ctx) {
  const info = await callTelegram({ ...ctx, method: "getWebhookInfo" });
  const details = {
    url: maskUrl(info?.url),
    pending_update_count: info?.pending_update_count ?? null,
    last_error_at: info?.last_error_date
      ? new Date(info.last_error_date * 1000).toISOString()
      : null,
    last_error_summary: sanitizeSummary(info?.last_error_message),
    allowed_updates: Array.isArray(info?.allowed_updates)
      ? info.allowed_updates
      : null,
    max_connections: info?.max_connections ?? null,
  };
  const fails = [];
  const warns = [];
  if (!info?.url) {
    fails.push("webhook URL 为空，未设置 webhook");
  } else if (
    ctx.expectedWebhookUrl &&
    normalizeUrl(info.url) !== normalizeUrl(ctx.expectedWebhookUrl)
  ) {
    fails.push(
      `webhook URL 与预期不一致（预期 ${maskUrl(ctx.expectedWebhookUrl)}，实际 ${details.url}）`,
    );
  }
  if ((info?.pending_update_count ?? 0) > 0) {
    warns.push(`有 ${info.pending_update_count} 条积压更新未处理`);
  }
  if (info?.last_error_date) {
    warns.push(
      `最近一次投递错误 ${details.last_error_at}：${details.last_error_summary ?? "无摘要"}`,
    );
  }
  if (
    Array.isArray(info?.allowed_updates) &&
    info.allowed_updates.length > 0 &&
    !info.allowed_updates.includes("message")
  ) {
    warns.push("allowed_updates 未包含 message，群消息可能收不到");
  }
  if (fails.length > 0) {
    return checkResult("getWebhookInfo", "fail", fails.join("；"), details);
  }
  if (warns.length > 0) {
    return checkResult("getWebhookInfo", "warn", warns.join("；"), details);
  }
  return checkResult("getWebhookInfo", "pass", "webhook 配置正常，无积压无最近错误", details);
}

async function checkChatMember(ctx, botId) {
  if (ctx.groupChatId == null) {
    return checkResult("getChatMember", "warn", "未配置群，跳过群权限检查", {
      status: null,
    });
  }
  if (botId == null) {
    return checkResult(
      "getChatMember",
      "fail",
      "拿不到 Bot id（getMe 失败且未配置 bot_id），无法查群成员状态",
      { status: null },
    );
  }
  const member = await callTelegram({
    ...ctx,
    method: "getChatMember",
    params: { chat_id: ctx.groupChatId, user_id: botId },
  });
  const status = member?.status ?? null;
  const details = { status, chat_id: ctx.groupChatId };
  if (status === "left" || status === "kicked") {
    return checkResult(
      "getChatMember",
      "fail",
      status === "kicked" ? "Bot 已被踢出群" : "Bot 不在群里",
      details,
    );
  }
  if (status === "restricted") {
    if (member?.can_send_messages === false || member?.is_member === false) {
      return checkResult(
        "getChatMember",
        "fail",
        "Bot 在群内被限制，缺发消息权限（can_send_messages）",
        details,
      );
    }
    return checkResult("getChatMember", "warn", "Bot 在群内受限，但仍可发消息", details);
  }
  if (status === "administrator" || status === "creator") {
    const missingOptional = [];
    if (status === "administrator") {
      if (member?.can_delete_messages === false) missingOptional.push("can_delete_messages");
      if (member?.can_pin_messages === false) missingOptional.push("can_pin_messages");
    }
    details.missing_optional_permissions = missingOptional;
    if (missingOptional.length > 0) {
      return checkResult(
        "getChatMember",
        "warn",
        `Bot 是管理员可发消息，但缺可选管理权限：${missingOptional.join("、")}`,
        details,
      );
    }
    return checkResult("getChatMember", "pass", "Bot 是群管理员，权限齐全", details);
  }
  if (status === "member") {
    return checkResult(
      "getChatMember",
      "pass",
      "Bot 是普通成员，能发消息",
      details,
    );
  }
  return checkResult("getChatMember", "warn", `Bot 群状态未知：${status ?? "无返回"}`, details);
}

function failureCheck(id, err) {
  const reason =
    err?.message === "telegram_timeout"
      ? "Telegram API 超时"
      : err?.message?.startsWith("telegram_error:")
        ? `Telegram API 报错（${err.message.split(":")[1]}）`
        : "Telegram API 请求失败";
  return checkResult(id, "fail", reason, {});
}

/**
 * 跑三项只读自检。一项失败不拖垮其他项。
 * 入参 botToken 只在服务端使用，返回值不含 token/secret。
 */
export async function runGroupPermissionChecks({
  botToken,
  expectedBotId = null,
  expectedUsername = null,
  expectedWebhookUrl = null,
  groupChatId = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = 8000,
  now = Date.now(),
} = {}) {
  if (!botToken || typeof botToken !== "string") {
    return {
      overall: "fail",
      checked_at: new Date(now).toISOString(),
      checks: [
        checkResult("getMe", "fail", "未配置 Bot token，无法自检", {}),
        checkResult("getWebhookInfo", "fail", "未配置 Bot token，无法自检", {}),
        checkResult("getChatMember", "fail", "未配置 Bot token，无法自检", {}),
      ],
    };
  }
  const ctx = {
    botToken,
    expectedBotId,
    expectedUsername,
    expectedWebhookUrl,
    groupChatId,
    fetchImpl,
    timeoutMs,
  };

  let meCheck;
  let me = null;
  try {
    ({ check: meCheck, me } = await checkGetMe(ctx));
  } catch (err) {
    meCheck = failureCheck("getMe", err);
  }

  const [webhookCheck, memberCheck] = await Promise.all([
    checkWebhook(ctx).catch((err) => failureCheck("getWebhookInfo", err)),
    checkChatMember(ctx, me?.id ?? expectedBotId).catch((err) =>
      failureCheck("getChatMember", err),
    ),
  ]);

  const checks = [meCheck, webhookCheck, memberCheck];
  return {
    overall: worst(checks.map((c) => c.status)),
    checked_at: new Date(now).toISOString(),
    checks,
  };
}
