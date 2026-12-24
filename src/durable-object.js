import {
  DO_STATE_KEY,
  IDENTIFY_TTL_MS,
  RECENT_BATCH_MAX,
  SEEN_MAX,
  SEEN_TTL_MS,
  loadConfig,
  parseAccountIdFromDoName,
  resolveAccount,
} from "./config.js";
import { buildBatches, sanitizeMailError, sendWakeMail } from "./mail.js";
import { nextRetentionAlarmAt, retentionStats, sweepRetention } from "./retention.js";
import { alertDecision, evaluateBacklog, nextAlertCheckAt, renderAlertText } from "./ops-alerts.js";
import {
  answerCallbackQuery,
  parseUpdate,
  sendChatAction,
  sendTextMessage,
} from "./telegram.js";

export const ACCOUNT_HEADER = "x-muse-account-id";

export function isGroupChatType(chatType) {
  return chatType === "group" || chatType === "supergroup";
}
/** 旧队列批次是否纯群聊（新批次看 chat_types，旧批次扫正文 chat_type 行）。 */
export function isGroupOnlyBatch(batch) {
  if (Array.isArray(batch?.chat_types) && batch.chat_types.length > 0) {
    return batch.chat_types.every(isGroupChatType);
  }
  const text = typeof batch?.text === "string" ? batch.text : "";
  const types = [...text.matchAll(/chat_type: [^\n]*\((\w+)\)/g)].map((m) => m[1]);
  return types.length > 0 && types.every(isGroupChatType);
}
export const RELAY_HEADER = "x-muse-relay-source";

export function createInitialState() {
  return {
    schema: 2,
    account_id: null,
    seen: [],
    pending: [],
    window_started_at: null,
    debounce_deadline: null,
    outbox: [],
    cooldown_until: 0,
    force_flush: false,
    stop_seq: 0,
    stop_acked_seq: 0,
    stop_formed_seq: 0,
    relay_timestamps: [],
    relay_dedup: [],
    sent_batches: [],
    dead_letters: [],
    recent_batches: [],
    last_ingest_at: null,
    last_send_at: null,
    last_presence_at: null,
    // v2.7 识别码临时区：每条 { code, account_id, bot, created_at, expires_at, claimed }。
    identify_codes: [],
  };
}

function hydrateState(raw) {
  const base = createInitialState();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    seen: Array.isArray(raw.seen) ? raw.seen : [],
    pending: Array.isArray(raw.pending) ? raw.pending : [],
    outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
    sent_batches: Array.isArray(raw.sent_batches) ? raw.sent_batches : [],
    dead_letters: Array.isArray(raw.dead_letters) ? raw.dead_letters : [],
    recent_batches: Array.isArray(raw.recent_batches) ? raw.recent_batches : [],
    identify_codes: Array.isArray(raw.identify_codes) ? raw.identify_codes : [],
    relay_timestamps: Array.isArray(raw.relay_timestamps) ? raw.relay_timestamps : [],
    relay_dedup: Array.isArray(raw.relay_dedup) ? raw.relay_dedup : [],
  };
}

function toQueueItem(batch) {
  return {
    batch_id: batch.batch_id,
    account_id: batch.account_id,
    subject: batch.subject,
    text: batch.text,
    created_at: batch.created_at,
    created_ts: batch.created_ts,
    email_sent: Boolean(batch.email_sent),
    email_sent_at: batch.email_sent_at ?? null,
    acked: Boolean(batch.acked),
    acked_at: batch.acked_at ?? null,
    mail_skipped_presence: Boolean(batch.mail_skipped_presence),
    fallback_email_sent: Boolean(batch.fallback_email_sent),
    part: batch.part ?? 1,
    total: batch.total ?? 1,
    stop: Boolean(batch.stop),
    message_ids: batch.message_ids ?? [],
    thread_ids: batch.thread_ids ?? [],
  };
}

/**
 * 计算下一次需要唤醒 alarm 的时间戳；null 表示当前无待处理工作。
 * 优先级：outbox（正在发/待重试） > /wake 或 /stop 强制冲刷 > 冷却结束 > 去抖截止。
 */
/**
 * v3.8.1: trim acked batches first; unacked batches are never evicted,
 * even when they alone exceed 200 (the 90s fallback mail depends on them).
 * Excess unacked batches are retained and warned about, never silently dropped.
 */
export function trimRecentBatches(state, warn = console.warn) {
  if (!Array.isArray(state.recent_batches)) state.recent_batches = [];
  while (state.recent_batches.length > RECENT_BATCH_MAX) {
    const idx = state.recent_batches.findIndex((b) => b.acked);
    if (idx === -1) break;
    state.recent_batches.splice(idx, 1);
  }
  const unacked = state.recent_batches.filter((b) => !b.acked).length;
  if (unacked > 200) {
    warn(`muse-tg-wake: retaining ${unacked} unacked recent_batches (>200); acked batches trimmed first, unacked never evicted`);
  }
  return unacked;
}

export function computeNextAlarm(state, now, fallbackMailMs = 90000, alertsEnabled = false, alertLevels = undefined) {
  const candidates = [];
  if (state.outbox.length > 0) {
    const head = state.outbox[0];
    candidates.push(Math.max(head.next_attempt_at ?? now, now));
  }
  if (state.pending.length > 0) {
    if (state.force_flush) candidates.push(now);
    else if (state.cooldown_until > now) candidates.push(state.cooldown_until);
    else candidates.push(Math.max(state.debounce_deadline ?? now, now));
  }
  // v3.7：在线跳过邮件且未 ack 的批次，到期补发唤醒邮件。
  for (const batch of state.recent_batches || []) {
    if (
      batch.mail_skipped_presence &&
      !batch.acked &&
      !batch.email_sent &&
      !batch.fallback_queued_at &&
      typeof batch.created_ts === "number"
    ) {
      candidates.push(Math.max(batch.created_ts + (batch.stop ? Math.min(fallbackMailMs, 30000) : fallbackMailMs), batch.fallback_retry_at || 0, now));
    }
  }
  for (const dead of state.dead_letters || []) {
    if (dead.stop && dead.text && typeof dead.next_replay_at === "number") candidates.push(Math.max(dead.next_replay_at, now));
  }
  // v3.10 retention: hourly/expiry cleanup alarm merged with work alarm.
  const retentionNext = nextRetentionAlarmAt(
    { pending: state.pending || [], outbox: state.outbox || [], recent_batches: state.recent_batches || [], dead_letters: state.dead_letters || [] },
    now,
  );
  if (typeof retentionNext === "number") candidates.push(Math.max(retentionNext, now));
  // 防漏回报警：未 ack 批次到达下一等级阈值时唤醒检查（去抖在 _processAlarm）。
  if (alertsEnabled) {
    const alertNext = nextAlertCheckAt(state.recent_batches || [], now, { levels: alertLevels });
    if (typeof alertNext === "number") candidates.push(Math.max(alertNext, now));
  }
  return candidates.length ? Math.min(...candidates) : null;
}

/**
 * 单账号独立 Durable Object（DO id 由 account_id 派生，一账号一实例）：
 * - update_id 幂等去重
 * - 去抖窗口（默认 9s，可重置，30s 封顶）
 * - 冷却窗口（默认 75s，冷却内消息攒到冷却结束合并）
 * - outbox 持久化 + 指数退避重试 + 上限死信
 * - alarm 驱动，所有读-改-写都在 storage 中串行完成
 * 账号配置与 Secrets 均按本实例的 account_id 动态解析，不读取其他账号配置。
 */
export class WakeCoordinator {
  constructor(state, env, deps = {}) {
    this.state = state;
    this.storage = state.storage;
    this.env = env || {};
    this.config = loadConfig(this.env);
    this.accountId =
      deps.accountId ??
      parseAccountIdFromDoName(state?.id?.name) ??
      null;

    const fetchImpl =
      typeof deps.fetch === "function"
        ? deps.fetch
        : (...args) => globalThis.fetch(...args);

    this.deps = {
      now: typeof deps.now === "function" ? deps.now : () => Date.now(),
      fetch: fetchImpl,
      batchIdFactory: deps.batchIdFactory,
    };

    this._queue = Promise.resolve();
  }

  _resolveAccount() {
    if (!this.accountId) return null;
    return resolveAccount(this.env, this.accountId);
  }

  _exclusive(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _load() {
    const raw = await this.storage.get(DO_STATE_KEY);
    return hydrateState(raw);
  }

  async _save(state) {
    await this.storage.put(DO_STATE_KEY, state);
  }

  async _schedule(state, now) {
    const next = computeNextAlarm(state, now, this.config.fallbackMailMs, this.config.alertsEnabled, this.config.alertLevels);
    if (next === null) {
      await this.storage.deleteAlarm();
      return;
    }
    // Cloudflare 要求 alarm 时间在将来；立即冲刷用 now + 1ms。
    await this.storage.setAlarm(Math.max(next, now + 1));
  }

  _enqueue(state, event, now, force = false) {
    if (state.pending.length === 0) {
      state.window_started_at = now;
      state.debounce_deadline = now + this.config.debounceMs;
    } else {
      const windowStart = state.window_started_at ?? now;
      state.debounce_deadline = Math.min(
        now + this.config.debounceMs,
        windowStart + this.config.maxDebounceMs,
      );
    }
    state.pending.push(event);
    if (force) {
      state.force_flush = true;
    }
  }

  _canFlushPending(state, now) {
    if (state.pending.length === 0) return false;
    if (state.force_flush) return true;
    if (now < state.cooldown_until) return false;

    // 冷却期间到达的消息：冷却一结束就合并发出，不再等剩余去抖时间。
    const startedDuringCooldown =
      state.window_started_at !== null &&
      state.window_started_at < state.cooldown_until;
    if (startedDuringCooldown) return true;

    return now >= (state.debounce_deadline ?? 0);
  }

  /**
   * 在线判定：最近一次 presence 在 PRESENCE_TTL_MS 内（含边界）视为在线。
   * 未收到过 presence（null）或已超过 TTL 视为离线。
   */
  _isOnline(state, now) {
    const last = state.last_presence_at;
    if (typeof last !== "number" || !Number.isFinite(last)) return false;
    return now - last <= this.config.presenceTtlMs;
  }

  _formOutbox(state, now) {
    if (state.pending.length === 0) return false;
    const accountId = state.account_id || this.accountId;
    if (!accountId) return false;
    const stopPending = state.stop_seq > Math.max(state.stop_acked_seq, state.stop_formed_seq || 0);
    const stopSeq = state.stop_seq;
    const batches = buildBatches(state.pending, {
      accountId,
      now,
      stop: stopPending,
      stopSeq,
      maxChars: this.config.bodyCharLimit,
      batchIdFactory: this.deps.batchIdFactory,
    });

    // 批次聚合完成、准备发唤醒邮件前判定在线状态：
    // 在线（now - last_presence_at <= PRESENCE_TTL_MS）则跳过发邮件，批次只进队列，
    // 标记 mail_skipped_presence=true；跳过不算发送失败，不重试、不占冷却。
    const skipMail = this._isOnline(state, now);
    if (stopPending) state.stop_formed_seq = Math.max(state.stop_formed_seq || 0, stopSeq);
    if (!skipMail) {
      if (stopPending && state.outbox.length > 0) {
        // /stop 插队：不打断已租约发送的队首，其余排在最前。
        const headInFlight = (state.outbox[0].attempts ?? 0) > 0 && (state.outbox[0].next_attempt_at ?? 0) > now;
        state.outbox.splice(headInFlight ? 1 : 0, 0, ...batches);
      } else state.outbox.push(...batches);
    }

    // 保留最近 20 个已聚合批次供队列拉取接口读取；邮件发送路径不依赖该记录。
    for (const batch of batches) {
      state.recent_batches.push({
        batch_id: batch.batch_id,
        account_id: accountId,
        subject: batch.subject,
        text: batch.text,
        created_at: batch.created_at,
        created_ts: batch.created_ts,
        part: batch.part,
        total: batch.total,
        stop: Boolean(batch.stop),
        stop_seq: batch.stop_seq ?? 0,
        message_ids: batch.message_ids ?? [],
        thread_ids: batch.thread_ids ?? [],
        chat_types: batch.chat_types ?? [],
        email_sent: false,
        email_sent_at: null,
        mail_skipped_presence: skipMail,
        acked: false,
        acked_at: null,
      });
    }
    // v3.8.1: acked-first trim only; no hard slice that could drop unacked.
    trimRecentBatches(state);
    state.pending = [];
    state.window_started_at = null;
    state.debounce_deadline = null;
    state.force_flush = false;
    return true;
  }

  async _ingest(update, now, relaySource = null, ctx = null) {
    const outcome = await this._exclusive(async () => {
      const account = this._resolveAccount();
      if (!account) return { result: "unknown_account" };
      if (!account.enabled) return { result: "account_disabled" };

      const parsed = parseUpdate(update, {
        allowedUserId: account.allowed_user_id,
        allowedChatIds: account.allowed_chat_ids,
        receivedAt: now,
        relaySource,
        botUsername: account.bot_username || "",
      });
      if (parsed.status !== "ok") {
        // 非白名单 / 非允许类型：不读写存储、不发邮件、不调度 alarm。
        return { result: parsed.status };
      }
      if (!this.config.groupChatEnabled && isGroupChatType(parsed.event.chat_type)) {
        // 群聊已停（GROUP_CHAT_ENABLED 未开）：群消息不入队、不唤醒、不广播，
        // 不读写存储；私聊完全不变。relay 广播同走此门。
        return { result: "group_disabled" };
      }

      const state = await this._load();

      const updateId = String(update.update_id);
      state.seen = state.seen.filter(
        (entry) => entry && typeof entry.at === "number" && now - entry.at <= SEEN_TTL_MS,
      );
      if (state.seen.some((entry) => entry.id === updateId)) {
        return { result: "duplicate" };
      }

      const event = parsed.event;
      if (relaySource) {
        state.relay_timestamps = (state.relay_timestamps || []).filter((t) => now - t < 60000);
        state.relay_dedup = (state.relay_dedup || []).filter((d) => d && now - d.at < 60000);
        const dedupKey = `${relaySource}:${event.chat_id}:${event.content}`;
        if (state.relay_dedup.some((d) => d.key === dedupKey)) return { result: "relay_duplicate" };
        if (state.relay_timestamps.length >= 10) return { result: "relay_rate_limited" };
        state.relay_timestamps.push(now);
        state.relay_dedup.push({ key: dedupKey, at: now });
      }

      state.account_id = account.account_id;
      state.seen.push({ id: updateId, at: now });
      if (state.seen.length > SEEN_MAX) {
        state.seen = state.seen.slice(-SEEN_MAX);
      }
      state.last_ingest_at = now;

      if (event.is_stop) {
        state.stop_seq += 1;
        this._enqueue(state, event, now, true);
      } else if (event.is_wake) {
        this._enqueue(state, event, now, true);
      } else if (
        this.config.privateFastLane &&
        event.chat_type === "private" &&
        !relaySource
      ) {
        // 私聊快速通道：立即成批（force_flush 绕过去抖与冷却，alarm 立即触发），
        // 连发后一条不被前一条冷却挡住。防滥用：超每分钟上限回落旧攒批。
        state.fast_lane_timestamps = (state.fast_lane_timestamps || []).filter(
          (t) => now - t < 60000,
        );
        if (state.fast_lane_timestamps.length < this.config.privateFastLaneMaxPerMin) {
          state.fast_lane_timestamps.push(now);
          this._enqueue(state, event, now, true);
        } else {
          this._enqueue(state, event, now, false);
        }
      } else {
        this._enqueue(state, event, now, false);
      }

      await this._save(state);
      await this._schedule(state, now);
      return { result: "accepted", account, event };
    });
    // v3.9 M10: typing/callback 外部请求移出 _exclusive 锁，持久化后执行。
    if (outcome.result === "accepted" && outcome.account?.bot_token && !relaySource) {
      const { account, event } = outcome;
      const sideEffects = (async () => {
        if (event.chat_id !== undefined && event.chat_id !== null) {
          try { await sendChatAction(account.bot_token, event.chat_id, { fetchImpl: this.deps.fetch, timeoutMs: this.config.typingTimeoutMs, action: "typing" }); } catch {}
        }
        if (event.kind === "callback" && event.callback?.id) {
          try { await answerCallbackQuery(account.bot_token, event.callback.id, { fetchImpl: this.deps.fetch, timeoutMs: this.config.callbackAnswerTimeoutMs }); } catch {}
        }
      })();
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sideEffects);
      else await sideEffects;
    }
    return outcome.result;
  }

  async _processAlarm(now) {
    let toSend = null;
    let account = null;
    let alertToSend = null;

    await this._exclusive(async () => {
      const state = await this._load();
      if (!this.accountId && state.account_id) {
        this.accountId = state.account_id;
      }
      account = this._resolveAccount();

      if (!account || !account.enabled) {
        // 账号已删除或被禁用：不再发送任何旧队列，清空并停掉 alarm（fail closed）。
        const hadWork = state.pending.length > 0 || state.outbox.length > 0;
        if (hadWork) {
          state.pending = [];
          state.outbox = [];
          state.window_started_at = null;
          state.debounce_deadline = null;
          state.force_flush = false;
          state.cooldown_until = 0;
          await this._save(state);
        }
        await this.storage.deleteAlarm();
        return;
      }

      // v3.10 retention sweep (7d queue / 30d dead-letter metadata cap).
      sweepRetention(state, now, { maxAttempts: this.config.maxSendAttempts });
      // 防漏回/慢回报警：只评估批次元数据，去抖状态持久化在 state.alert_state。
      if (this.config.alertsEnabled) {
        const decision = alertDecision(
          { batches: state.recent_batches || [], pendingCount: state.pending.length, now },
          state.alert_state || null,
          { levels: this.config.alertLevels, cooldownMs: this.config.alertCooldownMs },
        );
        state.alert_state = decision.next_state;
        if (decision.notify) {
          alertToSend = {
            batch_id: `alert-${account.account_id}-${now}-${decision.notify}`,
            subject: decision.notify === "recovery"
              ? `[TG报警恢复][${account.account_id}] 积压已清空`
              : `[TG报警][${account.account_id}] L${decision.payload.level} 未ack ${decision.payload.unacked_count} 最久 ${decision.payload.oldest_age_sec}s`,
            text: renderAlertText(account.account_id, decision.payload),
          };
        }
        await this._save(state);
      }
      if (
        state.pending.length > 0 &&
        this._canFlushPending(state, now)
      ) {
        this._formOutbox(state, now);
        await this._save(state);
      }

      // v3.9 M3: /stop 死信保留 text，10 分钟后重放（同 batch_id 去重）。
      let deadReplayed = false;
      state.dead_letters = state.dead_letters.filter((dead) => {
        if (dead.stop && dead.text && typeof dead.next_replay_at === "number" && now >= dead.next_replay_at && !state.outbox.some((i) => i.batch_id === dead.batch_id)) {
          const recent = state.recent_batches.find((b) => b.batch_id === dead.batch_id);
          if (recent?.acked) { state.stop_acked_seq = Math.max(state.stop_acked_seq, dead.stop_seq ?? 0); return false; }
          state.outbox.unshift({ batch_id: dead.batch_id, account_id: dead.account_id, subject: dead.subject, text: dead.text, created_at: dead.created_at, created_ts: dead.created_ts, part: dead.part ?? 1, total: dead.total ?? 1, stop: true, stop_seq: dead.stop_seq ?? 0, message_ids: dead.message_ids ?? [], thread_ids: dead.thread_ids ?? [], attempts: 0, next_attempt_at: now, fallback: true });
          deadReplayed = true;
          return false;
        }
        return true;
      });
      if (deadReplayed) await this._save(state);
      // v3.7：跳过邮件的批次超时未 ack -> 入 outbox 补发（同 batch_id，拉取端去重）。
      let fallbackQueued = false;
      for (const batch of state.recent_batches) {
        if (
          batch.mail_skipped_presence &&
          !batch.acked &&
          !batch.email_sent &&
          !batch.fallback_queued_at &&
          typeof batch.created_ts === "number" &&
          now - batch.created_ts >= (batch.stop ? Math.min(this.config.fallbackMailMs, 30000) : this.config.fallbackMailMs) &&
          now >= (batch.fallback_retry_at || 0) &&
          !state.outbox.some((item) => item.batch_id === batch.batch_id)
        ) {
          batch.fallback_queued_at = now;
          fallbackQueued = true;
          state.outbox.push({
            batch_id: batch.batch_id,
            account_id: batch.account_id,
            subject: batch.subject,
            text: batch.text,
            created_at: batch.created_at,
            created_ts: batch.created_ts,
            part: batch.part ?? 1,
            total: batch.total ?? 1,
            stop: Boolean(batch.stop),
            stop_seq: batch.stop_seq ?? 0,
            message_ids: batch.message_ids ?? [],
            thread_ids: batch.thread_ids ?? [],
            attempts: 0,
            next_attempt_at: now,
            fallback: true,
          });
        }
      }

      if (fallbackQueued) await this._save(state);

      if (state.outbox.length > 0) {
        const head = state.outbox[0];
        const due = head.next_attempt_at ?? 0;
        if (now >= due) {
          head.attempts = (head.attempts ?? 0) + 1;
          head.last_attempt_at = now;
          // 发送租约：防止网络调用期间重复触发 alarm 导致并发重发。
          head.next_attempt_at = now + this.config.sendLeaseMs;
          await this._save(state);
          // 先落一个租约到期的安全 alarm；发送完成后会用真实的下一次时间覆盖。
          // 这样即使发送中 DO 被驱逐/崩溃，租约到期后也会重试同一 batch_id。
          await this._schedule(state, now);
          toSend = structuredClone(head);
        } else {
          await this._schedule(state, now);
        }
      } else {
        await this._schedule(state, now);
      }
    });

    if (alertToSend && account) {
      try {
        await sendWakeMail(this.env, alertToSend, account, {
          fetchImpl: this.deps.fetch,
          timeoutMs: this.config.sendTimeoutMs,
        });
      } catch {
        // 报警邮件失败不影响主链路；去抖状态已落盘，下一等级/冷却后重试。
      }
      // 第二通道（可选）：ALERT_TELEGRAM_CHAT_ID 配置后同步私聊报警。
      if (this.config.alertTelegramChatId && account.bot_token) {
        try {
          await sendTextMessage(account.bot_token, this.config.alertTelegramChatId, alertToSend.text, {
            fetchImpl: this.deps.fetch,
          });
        } catch {
          // 第二通道失败不影响主链路与邮件报警。
        }
      }
    }
    if (!toSend) return;

    let outcome;
    try {
      await sendWakeMail(this.env, toSend, account, {
        fetchImpl: this.deps.fetch,
        timeoutMs: this.config.sendTimeoutMs,
      });
      outcome = { ok: true };
    } catch (error) {
      outcome = { ok: false, error: sanitizeMailError(error) };
    }

    await this._exclusive(async () => {
      // 以发送完成时刻计算冷却/退避/批次时间，避免把网络耗时算进冷却。
      const finishedAt = this.deps.now();
      const state = await this._load();
      const head = state.outbox[0];
      if (!head || head.batch_id !== toSend.batch_id) {
        await this._schedule(state, finishedAt);
        return;
      }

      if (outcome.ok) {
        state.outbox.shift();
        state.sent_batches.push({
          batch_id: toSend.batch_id,
          at: finishedAt,
          message_ids: toSend.message_ids ?? [],
          thread_ids: toSend.thread_ids ?? [],
        });
        if (state.sent_batches.length > 300) {
          state.sent_batches = state.sent_batches.slice(-300);
        }
        state.last_send_at = finishedAt;
        state.stop_acked_seq = Math.max(
          state.stop_acked_seq,
          toSend.stop_seq ?? 0,
        );
        const recent = state.recent_batches.find(
          (item) => item.batch_id === toSend.batch_id,
        );
        if (recent) {
          recent.email_sent = true;
          recent.email_sent_at = finishedAt;
          if (toSend.fallback) recent.fallback_email_sent = true;
        }

        if (state.outbox.length === 0) {
          state.cooldown_until = finishedAt + this.config.cooldownMs;
          if (state.force_flush && state.pending.length > 0) {
            // 发送期间又有 /wake 或 /stop：跳过一次冷却，立刻冲刷新队列。
            this._formOutbox(state, finishedAt);
          } else {
            state.force_flush = false;
          }
        }
      } else {
        head.last_error = outcome.error;
        if ((head.attempts ?? 0) >= this.config.maxSendAttempts) {
          state.outbox.shift();
          state.dead_letters.push({
            batch_id: head.batch_id,
            subject: head.subject,
            text: head.text,
            account_id: head.account_id,
            created_at: head.created_at,
            created_ts: head.created_ts,
            part: head.part ?? 1,
            total: head.total ?? 1,
            stop: Boolean(head.stop),
            stop_seq: head.stop_seq ?? 0,
            next_replay_at: head.stop ? finishedAt + 10 * 60 * 1000 : null,
            attempts: head.attempts,
            error: head.last_error,
            failed_at: finishedAt,
            message_ids: head.message_ids ?? [],
            thread_ids: head.thread_ids ?? [],
          });
          if (state.dead_letters.length > 20) {
            state.dead_letters = state.dead_letters.slice(-20);
          }
          if (head.fallback) {
            const recent = state.recent_batches.find((b) => b.batch_id === head.batch_id);
            if (recent && !recent.acked) {
              recent.fallback_queued_at = null;
              recent.fallback_retry_at = finishedAt + 10 * 60 * 1000;
            }
          }

          if (state.outbox.length === 0) {
            state.cooldown_until = finishedAt + this.config.cooldownMs;
            if (state.force_flush && state.pending.length > 0) {
              this._formOutbox(state, finishedAt);
            } else {
              state.force_flush = false;
            }
          }
        } else {
          const exponent = Math.max(0, (head.attempts ?? 1) - 1);
          const delay = Math.min(
            this.config.retryBaseMs * 2 ** exponent,
            this.config.retryMaxMs,
          );
          head.next_attempt_at = finishedAt + delay;
        }
      }

      await this._save(state);
      await this._schedule(state, finishedAt);
    });
  }

  async _handleQueue(url) {
    const account = this._resolveAccount();
    if (!account || !account.enabled) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    const since = url.searchParams.get("since");
    const state = await this._exclusive(async () => this._load());
    const list = Array.isArray(state.recent_batches)
      ? state.recent_batches
      : [];
    // 群聊停用时旧队列纯群批次直接过滤，不堵私聊拉取/ack。
    let items = this.config.groupChatEnabled ? list : list.filter((b) => !isGroupOnlyBatch(b));
    if (since) {
      const index = items.findIndex((item) => item.batch_id === since);
      // since 已被淘汰或不存在时返回全部保留批次；调用端按 batch_id 去重。
      if (index >= 0) items = items.slice(index + 1);
    }
    return Response.json(items.map(toQueueItem), { status: 200 });
  }

  async _handleAck(request) {
    const account = this._resolveAccount();
    if (!account || !account.enabled) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const batchId =
      body && typeof body.batch_id === "string" ? body.batch_id.trim() : "";
    if (!batchId) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }

    const now = this.deps.now();
    return this._exclusive(async () => {
      const state = await this._load();
      const target = state.recent_batches.find(
        (item) => item.batch_id === batchId,
      );
      if (!target) {
        // 已从最近 20 个中淘汰或未知 batch_id：幂等 no-op，避免拉取端无限重试。
        return Response.json(
          { ok: true, batch_id: batchId, acked: false, found: false },
          { status: 200 },
        );
      }
      if (!target.acked) {
        target.acked = true;
        target.acked_at = now;
        if (target.stop && (target.stop_seq ?? 0) > 0) state.stop_acked_seq = Math.max(state.stop_acked_seq, target.stop_seq);
        await this._save(state);
        await this._schedule(state, now);
      }
      return Response.json(
        {
          ok: true,
          batch_id: batchId,
          acked: true,
          found: true,
          acked_at: target.acked_at ?? now,
        },
        { status: 200 },
      );
    });
  }

  async _handlePresence() {
    const account = this._resolveAccount();
    if (!account || !account.enabled) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    const now = this.deps.now();
    return this._exclusive(async () => {
      const state = await this._load();
      state.account_id = account.account_id;
      if (typeof state.last_presence_at === "number" && now - state.last_presence_at < 10000) {
        return Response.json({ ok: true, account_id: account.account_id, last_presence_at: state.last_presence_at, throttled: true }, { status: 200 });
      }
      state.last_presence_at = now;
      await this._save(state);
      return Response.json(
        {
          ok: true,
          account_id: account.account_id,
          last_presence_at: now,
        },
        { status: 200 },
      );
    });
  }

  /**
   * /setup 自检页用的只读状态端点：
   * 只返回 last_presence_at 与最近一个批次的「时间 + ack 状态」，
   * 绝不返回 text / subject / message_ids / batch_id / 任何 Secret、chat_id、user_id。
   */
  async _handleStatus() {
    const account = this._resolveAccount();
    if (!account || !account.enabled) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    const state = await this._exclusive(async () => this._load());
    const list = Array.isArray(state.recent_batches) ? state.recent_batches : [];
    const last = list.length > 0 ? list[list.length - 1] : null;
    return Response.json(
      {
        ok: true,
        account_id: account.account_id,
        last_presence_at:
          typeof state.last_presence_at === "number" &&
          Number.isFinite(state.last_presence_at)
            ? state.last_presence_at
            : null,
        last_batch: last
          ? {
              created_at: last.created_at ?? null,
              created_ts:
                typeof last.created_ts === "number" ? last.created_ts : null,
              acked: Boolean(last.acked),
              acked_at: last.acked_at ?? null,
            }
          : null,
        retention: retentionStats(state, this.deps.now(), { maxAttempts: this.config.maxSendAttempts }),
        // 一键自检用：未 ack 数/最久时长/积压/报警等级（只含计数，不含正文）。
        ...(() => {
          const evaluation = evaluateBacklog(
            { batches: list, pendingCount: Array.isArray(state.pending) ? state.pending.length : 0, now: this.deps.now() },
            { levels: this.config.alertLevels },
          );
          return {
            unacked_count: evaluation.unacked_count,
            pending_count: evaluation.pending_count,
            oldest_unacked_age_sec: evaluation.oldest_age_sec,
            alert_level: evaluation.level,
          };
        })(),
      },
      { status: 200 },
    );
  }

  /** v2.7：写入一次性识别码（10 分钟有效）。新账号尚未写入配置时也可创建。 */
  async _handleIdentifyCreate(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const accountId =
      typeof body?.account_id === "string" ? body.account_id : this.accountId;
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code) || !accountId) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const bot = body.bot && typeof body.bot === "object" ? body.bot : {};
    // v3.0：临时 Webhook 上下文只在 DO 内部保存，绝不通过公开接口返回。
    const webhookSecret =
      typeof body.webhook_secret === "string" && /^[A-Za-z0-9_-]{10,128}$/.test(body.webhook_secret)
        ? body.webhook_secret
        : null;
    const botToken =
      typeof body.bot_token === "string" && body.bot_token.length <= 1024
        ? body.bot_token
        : null;
    const originalWebhook =
      body.original_webhook && typeof body.original_webhook === "object"
        ? {
            url:
              typeof body.original_webhook.url === "string"
                ? body.original_webhook.url
                : "",
            allowed_updates: Array.isArray(body.original_webhook.allowed_updates)
              ? body.original_webhook.allowed_updates
              : null,
          }
        : null;
    const now = this.deps.now();
    const expiresAt = now + IDENTIFY_TTL_MS;
    return this._exclusive(async () => {
      const state = await this._load();
      state.identify_codes = (Array.isArray(state.identify_codes)
        ? state.identify_codes
        : []
      ).filter((item) => item && Number(item.expires_at) > now);
      state.identify_codes.push({
        code,
        account_id: accountId,
        bot: {
          id: bot.id ?? null,
          username: typeof bot.username === "string" ? bot.username : "",
        },
        created_at: now,
        expires_at: expiresAt,
        claimed: null,
        webhook_secret: webhookSecret,
        bot_token: botToken,
        original_webhook: originalWebhook,
        webhook_set: webhookSecret !== null,
        restored: false,
      });
      if (state.identify_codes.length > 20) {
        state.identify_codes = state.identify_codes.slice(-20);
      }
      await this._save(state);
      return Response.json({ ok: true, code, expires_at: expiresAt }, { status: 200 });
    });
  }

  /** v2.7：带码 /start 到达时，只记录第一个 user_id/chat_id，覆盖写无效。 */
  async _handleIdentifyClaim(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const userId = typeof body?.user_id === "string" ? body.user_id : "";
    const chatId = typeof body?.chat_id === "string" ? body.chat_id : "";
    if (
      !/^[A-Za-z0-9_-]{4,128}$/.test(code) ||
      !/^-?\d{1,20}$/.test(userId) ||
      !/^-?\d{1,20}$/.test(chatId)
    ) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const now = this.deps.now();
    return this._exclusive(async () => {
      const state = await this._load();
      const list = Array.isArray(state.identify_codes) ? state.identify_codes : [];
      const target = list.find((item) => item && item.code === code);
      if (!target) {
        return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      }
      if (Number(target.expires_at) <= now) {
        // v3.0：保留过期记录，供 Worker 恢复原 Webhook；创建时会自动清理过期项。
        return Response.json({ ok: false, error: "expired" }, { status: 410 });
      }
      if (target.claimed) {
        // 单次使用：第一个 /start 胜出，后续点击不覆盖。
        return Response.json(
          { ok: true, claimed: false, reason: "already_claimed" },
          { status: 200 },
        );
      }
      target.claimed = { user_id: userId, chat_id: chatId, at: now };
      await this._save(state);
      return Response.json({ ok: true, claimed: true }, { status: 200 });
    });
  }

  /** v2.7：管理页轮询读取；成功返回一次后即消费该码（不可重复回填）。 */
  async _handleIdentifyRead(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code)) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const now = this.deps.now();
    return this._exclusive(async () => {
      const state = await this._load();
      const list = Array.isArray(state.identify_codes) ? state.identify_codes : [];
      const index = list.findIndex((item) => item && item.code === code);
      if (index < 0) {
        return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      }
      const target = list[index];
      if (Number(target.expires_at) <= now) {
        // v3.0：不立即删除，先让调用方恢复原 Webhook；后续 identify/create 会清理过期项。
        return Response.json({ ok: false, error: "expired" }, { status: 410 });
      }
      if (!target.claimed) {
        return Response.json({ ok: false, error: "pending" }, { status: 202 });
      }
      const result = {
        ok: true,
        account_id: target.account_id,
        bot: {
          id: target.bot?.id ?? null,
          username: target.bot?.username ?? "",
        },
        user_id: target.claimed.user_id,
        chat_id: target.claimed.chat_id,
        claimed_at: target.claimed.at ?? null,
      };
      list.splice(index, 1);
      state.identify_codes = list;
      await this._save(state);
      return Response.json(result, { status: 200 });
    });
  }

  /** v3.0：供临时 Webhook 回调校验 secret_token 与有效期；仅 Worker 内部调用。 */
  async _handleIdentifyContext(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code)) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const target = ((await this._load()).identify_codes || []).find(
      (item) => item && item.code === code,
    );
    if (!target) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    const now = this.deps.now();
    return Response.json(
      {
        ok: true,
        account_id: target.account_id,
        webhook_secret: target.webhook_secret ?? null,
        expires_at: Number(target.expires_at),
        expired: Number(target.expires_at) <= now,
        claimed: Boolean(target.claimed),
        restored: Boolean(target.restored),
      },
      { status: 200 },
    );
  }

  /** v3.0：读取恢复原 Webhook 所需上下文；bot_token 只在 Worker 与 DO 之间传递。 */
  async _handleIdentifyRestoreInfo(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code)) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    return this._exclusive(async () => {
      const state = await this._load();
      const target = (Array.isArray(state.identify_codes) ? state.identify_codes : []).find(
        (item) => item && item.code === code,
      );
      if (!target) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      if (target.restored) {
        return Response.json({ ok: true, already_restored: true }, { status: 200 });
      }
      return Response.json(
        {
          ok: true,
          already_restored: false,
          bot_token: target.bot_token ?? null,
          original_webhook: target.original_webhook ?? null,
          webhook_set: Boolean(target.webhook_set),
          account_id: target.account_id,
        },
        { status: 200 },
      );
    });
  }

  /** v3.0：标记恢复已完成，避免重复调用 Telegram；成功后可从临时区移除。 */
  async _handleIdentifyRestoreDone(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(code)) {
      return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    return this._exclusive(async () => {
      const state = await this._load();
      const list = Array.isArray(state.identify_codes) ? state.identify_codes : [];
      const target = list.find((item) => item && item.code === code);
      if (!target) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      target.restored = true;
      // 保留记录：管理页仍需轮询回填，重复回调仍需返回 409/410；
      // 过期项由下一次 identify/create 统一清理。
      await this._save(state);
      return Response.json({ ok: true, code }, { status: 200 });
    });
  }

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isIngest = request.method === "POST" && url.pathname === "/ingest";
    const isIngestRelay = request.method === "POST" && url.pathname === "/ingest-relay";
    const isQueue = request.method === "GET" && url.pathname === "/queue";
    const isAck = request.method === "POST" && url.pathname === "/ack";
    const isPresence = request.method === "POST" && url.pathname === "/presence";
    const isStatus = request.method === "GET" && url.pathname === "/status";
    const isIdentifyCreate =
      request.method === "POST" && url.pathname === "/identify/create";
    const isIdentifyClaim =
      request.method === "POST" && url.pathname === "/identify/claim";
    const isIdentifyRead =
      request.method === "POST" && url.pathname === "/identify/read";
    const isIdentifyContext =
      request.method === "POST" && url.pathname === "/identify/context";
    const isIdentifyRestoreInfo =
      request.method === "POST" && url.pathname === "/identify/restore-info";
    const isIdentifyRestoreDone =
      request.method === "POST" && url.pathname === "/identify/restore-done";
    if (
      !isIngest &&
      !isIngestRelay &&
      !isQueue &&
      !isAck &&
      !isPresence &&
      !isStatus &&
      !isIdentifyCreate &&
      !isIdentifyClaim &&
      !isIdentifyRead &&
      !isIdentifyContext &&
      !isIdentifyRestoreInfo &&
      !isIdentifyRestoreDone
    ) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }

    const providedAccountId = request.headers.get(ACCOUNT_HEADER);
    if (!providedAccountId) {
      return Response.json({ ok: false, error: "missing_account" }, { status: 400 });
    }
    if (this.accountId && providedAccountId !== this.accountId) {
      // 一个 DO 实例只服务一个账号，拒绝跨账号访问。
      return Response.json({ ok: false, error: "account_mismatch" }, { status: 409 });
    }
    if (!this.accountId) {
      this.accountId = providedAccountId;
    }

    if (isQueue) return this._handleQueue(url);
    if (isAck) return this._handleAck(request);
    if (isPresence) return this._handlePresence();
    if (isStatus) return this._handleStatus();
    if (isIdentifyCreate) return this._handleIdentifyCreate(request);
    if (isIdentifyClaim) return this._handleIdentifyClaim(request);
    if (isIdentifyRead) return this._handleIdentifyRead(request);
    if (isIdentifyContext) return this._handleIdentifyContext(request);
    if (isIdentifyRestoreInfo) return this._handleIdentifyRestoreInfo(request);
    if (isIdentifyRestoreDone) return this._handleIdentifyRestoreDone(request);

    let update;
    try {
      update = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad_json" }, { status: 400 });
    }

    if (!update || typeof update !== "object" || Array.isArray(update)) {
      return Response.json({ ok: false, error: "bad_update" }, { status: 400 });
    }
    const updateId = update.update_id;
    if (
      (typeof updateId !== "number" && typeof updateId !== "string") ||
      String(updateId).trim() === ""
    ) {
      return Response.json({ ok: false, error: "bad_update" }, { status: 400 });
    }

    const relaySource = isIngestRelay ? request.headers.get(RELAY_HEADER) : null;
    if (isIngestRelay && !(relaySource && /^[a-z0-9][a-z0-9_-]{0,23}$/.test(relaySource))) {
      return Response.json({ ok: false, error: "bad_relay_source" }, { status: 400 });
    }
    const result = await this._ingest(update, this.deps.now(), relaySource, ctx || this.state?.ctx || null);
    return Response.json({ ok: true, result }, { status: 200 });
  }

  async alarm() {
    await this._processAlarm(this.deps.now());
  }
}
