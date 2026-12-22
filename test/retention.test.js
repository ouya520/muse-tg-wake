import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RETENTION_DEFAULTS,
  sweepRetention,
  countRetentionCandidates,
  retentionStats,
  nextRetentionAlarmAt,
  handleRetentionAlarm,
} from "../src/retention.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const RET = RETENTION_DEFAULTS.queueRetentionMs;

function state(overrides = {}) {
  return {
    account_id: "acct1",
    pending: [],
    outbox: [],
    recent_batches: [],
    dead_letters: [],
    ...overrides,
  };
}

test("过期边界：刚好到期转死信，未到期保留", () => {
  const s = state({
    outbox: [
      { batch_id: "exact", created_ts: NOW - RET, attempts: 1, text: "secret-body" },
      { batch_id: "fresh", created_ts: NOW - RET + 1, attempts: 1 },
    ],
  });
  const r = sweepRetention(s, NOW);
  assert.equal(r.dead_lettered, 1);
  assert.deepEqual(s.outbox.map((x) => x.batch_id), ["fresh"]);
  assert.equal(s.dead_letters[0].id, "exact");
  assert.equal(s.dead_letters[0].reason, "retention_expired");
});

test("重试达上限转死信，原因 max_attempts", () => {
  const s = state({
    outbox: [{ batch_id: "b1", created_ts: NOW - 1000, attempts: RETENTION_DEFAULTS.maxAttempts }],
  });
  const r = sweepRetention(s, NOW);
  assert.equal(r.dead_lettered, 1);
  assert.equal(s.dead_letters[0].reason, "max_attempts");
  assert.equal(s.dead_letters[0].attempts, RETENTION_DEFAULTS.maxAttempts);
});

test("租约内记录不被清，即使已过期/超重试", () => {
  const s = state({
    outbox: [
      { batch_id: "leased", created_ts: NOW - RET - DAY, attempts: 99, lease_until: NOW + 60_000 },
    ],
  });
  const r = sweepRetention(s, NOW);
  assert.equal(r.dead_lettered, 0);
  assert.equal(r.protected, 1);
  assert.equal(s.outbox.length, 1);
  assert.equal(countRetentionCandidates(s, NOW), 0);
});

test("入队时间缺失的记录保留不误删", () => {
  const s = state({ pending: [{ batch_id: "unknown-age", attempts: 0 }] });
  const r = sweepRetention(s, NOW);
  assert.equal(r.protected, 1);
  assert.equal(s.pending.length, 1);
});

test("acked 的 recent_batches 到期直接删，未 ack 转死信", () => {
  const s = state({
    recent_batches: [
      { batch_id: "acked", created_ts: NOW - RET - 1, acked: true },
      { batch_id: "unacked", created_ts: NOW - RET - 1, acked: false },
    ],
  });
  const r = sweepRetention(s, NOW);
  assert.equal(r.cleaned, 1);
  assert.equal(r.dead_lettered, 1);
  assert.equal(s.recent_batches.length, 0);
  assert.equal(s.dead_letters[0].id, "unacked");
});

test("转死信幂等：重复 sweep 不重复添加/计数", () => {
  const mk = () =>
    state({ outbox: [{ batch_id: "dup", created_ts: NOW - RET - 1, attempts: 2 }] });
  const s = mk();
  const r1 = sweepRetention(s, NOW);
  assert.equal(r1.dead_lettered, 1);
  // 模拟同一记录被重复投递回来再 sweep
  s.outbox.push({ batch_id: "dup", created_ts: NOW - RET - 1, attempts: 2 });
  const r2 = sweepRetention(s, NOW + 1000);
  assert.equal(r2.dead_lettered, 0);
  assert.equal(s.dead_letters.length, 1);
  assert.equal(s.outbox.length, 0);
});

test("死信只存元数据，不含正文/subject/token", () => {
  const s = state({
    outbox: [
      {
        batch_id: "b9",
        account_id: "acct1",
        created_ts: NOW - RET - 1,
        attempts: 3,
        text: "private message body",
        subject: "private subject",
        token: "123456:ABC-secret",
      },
    ],
    // v3.9 integration: existing dead letters preserved verbatim (stop replay
    // needs text/subject/next_replay_at); only newly dead-lettered are metadata.
    dead_letters: [
      { batch_id: "old", subject: "s", error: "e", failed_at: NOW - DAY, message_ids: [1] },
    ],
  });
  sweepRetention(s, NOW);
  const serialized = JSON.stringify(s.dead_letters);
  assert.ok(!serialized.includes("private message body"));
  assert.ok(!serialized.includes("private subject"));
  assert.ok(!serialized.includes("ABC-secret"));
  const fresh = s.dead_letters.find((d) => d.id === "b9");
  assert.deepEqual(
    Object.keys(fresh).sort(),
    ["account_id", "attempts", "dead_at", "enqueued_at", "id", "kind", "reason"],
  );
  assert.ok(s.dead_letters.some((d) => d.batch_id === "old"));
});

test("死信保留上限：超龄 purged、超条数截断保留最新", () => {
  const old = Array.from({ length: 5 }, (_, i) => ({
    id: `d${i}`,
    account_id: "acct1",
    kind: "outbox",
    enqueued_at: NOW - 40 * DAY,
    dead_at: NOW - (31 - i) * DAY, // d0 最旧且超 30 天
    reason: "retention_expired",
    attempts: 1,
  }));
  const s = state({ dead_letters: old });
  const r = sweepRetention(s, NOW, { deadLetterMax: 3 });
  assert.ok(r.purged_dead_letters >= 2);
  assert.equal(s.dead_letters.length, 3);
  assert.equal(s.dead_letters.at(-1).id, "d4");
});

test("计数准确且不含敏感字段", () => {
  const s = state({
    pending: [{ batch_id: "p1", created_ts: NOW - RET - 1, text: "x" }],
    outbox: [{ batch_id: "o1", created_ts: NOW - 1000, attempts: 0 }],
    dead_letters: [
      { id: "d1", account_id: "acct1", kind: "outbox", enqueued_at: NOW - DAY, dead_at: NOW - DAY, reason: "max_attempts", attempts: 5 },
    ],
  });
  sweepRetention(s, NOW);
  const stats = retentionStats(s, NOW);
  assert.equal(stats.pending_cleanup, 0);
  assert.equal(stats.dead_letters, 2);
  assert.equal(stats.last_cleanup.at, NOW);
  assert.equal(stats.last_cleanup.dead_lettered, 1);
  assert.ok(!JSON.stringify(stats).includes('"x"'));
});

test("alarm 排程：无数据 null、有数据取最近到期与周期较小者", () => {
  assert.equal(nextRetentionAlarmAt(state(), NOW), null);
  const soon = state({ outbox: [{ batch_id: "a", created_ts: NOW - RET + 10 * 60 * 1000, attempts: 0 }] });
  assert.equal(nextRetentionAlarmAt(soon, NOW), NOW + 10 * 60 * 1000);
  const far = state({ outbox: [{ batch_id: "b", created_ts: NOW, attempts: 0 }] });
  assert.equal(nextRetentionAlarmAt(far, NOW), NOW + RETENTION_DEFAULTS.alarmIntervalMs);
  const overdue = state({ outbox: [{ batch_id: "c", created_ts: NOW - RET - 1, attempts: 0 }] });
  assert.equal(nextRetentionAlarmAt(overdue, NOW), NOW);
});

test("handleRetentionAlarm：清理后重排 alarm，并与工作 alarm 合并取小", async () => {
  let stored = state({
    outbox: [
      { batch_id: "expired", created_ts: NOW - RET - 1, attempts: 1 },
      { batch_id: "alive", created_ts: NOW, attempts: 0 },
    ],
  });
  const alarms = [];
  const storage = {
    async setAlarm(t) { alarms.push(t); },
    async deleteAlarm() { alarms.push(null); },
  };
  const { result, alarmAt } = await handleRetentionAlarm({
    storage,
    loadState: async () => stored,
    saveState: async (s) => { stored = s; },
    now: NOW,
    nextWorkAlarmAt: NOW + 5 * 60 * 1000, // 工作 alarm 更早，应胜出
  });
  assert.equal(result.dead_lettered, 1);
  assert.equal(alarmAt, NOW + 5 * 60 * 1000);
  assert.deepEqual(alarms, [NOW + 5 * 60 * 1000]);
  assert.equal(stored.outbox.length, 1);
});

test("handleRetentionAlarm：无数据无工作时删 alarm", async () => {
  let stored = state();
  const alarms = [];
  const storage = {
    async setAlarm(t) { alarms.push(t); },
    async deleteAlarm() { alarms.push(null); },
  };
  const { alarmAt } = await handleRetentionAlarm({
    storage,
    loadState: async () => stored,
    saveState: async (s) => { stored = s; },
    now: NOW,
  });
  assert.equal(alarmAt, null);
  assert.deepEqual(alarms, [null]);
});

test("v3.9 integration: stop dead letter preserved for replay, pending received_at, outbox lease", () => {
  const s = state({
    pending: [{ update_id: "u1", received_at: NOW - RET - 1, content: "x" }],
    outbox: [{ batch_id: "leased", created_ts: NOW - RET - DAY, attempts: 99, next_attempt_at: NOW + 60000 }],
    dead_letters: [{ batch_id: "stop1", stop: true, text: "stop body", subject: "s", next_replay_at: NOW + 600000, failed_at: NOW - 40 * DAY }],
  });
  sweepRetention(s, NOW, { deadLetterMax: 1 });
  assert.equal(s.pending.length, 0);
  assert.equal(s.outbox.length, 1);
  assert.ok(s.dead_letters.some((d) => d.batch_id === "stop1" && d.text === "stop body"));
});
