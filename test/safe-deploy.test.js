import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// safe-deploy 快照断言：锁住安全部署关键不变量，改脚本时防回退。
const script = readFileSync(new URL("../scripts/safe-deploy.mjs", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

test("safe-deploy：默认 dry-run，--apply 才上传", () => {
  assert.match(script, /process\.argv\.includes\("--apply"\)/);
  assert.match(script, /if \(!apply\)/);
  assert.match(script, /dry-run/);
});

test("safe-deploy：读不到 ACCOUNTS_JSON 即中止，keep_bindings 保留 Secrets", () => {
  assert.match(script, /ACCOUNTS_JSON/);
  assert.match(script, /keep_bindings: \["secret_text", "secret_key"\]/);
  assert.match(script, /中止/);
});

test("safe-deploy：密钥只读 env，不含密钥字面量、不打印 token", () => {
  assert.match(script, /process\.env\.CF_API_TOKEN/);
  assert.match(script, /process\.env\.CF_ACCOUNT_ID/);
  assert.ok(!/console\.log\([^)]*token/i.test(script));
  assert.ok(!/\d{5,}:[A-Za-z0-9_-]{20,}/.test(script));
});

test("safe-deploy：plain var 白名单覆盖含 PRESENCE/FALLBACK/GROUP", () => {
  for (const name of ["ALERTS_ENABLED", "GROUP_CHAT_ENABLED", "PRESENCE_TTL_MS", "FALLBACK_MAIL_MS"]) {
    assert.ok(script.includes(`"${name}"`), name);
  }
  assert.ok(!/console\.log\([^)]*\.text/.test(script));
});

test("CI：Actions 钉 SHA、最小权限、版本三校验", () => {
  assert.match(ci, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(ci, /actions\/setup-node@[0-9a-f]{40}/);
  assert.match(ci, /permissions:\s*\n\s*contents: read/);
  assert.match(ci, /CONFIG_VERSION/);
  assert.match(ci, /PACKAGE_VERSION/);
  assert.match(ci, /README_VERSION/);
});
