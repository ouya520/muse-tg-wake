import {
  DO_STATE_KEY,
  RECENT_BATCH_MAX,
  SEEN_MAX,
  SEEN_TTL_MS,
  loadConfig,
  parseAccountIdFromDoName,
  resolveAccount,
} from "./config.js";
import { buildBatches, sanitizeMailError, sendWakeMail } from "./mail.js";
import {
  answerCallbackQuery,
  parseUpdate,
  sendChatAction,
} from "./telegram.js";

export const ACCOUNT_HEADER = "x-muse-account-id";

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
    sent_batches: [],
    dead_letters: [],
    recent_batches: [],
    last_ingest_at: null,
    last_send_at: null,
    last_presence_at: null,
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
    part: batch.part ?? 1,
    total: batch.total ?? 1,
    stop: Boolean(batch.stop),
    message_ids: batch.message_ids ?? [],
  };
}

/**
 * 计算下一次需要唤醒 alarm 的时间戳；null 表示当前无待处理工作。
 * 优先级：outbox（正在发/待重试） > /wake 或 /stop 强制冲刷 > 冷却结束 > 去抖截止。
 */
export function computeNextAlarm(state, now) {
  if (state.outbox.length > 0) {
    const head = state.outbox[0];
    return Math.max(head.next_attempt_at ?? now, now);
  }
  if (state.pending.length > 0) {
    if (state.force_flush) return now;
    if (state.cooldown_until > now) return state.cooldown_until;
    return Math.max(state.debounce_deadline ?? now, now);
  }
  return null;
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
    const next = computeNextAlarm(state, now);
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
    const stopPending = state.stop_seq > state.stop_acked_seq;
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
    if (skipMail) {
      if (stopPending) {
        state.stop_acked_seq = Math.max(state.stop_acked_seq, stopSeq);
      }
    } else {
      state.outbox.push(...batches);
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
        message_ids: batch.message_ids ?? [],
        email_sent: false,
        email_sent_at: null,
        mail_skipped_presence: skipMail,
        acked: false,
        acked_at: null,
      });
    }
    if (state.recent_batches.length > RECENT_BATCH_MAX) {
      state.recent_batches = state.recent_batches.slice(-RECENT_BATCH_MAX);
    }
    state.pending = [];
    state.window_started_at = null;
    state.debounce_deadline = null;
    state.force_flush = false;
    return true;
  }

  async _ingest(update, now) {
    return this._exclusive(async () => {
      const account = this._resolveAccount();
      if (!account) return "unknown_account";
      if (!account.enabled) return "account_disabled";

      const parsed = parseUpdate(update, {
        allowedUserId: account.allowed_user_id,
        allowedChatIds: account.allowed_chat_ids,
        receivedAt: now,
      });
      if (parsed.status !== "ok") {
        // 非白名单 / 非允许类型：不读写存储、不发邮件、不调度 alarm。
        return parsed.status;
      }

      const state = await this._load();

      const updateId = String(update.update_id);
      state.seen = state.seen.filter(
        (entry) => entry && typeof entry.at === "number" && now - entry.at <= SEEN_TTL_MS,
      );
      if (state.seen.some((entry) => entry.id === updateId)) {
        return "duplicate";
      }

      const event = parsed.event;

      // 秒回 typing：secret + 双白名单校验通过后立即触发；
      // 未配置本账号 Bot Token 时跳过；任何失败都不影响后续入队与发信。
      if (
        account.bot_token &&
        event.chat_id !== undefined &&
        event.chat_id !== null
      ) {
        try {
          await sendChatAction(account.bot_token, event.chat_id, {
            fetchImpl: this.deps.fetch,
            timeoutMs: this.config.typingTimeoutMs,
            action: "typing",
          });
        } catch {
          // typing 失败静默忽略，绝不阻塞入队。
        }
      }

      // 可选能力：本账号配置了 Bot Token 时立即应答 callback，避免客户端转圈。
      // 未配置 Token 时跳过，点击事件仍然正常合并进唤醒邮件。
      if (event.kind === "callback" && account.bot_token && event.callback?.id) {
        await answerCallbackQuery(account.bot_token, event.callback.id, {
          fetchImpl: this.deps.fetch,
          timeoutMs: this.config.callbackAnswerTimeoutMs,
        });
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
      } else {
        this._enqueue(state, event, now, false);
      }

      await this._save(state);
      await this._schedule(state, now);
      return "accepted";
    });
  }

  async _processAlarm(now) {
    let toSend = null;
    let account = null;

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

      if (
        state.outbox.length === 0 &&
        state.pending.length > 0 &&
        this._canFlushPending(state, now)
      ) {
        this._formOutbox(state, now);
        await this._save(state);
      }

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
            attempts: head.attempts,
            error: head.last_error,
            failed_at: finishedAt,
            message_ids: head.message_ids ?? [],
          });
          if (state.dead_letters.length > 20) {
            state.dead_letters = state.dead_letters.slice(-20);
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
    let items = list;
    if (since) {
      const index = list.findIndex((item) => item.batch_id === since);
      // since 已被淘汰或不存在时返回全部保留批次；调用端按 batch_id 去重。
      if (index >= 0) items = list.slice(index + 1);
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
        await this._save(state);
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
      },
      { status: 200 },
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    const isIngest = request.method === "POST" && url.pathname === "/ingest";
    const isQueue = request.method === "GET" && url.pathname === "/queue";
    const isAck = request.method === "POST" && url.pathname === "/ack";
    const isPresence = request.method === "POST" && url.pathname === "/presence";
    const isStatus = request.method === "GET" && url.pathname === "/status";
    if (!isIngest && !isQueue && !isAck && !isPresence && !isStatus) {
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

    const result = await this._ingest(update, this.deps.now());
    return Response.json({ ok: true, result }, { status: 200 });
  }

  async alarm() {
    await this._processAlarm(this.deps.now());
  }
}
