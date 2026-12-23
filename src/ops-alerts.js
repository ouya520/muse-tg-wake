// 防漏回/慢回报警（只读评估 + 去抖状态机）
// 输入只用批次元数据（batch_id/created_ts/acked），报警载荷绝不带消息全文/密钥。

export const ALERT_DEFAULTS = Object.freeze({
  // 与现行机制对齐：90s 未 ack 延迟邮件兜底，180s overdue 重唤醒；
  // 报警从 180s 起分级，避免和兜底邮件重复吵。
  levels: Object.freeze([
    { level: 1, minAgeSec: 180, minBacklog: 5 },
    { level: 2, minAgeSec: 600, minBacklog: 10 },
    { level: 3, minAgeSec: 1800, minBacklog: 20 },
  ]),
  // 同级别同批次集合的重复报警冷却；升级立即报，恢复只报一次。
  cooldownMs: 15 * 60 * 1000,
});

export function evaluateBacklog({ batches = [], pendingCount = 0, now = Date.now() } = {}, opts = {}) {
  const levels = opts.levels || ALERT_DEFAULTS.levels;
  const unacked = (Array.isArray(batches) ? batches : []).filter(
    (b) => b && !b.acked && typeof b.created_ts === "number",
  );
  const backlog = unacked.length + Math.max(0, pendingCount || 0);
  const oldestAgeSec = unacked.length
    ? Math.max(0, Math.floor((now - Math.min(...unacked.map((b) => b.created_ts))) / 1000))
    : 0;
  let level = 0;
  for (const rule of levels) {
    if (oldestAgeSec >= rule.minAgeSec || backlog >= rule.minBacklog) {
      level = Math.max(level, rule.level);
    }
  }
  return {
    level,
    unacked_count: unacked.length,
    pending_count: Math.max(0, pendingCount || 0),
    backlog,
    oldest_age_sec: oldestAgeSec,
    batch_ids: unacked.map((b) => String(b.batch_id)).slice(0, 20),
  };
}

/**
 * 去抖状态机：prev = { level, signature, last_notified_at, alerting }
 * 返回 { notify: 'alert'|'recovery'|null, evaluation, next_state, payload }
 * payload 只含批次/时长/积压数，可直接拼报警邮件正文。
 */
export function alertDecision(input, prev = null, opts = {}) {
  const now = input?.now ?? Date.now();
  const cooldownMs = opts.cooldownMs ?? ALERT_DEFAULTS.cooldownMs;
  const evaluation = evaluateBacklog(input, opts);
  const signature = evaluation.batch_ids.join(",");
  const prevState = prev && typeof prev === "object" ? prev : { level: 0, signature: "", last_notified_at: 0, alerting: false };

  let notify = null;
  if (evaluation.level > 0) {
    const escalated = evaluation.level > (prevState.level || 0);
    const cooledDown = now - (prevState.last_notified_at || 0) >= cooldownMs;
    const changed = signature !== prevState.signature;
    if (!prevState.alerting || escalated || (changed && cooledDown) || cooledDown) {
      notify = "alert";
    }
  } else if (prevState.alerting) {
    notify = "recovery";
  }

  const next_state = {
    level: evaluation.level,
    signature,
    alerting: evaluation.level > 0,
    last_notified_at: notify ? now : prevState.last_notified_at || 0,
  };
  const payload = {
    kind: notify,
    level: evaluation.level,
    unacked_count: evaluation.unacked_count,
    pending_count: evaluation.pending_count,
    backlog: evaluation.backlog,
    oldest_age_sec: evaluation.oldest_age_sec,
    batch_ids: evaluation.batch_ids,
  };
  return { notify, evaluation, next_state, payload };
}

export function renderAlertText(accountId, payload) {
  if (payload.kind === "recovery") {
    return [
      "===== MUSE TG WAKE ALERT RECOVERY =====",
      `ACCOUNT_ID: ${accountId}`,
      "积压已清空，未 ack 批次为 0。",
      "===== END ALERT =====",
    ].join("\n");
  }
  return [
    "===== MUSE TG WAKE ALERT =====",
    `ACCOUNT_ID: ${accountId}`,
    `LEVEL: ${payload.level}`,
    `UNACKED_COUNT: ${payload.unacked_count}`,
    `PENDING_COUNT: ${payload.pending_count}`,
    `OLDEST_AGE_SEC: ${payload.oldest_age_sec}`,
    `BATCH_IDS: ${payload.batch_ids.join(",") || "-"}`,
    "（报警只含批次/时长/积压数）",
    "===== END ALERT =====",
  ].join("\n");
}

/** 下一次需要 alarm 检查报警的时间（未 ack 批次到达下一等级阈值时）。 */
export function nextAlertCheckAt(batches = [], now = Date.now(), opts = {}) {
  const levels = opts.levels || ALERT_DEFAULTS.levels;
  let next = null;
  for (const batch of Array.isArray(batches) ? batches : []) {
    if (!batch || batch.acked || typeof batch.created_ts !== "number") continue;
    for (const rule of levels) {
      const at = batch.created_ts + rule.minAgeSec * 1000;
      if (at > now && (next === null || at < next)) next = at;
    }
  }
  return next;
}
