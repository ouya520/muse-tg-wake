import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { ALERT_LEVEL_DEFAULTS, VERSION, loadConfig } from "../src/config.js";
import { TOPIC_CHECKLIST } from "../src/ops-context.js";

function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(" "));
  try {
    return { value: fn(), lines };
  } finally {
    console.warn = original;
  }
}

test("v3.12.1 ops-context：串题清单为干净中文，无乱码替换符", () => {
  assert.ok(TOPIC_CHECKLIST.some((line) => line.includes("记忆中的旧状态先核实再用。")));
  assert.ok(!TOPIC_CHECKLIST.join("").includes("\uFFFD"));
});

test("v3.12.1 config：默认报警阈值单调 L1<L2<L3", () => {
  const { alertLevels } = loadConfig({});
  assert.deepEqual(alertLevels, ALERT_LEVEL_DEFAULTS.map((d) => ({ ...d })));
  assert.ok(alertLevels[0].minAgeSec < alertLevels[1].minAgeSec);
  assert.ok(alertLevels[1].minAgeSec < alertLevels[2].minAgeSec);
  assert.ok(alertLevels[0].minBacklog < alertLevels[1].minBacklog);
  assert.ok(alertLevels[1].minBacklog < alertLevels[2].minBacklog);
});

test("v3.12.1 config：合法 env 阈值被采用", () => {
  const { alertLevels } = loadConfig({
    ALERT_L1_AGE_SEC: "120",
    ALERT_L2_AGE_SEC: "300",
    ALERT_L3_AGE_SEC: "900",
    ALERT_L1_BACKLOG: "3",
    ALERT_L2_BACKLOG: "6",
    ALERT_L3_BACKLOG: "12",
  });
  assert.deepEqual(
    alertLevels.map((l) => [l.minAgeSec, l.minBacklog]),
    [
      [120, 3],
      [300, 6],
      [900, 12],
    ],
  );
});

test("v3.12.1 config：时长非单调时整组回退默认并打日志、不崩溃", () => {
  const { value, lines } = captureWarn(() =>
    loadConfig({ ALERT_L1_AGE_SEC: "900", ALERT_L2_AGE_SEC: "300" }),
  );
  assert.deepEqual(value.alertLevels, ALERT_LEVEL_DEFAULTS.map((d) => ({ ...d })));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not monotonic/);
});

test("v3.12.1 config：积压非单调（含相等）时整组回退默认", () => {
  const { value, lines } = captureWarn(() =>
    loadConfig({ ALERT_L1_BACKLOG: "10", ALERT_L2_BACKLOG: "10" }),
  );
  assert.deepEqual(value.alertLevels, ALERT_LEVEL_DEFAULTS.map((d) => ({ ...d })));
  assert.equal(lines.length, 1);
});

test("v3.12.1 config：ALERT_TELEGRAM_CHAT_ID 合法整数（含负群 id）被采用", () => {
  assert.equal(loadConfig({ ALERT_TELEGRAM_CHAT_ID: "123456789" }).alertTelegramChatId, "123456789");
  assert.equal(loadConfig({ ALERT_TELEGRAM_CHAT_ID: " -1001234567890 " }).alertTelegramChatId, "-1001234567890");
  assert.equal(loadConfig({}).alertTelegramChatId, "");
});

test("v3.12.1 config：ALERT_TELEGRAM_CHAT_ID 格式异常回退不启用、日志不带原值", () => {
  for (const bad of ["abc", "12.5", "@channel", "123 456", "--1"]) {
    const { value, lines } = captureWarn(() => loadConfig({ ALERT_TELEGRAM_CHAT_ID: bad }));
    assert.equal(value.alertTelegramChatId, "", bad);
    assert.equal(lines.length, 1, bad);
    assert.ok(!lines[0].includes(bad), bad);
  }
});

test("v3.12.1 safe-deploy：版本一致性断言与 compatibility 继承", () => {
  const script = readFileSync(new URL("../scripts/safe-deploy.mjs", import.meta.url), "utf8");
  assert.match(script, /assertVersionConsistency/);
  assert.match(script, /版本不一致/);
  assert.match(script, /settings\?\.result\?\.compatibility_date/);
  assert.match(script, /compatibility_date: compatibilityDate/);
  assert.match(script, /compatibility_flags/);
  assert.match(script, /health\.version !== version/);
});

test("v3.12.1 docs：ops-four-items 已同步 env 阈值与第二通道，无过期描述", () => {
  const doc = readFileSync(new URL("../docs/ops-four-items.md", import.meta.url), "utf8");
  assert.match(doc, /ALERT_L1\/L2\/L3_AGE_SEC/);
  assert.match(doc, /ALERT_TELEGRAM_CHAT_ID/);
  assert.ok(!doc.includes("报警不走 Telegram 私聊"));
  assert.ok(!doc.includes("阈值写死"));
});

test("v3.12.1 版本号", () => {
  assert.equal(VERSION, "3.12.1");
});
