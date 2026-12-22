// muse-tg-wake 保留期清理（独立可集成实现，基于 v3.9.0 架构描述 + 本地 v3.4 状态形状假设）
//
// 设计约束：
// - 只做保留期清理这一项，不改鉴权/发送/广播逻辑。
// - 死信只存元数据，永不存消息正文、subject、token、密钥。
// - 租约内（lease_until/claimed_until/processing_until > now）的记录绝不清理。
// - 幂等：同一记录重复 sweep 不重复转死信、不重复计数。
//
// 假设的 state 形状（与本地 v3.4 durable-object.js 对齐，v3.9 集成时按实际字段核对）：
//   state = {
//     account_id, pending: [], outbox: [], recent_batches: [], dead_letters: [],
//     retention: { last_cleanup_at, last_result }  // 本模块新增，可选
//   }
// 记录字段假设：id|batch_id、account_id、enqueued_at|created_ts|created_at|queued_at、
//   attempts|attempt、acked、lease_until|claimed_until|processing_until。
// 入队时间缺失/不可解析的记录一律保留（不误删），计入 protected。

export const RETENTION_DEFAULTS = Object.freeze({
  // 队列记录保留 7 天：唤醒中继的批次超过一周未 ack/未发出，时效已过；
  // 与本地 v3.4 seen 去重 TTL 48h 相比留了排查余量，又不让正文长期躺在 DO 里。
  queueRetentionMs: 7 * 24 * 60 * 60 * 1000,
  // 死信只存元数据，保留 30 天够排查，又不无限堆积。
  deadLetterRetentionMs: 30 * 24 * 60 * 60 * 1000,
  // 死信条数上限（只存元数据，100 条约几 KB；本地 v3.4 现 cap 为 20，可按拍板调）。
  deadLetterMax: 100,
  // 重试上限，与本地 v3.4 maxSendAttempts=5 对齐；达到即转死信（租约内除外）。
  maxAttempts: 5,
  // alarm 周期上限：即使下一次到期更远，也至少每小时醒一次做清理+计数刷新。
  alarmIntervalMs: 60 * 60 * 1000,
  // 参与清理的集合。acked 的 recent_batches 到期直接删；未 ack/pending/outbox 转死信。
  collections: Object.freeze(["pending", "outbox", "recent_batches"]),
});

function resolveOpts(opts = {}) {
  return { ...RETENTION_DEFAULTS, ...opts };
}

function recordId(record) {
  const id = record?.id ?? record?.batch_id ?? record?.update_id;
  return id === undefined || id === null ? null : String(id);
}

function enqueuedAt(record) {
  const raw =
    record?.enqueued_at ?? record?.created_ts ?? record?.received_at ?? record?.created_at ?? record?.queued_at;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

function leaseUntil(record) {
  const raw = record?.lease_until ?? record?.claimed_until ?? record?.processing_until;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  // v3.9 integration: outbox send lease is encoded in next_attempt_at
  // (set to now+sendLeaseMs while a send is in flight, attempts already bumped).
  if ((record?.attempts ?? 0) > 0 && typeof record?.next_attempt_at === "number" && Number.isFinite(record.next_attempt_at)) return record.next_attempt_at;
  return null;
}

function attemptsOf(record) {
  const raw = record?.attempts ?? record?.attempt ?? 0;
  return Number.isFinite(raw) ? raw : 0;
}

// 返回 null（保留）| "protected"（租约内/年龄未知）| "retention_expired" | "max_attempts"
function classify(record, now, opts) {
  // v3.9 integration: stop batches/events are never retention-cleaned;
  // the existing stop retry/dead-letter-replay path owns them.
  if (record?.stop || record?.is_stop) return "protected";
  const lease = leaseUntil(record);
  if (lease !== null && lease > now) return "protected";
  if (attemptsOf(record) >= opts.maxAttempts) return "max_attempts";
  const born = enqueuedAt(record);
  if (born === null) return "protected";
  // 边界：刚好到期（age === retention）视为过期。
  if (now - born >= opts.queueRetentionMs) return "retention_expired";
  return null;
}

function deadLetterMeta(record, kind, reason, now, fallbackAccountId) {
  // 只留元数据：账号、入队/转入时间、原因、尝试次数。无正文、无 subject、无密钥。
  return {
    id: recordId(record),
    account_id: record?.account_id ?? fallbackAccountId ?? null,
    kind,
    enqueued_at: enqueuedAt(record),
    dead_at: now,
    reason,
    attempts: attemptsOf(record),
  };
}

function normalizeDeadLetter(entry) {
  // 兼容旧形状 { batch_id, subject, error, failed_at, message_ids }：剥掉敏感字段。
  if (!entry || typeof entry !== "object") return null;
  return {
    id: recordId(entry),
    account_id: entry.account_id ?? null,
    kind: entry.kind ?? "outbox",
    enqueued_at: entry.enqueued_at ?? null,
    dead_at: entry.dead_at ?? entry.failed_at ?? null,
    reason: entry.reason ?? "max_attempts",
    attempts: attemptsOf(entry),
  };
}

/**
 * 执行一轮清理。就地修改 state 并返回结果计数。
 * result = { at, cleaned, dead_lettered, purged_dead_letters, protected }
 * cleaned = 到期直接删除数（acked 记录）；dead_lettered = 本轮新转死信数（幂等去重后）。
 */
export function sweepRetention(state, now, opts = {}) {
  const o = resolveOpts(opts);
  const result = { at: now, cleaned: 0, dead_lettered: 0, purged_dead_letters: 0, protected: 0 };

  // v3.9 integration: existing dead letters are preserved verbatim -- stop
  // dead letters carry text/subject/next_replay_at for the 10-min replay and
  // must not be stripped to metadata. Only newly dead-lettered queue records
  // are stored as metadata-only entries.
  const existingDead = (Array.isArray(state.dead_letters) ? state.dead_letters : [])
    .filter((d) => d && typeof d === "object");
  const deadKeys = new Set(existingDead.map((d) => `${d.kind ?? "outbox"}:${recordId(d)}`));
  const newDead = [];

  for (const kind of o.collections) {
    const list = Array.isArray(state[kind]) ? state[kind] : [];
    const kept = [];
    for (const record of list) {
      const verdict = classify(record, now, o);
      if (verdict === null) {
        kept.push(record);
      } else if (verdict === "protected") {
        result.protected += 1;
        kept.push(record);
      } else if (kind === "recent_batches" && record?.acked) {
        result.cleaned += 1;
      } else {
        const meta = deadLetterMeta(record, kind, verdict, now, state.account_id);
        const key = `${meta.kind}:${meta.id}`;
        if (meta.id !== null && deadKeys.has(key)) {
          // 幂等：已在死信里，不重复添加/计数，只从队列移除。
        } else {
          deadKeys.add(key);
          newDead.push(meta);
          result.dead_lettered += 1;
        }
      }
    }
    state[kind] = kept;
  }

  // 死信自身保留上限：先按时间过期，再按条数截断（保留最新）。
  let dead = [...existingDead, ...newDead];
  const beforePurge = dead.length;
  dead = dead.filter((d) => {
    if (d.stop && d.text && typeof d.next_replay_at === "number") return true;
    const at = d.dead_at ?? d.failed_at ?? null;
    return at === null || now - at < o.deadLetterRetentionMs;
  });
  if (dead.length > o.deadLetterMax) {
    const protectedDead = dead.filter((d) => d.stop && d.text && typeof d.next_replay_at === "number");
    const rest = dead.filter((d) => !protectedDead.includes(d))
      .sort((a, b) => ((a.dead_at ?? a.failed_at) ?? 0) - ((b.dead_at ?? b.failed_at) ?? 0));
    dead = [...protectedDead, ...rest.slice(-Math.max(0, o.deadLetterMax - protectedDead.length))];
  }
  result.purged_dead_letters = beforePurge - dead.length;
  state.dead_letters = dead;

  state.retention = { last_cleanup_at: now, last_result: { ...result } };
  return result;
}

/** 只计数不修改：当前有多少条到期/超重试待清理（租约内不算）。 */
export function countRetentionCandidates(state, now, opts = {}) {
  const o = resolveOpts(opts);
  let count = 0;
  for (const kind of o.collections) {
    const list = Array.isArray(state[kind]) ? state[kind] : [];
    for (const record of list) {
      const verdict = classify(record, now, o);
      if (verdict === "retention_expired" || verdict === "max_attempts") count += 1;
    }
  }
  return count;
}

/** 暴露到健康/管理面的计数：只有计数和时间，无正文/token/密钥。 */
export function retentionStats(state, now, opts = {}) {
  const last = state.retention?.last_result ?? null;
  return {
    pending_cleanup: countRetentionCandidates(state, now, opts),
    dead_letters: Array.isArray(state.dead_letters) ? state.dead_letters.length : 0,
    last_cleanup: last
      ? {
          at: last.at,
          cleaned: last.cleaned,
          dead_lettered: last.dead_lettered,
          purged_dead_letters: last.purged_dead_letters,
        }
      : null,
  };
}

/**
 * 下一次保留期 alarm 时间戳；null 表示无数据、无需 alarm。
 * 取「最近一条记录到期时刻」与「now + alarmIntervalMs」的较小者；
 * 已有到期未清的记录则返回 now（尽快清理）。
 */
export function nextRetentionAlarmAt(state, now, opts = {}) {
  const o = resolveOpts(opts);
  let earliest = null;
  let hasData = Array.isArray(state.dead_letters) && state.dead_letters.length > 0;
  for (const kind of o.collections) {
    const list = Array.isArray(state[kind]) ? state[kind] : [];
    for (const record of list) {
      hasData = true;
      const verdict = classify(record, now, o);
      if (verdict === "retention_expired" || verdict === "max_attempts") return now;
      const born = enqueuedAt(record);
      if (born !== null) {
        const expiry = born + o.queueRetentionMs;
        if (earliest === null || expiry < earliest) earliest = expiry;
      }
      const lease = leaseUntil(record);
      if (lease !== null && lease > now && (earliest === null || lease < earliest)) {
        earliest = lease;
      }
    }
  }
  if (!hasData) return null;
  const periodic = now + o.alarmIntervalMs;
  return earliest === null ? periodic : Math.min(earliest, periodic);
}

/**
 * DO alarm 入口（保留期部分）。集成方式：
 * - WakeCoordinator.alarm() 里除现有冲刷逻辑外调用本函数；
 * - _schedule()/computeNextAlarm 必须把 nextRetentionAlarmAt(state, now) 与
 *   现有工作 alarm 取较小者，否则保留期 alarm 会被覆盖/删除；
 * - 入队时同样走 _schedule，确保有数据时 alarm 已排上。
 * nextWorkAlarmAt 传入现有逻辑算出的下一次工作 alarm（可为 null），本函数负责合并重排。
 */
export async function handleRetentionAlarm({
  storage,
  loadState,
  saveState,
  now = Date.now(),
  nextWorkAlarmAt = null,
  ...opts
}) {
  const state = await loadState();
  const result = sweepRetention(state, now, opts);
  await saveState(state);
  const retentionNext = nextRetentionAlarmAt(state, now, opts);
  const candidates = [retentionNext, nextWorkAlarmAt].filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  let alarmAt = null;
  if (candidates.length > 0) {
    alarmAt = Math.max(Math.min(...candidates), now + 1);
    await storage.setAlarm(alarmAt);
  } else if (typeof storage.deleteAlarm === "function") {
    await storage.deleteAlarm();
  }
  return { result, stats: retentionStats(state, now, opts), alarmAt };
}
