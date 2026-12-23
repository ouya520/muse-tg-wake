// 一键自检：只读汇总 + 红绿灯。绝不显示密钥，不重启任何东西。
// 输入为已采集的只读数据（health / webhook info / DO status），本模块只判定与渲染。

const RANK = { green: 0, yellow: 1, red: 2 };
const ICON = { green: "🟢", yellow: "🟡", red: "🔴" };

function worst(items) {
  return items.reduce((acc, i) => (RANK[i.status] > RANK[acc] ? i.status : acc), "green");
}

/**
 * account 输入形状（全部可选，缺失标 yellow 并注明拿不到）：
 * { account_id, enabled, webhook: {pending_update_count,last_error_message,last_error_date,url_set},
 *   status: {last_presence_at, unacked_count, oldest_unacked_age_sec, pending_count, alert_level} }
 */
export function buildSelfCheck({ version = null, healthOk = null, accounts = [], now = Date.now() } = {}) {
  const checks = [];
  checks.push({
    name: "health",
    status: healthOk === true ? "green" : healthOk === false ? "red" : "yellow",
    detail: version ? `version ${version}` : "版本拿不到",
  });
  const enabledCount = accounts.filter((a) => a?.enabled).length;
  checks.push({
    name: "accounts_enabled",
    status: accounts.length === 0 ? "yellow" : enabledCount === accounts.length ? "green" : enabledCount > 0 ? "yellow" : "red",
    detail: `${enabledCount}/${accounts.length} enabled`,
  });

  const accountReports = accounts.map((account) => {
    const items = [];
    const webhook = account?.webhook || null;
    if (!webhook) {
      items.push({ name: "webhook", status: "yellow", detail: "webhook 信息拿不到" });
    } else {
      const pending = webhook.pending_update_count ?? 0;
      items.push({
        name: "webhook_pending",
        status: pending === 0 ? "green" : pending <= 10 ? "yellow" : "red",
        detail: `pending=${pending}`,
      });
      items.push({
        name: "webhook_last_error",
        status: webhook.last_error_message ? "yellow" : "green",
        detail: webhook.last_error_message
          ? `last_error=${String(webhook.last_error_message).slice(0, 80)}`
          : "无 last_error",
      });
    }
    const status = account?.status || null;
    if (!status) {
      items.push({ name: "queue", status: "yellow", detail: "队列状态拿不到" });
      items.push({ name: "presence", status: "yellow", detail: "presence 拿不到" });
    } else {
      const unacked = status.unacked_count ?? 0;
      const oldest = status.oldest_unacked_age_sec ?? 0;
      items.push({
        name: "queue_unacked",
        status: unacked === 0 ? "green" : oldest >= 600 ? "red" : "yellow",
        detail: `unacked=${unacked} oldest_age_sec=${oldest} pending=${status.pending_count ?? 0}`,
      });
      const lastPresence = status.last_presence_at;
      const presenceAgeSec =
        typeof lastPresence === "number" ? Math.max(0, Math.floor((now - lastPresence) / 1000)) : null;
      items.push({
        name: "presence",
        status: presenceAgeSec === null ? "yellow" : presenceAgeSec <= 60 ? "green" : presenceAgeSec <= 600 ? "yellow" : "red",
        detail: presenceAgeSec === null ? "从未上报 presence" : `presence_age_sec=${presenceAgeSec}`,
      });
      if (typeof status.alert_level === "number" && status.alert_level > 0) {
        items.push({ name: "alert", status: status.alert_level >= 2 ? "red" : "yellow", detail: `alert_level=${status.alert_level}` });
      }
    }
    return { account_id: account?.account_id ?? null, enabled: Boolean(account?.enabled), status: worst(items), items };
  });

  const overall = worst([...checks, ...accountReports.map((a) => ({ status: a.status }))]);
  return { overall, version, checks, accounts: accountReports, checked_at: new Date(now).toISOString() };
}

export function renderSelfCheck(report) {
  const lines = [`${ICON[report.overall]} 自检 ${report.overall}（${report.checked_at}）`];
  for (const check of report.checks) {
    lines.push(`${ICON[check.status]} ${check.name}: ${check.detail}`);
  }
  for (const account of report.accounts) {
    lines.push(`${ICON[account.status]} 账号 ${account.account_id}（${account.enabled ? "enabled" : "disabled"}）`);
    for (const item of account.items) {
      lines.push(`  ${ICON[item.status]} ${item.name}: ${item.detail}`);
    }
  }
  return lines.join("\n");
}
