import assert from "node:assert/strict";
import test from "node:test";

import { alertDecision, evaluateBacklog, renderAlertText } from "../src/ops-alerts.js";
import { estimateTokens, planContext, topicShiftSuspected } from "../src/ops-context.js";
import { advanceTask, createTask } from "../src/ops-task-state.js";
import { buildSelfCheck, renderSelfCheck } from "../src/ops-selfcheck.js";

const NOW = 1_700_000_000_000;
const batch = (id, ageSec, acked = false) => ({
  batch_id: id,
  created_ts: NOW - ageSec * 1000,
  acked,
  text: "消息全文不该进报警",
});

// ---- 1. 防漏回/慢回报警 ----
test("报警：未 ack 超 180s 触发 L1，载荷不带全文", () => {
  const d = alertDecision({ batches: [batch("b1", 200)], now: NOW });
  assert.equal(d.notify, "alert");
  assert.equal(d.payload.level, 1);
  assert.equal(d.payload.unacked_count, 1);
  assert.ok(!renderAlertText("acct-a", d.payload).includes("消息全文"));
});

test("报警：90s 内不报（兜底邮件先行），积压 5 条触发", () => {
  assert.equal(alertDecision({ batches: [batch("b1", 90)], now: NOW }).notify, null);
  const many = Array.from({ length: 5 }, (_, i) => batch(`b${i}`, 10));
  assert.equal(evaluateBacklog({ batches: many, now: NOW }).level, 1);
});

test("报警去抖：同级同批次冷却内不重复，升级立即报，恢复只报一次", () => {
  const first = alertDecision({ batches: [batch("b1", 200)], now: NOW });
  const repeat = alertDecision({ batches: [batch("b1", 260)], now: NOW + 60_000 }, first.next_state);
  assert.equal(repeat.notify, null);
  const escalated = alertDecision({ batches: [batch("b1", 700)], now: NOW + 120_000 }, repeat.next_state);
  assert.equal(escalated.notify, "alert");
  assert.equal(escalated.payload.level, 2);
  const recovered = alertDecision({ batches: [batch("b1", 800, true)], now: NOW + 180_000 }, escalated.next_state);
  assert.equal(recovered.notify, "recovery");
  const again = alertDecision({ batches: [], now: NOW + 240_000 }, recovered.next_state);
  assert.equal(again.notify, null);
});

// ---- 2. 省 Token / 防跑题 ----
test("上下文：自带完整内容不读历史", () => {
  const plan = planContext({ text: "帮我把 muse-tg-wake 的群权限自检补丁基于 v3.10.0 重新核一遍测试结果" });
  assert.equal(plan.need_history, false);
  assert.equal(plan.reason, "self_contained");
  assert.equal(plan.est_tokens, 0);
});

test("上下文：引用优先于猜上文，不读日志", () => {
  const plan = planContext({ text: "这个呢？", quoteText: "上一条被引用的完整内容", recentRounds: [{ role: "user", text: "旧话题" }] });
  assert.equal(plan.reason, "quote_first");
  assert.equal(plan.context_rounds[0].role, "quoted");
});

test("上下文：短句指代读最近 3 轮且每条截断封顶", () => {
  const rounds = Array.from({ length: 6 }, (_, i) => ({ role: "user", text: `第${i}轮` + "长".repeat(500) }));
  const plan = planContext({ text: "继续", recentRounds: rounds });
  assert.equal(plan.need_history, true);
  assert.equal(plan.context_rounds.length, 3);
  assert.ok(plan.context_rounds.every((r) => r.text.length <= 300));
  assert.ok(plan.context_rounds[0].text.startsWith("第3轮"));
});

test("上下文：串题场景——换话题丢弃旧上文判定", () => {
  assert.equal(topicShiftSuspected({ text: "另外，微信那个先不管" }), true);
  assert.equal(topicShiftSuspected({ previousTopic: "tg-wake", currentTopic: "rvc" }), true);
  const plan = planContext({ text: "另外帮我查一下明天上海的天气情况怎么样适合出门吗" });
  assert.equal(plan.need_history, false);
});

test("上下文：token 估算口径（中文 1 字≈1，英文 4 字符≈1）", () => {
  assert.equal(estimateTokens("中文测试"), 4);
  assert.equal(estimateTokens("abcdefgh"), 2);
  assert.equal(estimateTokens(""), 0);
});

// ---- 3. 长任务先回收到 ----
test("长任务：收到只确认一次，不重复确认", () => {
  let task = createTask({ id: "t1", title: "四项交付" });
  const first = advanceTask(task, "received");
  assert.match(first.message, /收到/);
  const second = advanceTask(first.task, "received");
  assert.equal(second.message, null);
});

test("长任务：进度只在节点变化时报，无新节点不假报", () => {
  let { task } = advanceTask(createTask({ id: "t1" }), "received");
  const p1 = advanceTask(task, "working", { node: "已拉完源码" });
  assert.match(p1.message, /已拉完源码/);
  const p2 = advanceTask(p1.task, "working", { node: "已拉完源码" });
  assert.equal(p2.message, null);
  const p3 = advanceTask(p2.task, "working", {});
  assert.equal(p3.message, null);
});

test("长任务：完成再报；卡住/失败必须明说卡在哪；终态不可推进", () => {
  let { task } = advanceTask(createTask({ id: "t1", title: "补丁" }), "received");
  assert.throws(() => advanceTask(task, "blocked", {}), /reason_required/);
  const blocked = advanceTask(task, "blocked", { reason: "等验收口径确认" });
  assert.match(blocked.message, /卡住了：等验收口径确认/);
  const done = advanceTask(blocked.task, "done", { summary: "184/184 过。" });
  assert.match(done.message, /补丁好了。184\/184 过。/);
  assert.throws(() => advanceTask(done.task, "working", { node: "x" }), /invalid_transition/);
});

// ---- 4. 一键自检 ----
test("自检：全绿样例", () => {
  const report = buildSelfCheck({
    version: "3.10.0",
    healthOk: true,
    now: NOW,
    accounts: [{
      account_id: "acct-a",
      enabled: true,
      webhook: { pending_update_count: 0, last_error_message: null },
      status: { last_presence_at: NOW - 5000, unacked_count: 0, oldest_unacked_age_sec: 0, pending_count: 0, alert_level: 0 },
    }],
  });
  assert.equal(report.overall, "green");
  assert.match(renderSelfCheck(report), /🟢 自检 green/);
});

test("自检：积压超时红灯、webhook pending 黄灯、数据拿不到黄灯且不含密钥", () => {
  const report = buildSelfCheck({
    version: "3.10.0",
    healthOk: true,
    now: NOW,
    accounts: [
      {
        account_id: "acct-a",
        enabled: true,
        webhook: { pending_update_count: 3, last_error_message: "Read timeout" },
        status: { last_presence_at: NOW - 5000, unacked_count: 2, oldest_unacked_age_sec: 900, pending_count: 0, alert_level: 2 },
      },
      { account_id: "acct-b", enabled: true, webhook: null, status: null },
    ],
  });
  assert.equal(report.overall, "red");
  const text = renderSelfCheck(report);
  assert.match(text, /webhook_pending: pending=3/);
  assert.match(text, /拿不到/);
  assert.ok(!/token|secret/i.test(text));
});
