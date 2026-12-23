// 长任务先回收到：状态机 + 话术模板
// 规则：收到先回一次；进度只在节点变化时报；完成再报；不重复确认、
// 不假报进度（无新节点不发进度）；失败/卡住明说卡在哪。

export const TASK_STATES = Object.freeze([
  "received",
  "working",
  "blocked",
  "done",
  "failed",
  "cancelled",
]);

const TRANSITIONS = Object.freeze({
  received: ["working", "blocked", "failed", "cancelled"],
  working: ["working", "blocked", "done", "failed", "cancelled"],
  blocked: ["working", "done", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
});

export function createTask({ id, title = "" } = {}) {
  return {
    id: String(id || ""),
    title: String(title || ""),
    state: "received",
    ack_sent: false,
    last_node: null,
    history: [],
  };
}

/**
 * 推进状态，返回 { task, message }；message 为应发送的话术，null 表示不发。
 * - received 首次：发「收到」确认（只发一次，重复调用不重复确认）
 * - working 带新 node：发进度；node 未变：不发（不假报进度）
 * - blocked/failed：必须带 reason（卡在哪），缺失时抛错，逼调用方明说
 * - done：发完成汇报；终态后任何推进抛错
 */
export function advanceTask(task, next, detail = {}) {
  if (!task || !TASK_STATES.includes(task.state)) throw new Error("invalid_task");
  if (next === "received") {
    if (task.ack_sent) return { task, message: null };
    const updated = { ...task, ack_sent: true, history: [...task.history, { state: "received" }] };
    return { task: updated, message: renderAck(updated) };
  }
  const allowed = TRANSITIONS[task.state] || [];
  if (!allowed.includes(next)) {
    throw new Error(`invalid_transition:${task.state}->${next}`);
  }
  if ((next === "blocked" || next === "failed") && !String(detail.reason || "").trim()) {
    throw new Error(`reason_required:${next}`);
  }
  if (next === "working") {
    const node = String(detail.node || "").trim();
    if (!node || node === task.last_node) {
      // 无新节点：只更新状态不发消息，避免假报进度/刷屏。
      return { task: { ...task, state: "working" }, message: null };
    }
    const updated = {
      ...task,
      state: "working",
      last_node: node,
      history: [...task.history, { state: "working", node }],
    };
    return { task: updated, message: renderProgress(updated, node) };
  }
  const updated = {
    ...task,
    state: next,
    history: [...task.history, { state: next, ...(detail.reason ? { reason: detail.reason } : {}) }],
  };
  const message =
    next === "done"
      ? renderDone(updated, detail.summary)
      : next === "blocked"
        ? renderBlocked(updated, detail.reason)
        : next === "failed"
          ? renderFailed(updated, detail.reason)
          : renderCancelled(updated);
  return { task: updated, message };
}

export function renderAck(task) {
  return task.title ? `收到，${task.title}我来处理，好了回报。` : "收到，我来处理，好了回报。";
}
export function renderProgress(task, node) {
  return `进度：${node}。`;
}
export function renderDone(task, summary) {
  const head = task.title ? `${task.title}好了。` : "好了。";
  return summary ? `${head}${summary}` : head;
}
export function renderBlocked(task, reason) {
  return `卡住了：${reason}。需要你定一下我再继续。`;
}
export function renderFailed(task, reason) {
  return `没做成：${reason}。`;
}
export function renderCancelled(task) {
  return task.title ? `${task.title}已取消，不再继续。` : "已取消，不再继续。";
}
