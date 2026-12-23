#!/usr/bin/env node
// 安全部署：保留线上 bindings/vars，只替换代码模块。
// 禁止 wrangler 直部署已有生产 Worker（模板 vars 会覆盖 ACCOUNTS_JSON）。
//
// 用法：
//   CF_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/safe-deploy.mjs [--apply]
//   可选 env：CF_WORKER_NAME（默认 muse-tg-wake）、ALERTS_ENABLED（设则覆盖该 plain var）
// 密钥只从环境变量读，不进仓、不进聊天、不打印。默认 dry-run，--apply 才上传。
// 流程：读线上 settings 全部 bindings -> 校验 ACCOUNTS_JSON 存在（读不到中止）
//       -> 以原 plain_text vars + keep_bindings(secret) 上传 src/*.js 模块
//       -> 部署后 GET /health 核版本与账号数（PUBLIC_BASE_URL 可覆盖）。

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// 版本一致性断言（v3.12.1）：config VERSION = package.json = README 标题，
// 不一致在读 token/上传前直接中止，防推仓与部署版本漂移。
function assertVersionConsistency() {
  const configSrc = readFileSync(join(root, "src", "config.js"), "utf8");
  const configVersion = configSrc.match(/VERSION\s*=\s*"([^"]+)"/)?.[1] || "";
  const packageVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version || "";
  const readmeFirstLine = readFileSync(join(root, "README.md"), "utf8").split("\n", 1)[0];
  const readmeVersion = readmeFirstLine.match(/v(\d+\.\d+\.\d+)/)?.[1] || "";
  if (!configVersion || configVersion !== packageVersion || configVersion !== readmeVersion) {
    console.error(
      `safe-deploy: 版本不一致 config=${configVersion || "?"} package=${packageVersion || "?"} readme=${readmeVersion || "?"}，中止`,
    );
    process.exit(1);
  }
  return configVersion;
}
const version = assertVersionConsistency();
const apply = process.argv.includes("--apply");
const token = process.env.CF_API_TOKEN || "";
const accountId = process.env.CF_ACCOUNT_ID || "";
const workerName = process.env.CF_WORKER_NAME || "muse-tg-wake";
const baseUrl = (process.env.PUBLIC_BASE_URL || "https://tg-wake.909885.xyz").replace(/\/+$/, "");

function fail(message) {
  console.error(`safe-deploy: ${message}`);
  process.exit(1);
}
if (!token) fail("CF_API_TOKEN 未设置（从环境变量注入，不要写进文件/聊天）");
if (!accountId) fail("CF_ACCOUNT_ID 未设置");

const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}`;
const headers = { Authorization: `Bearer ${token}` };

const settingsRes = await fetch(`${api}/settings`, { headers });
if (!settingsRes.ok) fail(`读取线上 settings 失败 HTTP ${settingsRes.status}，中止（不硬上）`);
const settings = await settingsRes.json();
const bindings = settings?.result?.bindings;
if (!Array.isArray(bindings)) fail("线上 bindings 读不到，中止");

const plainVars = bindings.filter((b) => b.type === "plain_text");
const accountsVar = plainVars.find((b) => b.name === "ACCOUNTS_JSON");
if (!accountsVar || !accountsVar.text || accountsVar.text === "[]") {
  fail("线上 ACCOUNTS_JSON 读不到或为空，中止（防清账号）");
}
const otherBindings = bindings.filter((b) => b.type !== "plain_text" && b.type !== "secret_text" && b.type !== "secret_key");

const nextVars = plainVars.map((b) => ({ type: "plain_text", name: b.name, text: b.text }));
if (process.env.ALERTS_ENABLED !== undefined) {
  const existing = nextVars.find((b) => b.name === "ALERTS_ENABLED");
  if (existing) existing.text = String(process.env.ALERTS_ENABLED);
  else nextVars.push({ type: "plain_text", name: "ALERTS_ENABLED", text: String(process.env.ALERTS_ENABLED) });
}

const moduleFiles = readdirSync(join(root, "src")).filter((f) => f.endsWith(".js")).sort();
// compatibility_date/flags 继承线上 settings（v3.12.1），读不到才回退模板默认值，
// 防部署悄悄改变运行时兼容语义。
const onlineCompatDate = settings?.result?.compatibility_date;
const compatibilityDate = /^\d{4}-\d{2}-\d{2}$/.test(String(onlineCompatDate || ""))
  ? String(onlineCompatDate)
  : "2025-05-01";
if (compatibilityDate !== onlineCompatDate) {
  console.log("compatibility_date 线上读不到，回退 2025-05-01");
}
const onlineCompatFlags = settings?.result?.compatibility_flags;
const metadata = {
  main_module: "index.js",
  compatibility_date: compatibilityDate,
  ...(Array.isArray(onlineCompatFlags) ? { compatibility_flags: onlineCompatFlags } : {}),
  bindings: [...nextVars, ...otherBindings],
  keep_bindings: ["secret_text", "secret_key"],
};

console.log(`worker=${workerName} version=${version} compatibility_date=${compatibilityDate} modules=${moduleFiles.length} plain_vars=${nextVars.map((b) => b.name).join(",")}`);
console.log(`keep_bindings=secret_text,secret_key other_bindings=${otherBindings.map((b) => `${b.type}:${b.name}`).join(",") || "-"}`);
if (!apply) {
  console.log("dry-run：未上传。确认无误后加 --apply。");
  process.exit(0);
}

const form = new FormData();
form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
for (const file of moduleFiles) {
  form.append(file, new Blob([readFileSync(join(root, "src", file), "utf8")], { type: "application/javascript+module" }), file);
}
const putRes = await fetch(api, { method: "PUT", headers, body: form });
if (!putRes.ok) fail(`上传失败 HTTP ${putRes.status}：${(await putRes.text()).slice(0, 300)}`);
console.log("上传成功，核 health…");
const healthRes = await fetch(`${baseUrl}/health`);
const health = await healthRes.json().catch(() => null);
console.log(`health HTTP ${healthRes.status} version=${health?.version} enabled=${health?.accounts?.enabled}/${health?.accounts?.total} alerts_enabled=${health?.alerts_enabled}`);
if (!health?.ok || health.version !== version || health.accounts?.enabled !== health.accounts?.total) {
  fail("health 验收异常，立即人工核对（可能需回滚到上一版本）");
}
console.log("部署完成。推仓与部署同版本：git tag v<version> 并推送。");
