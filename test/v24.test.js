import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { VERSION, loadConfig } from "../src/config.js";

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const wranglerToml = fs.readFileSync(
  path.join(projectDir, "wrangler.toml"),
  "utf8",
);
const readme = fs.readFileSync(path.join(projectDir, "README.md"), "utf8");
const installScript = path.join(projectDir, "muse-side", "install.sh");

test("v2.4 wrangler.toml contains all one-click deploy key fields and placeholder defaults", () => {
  assert.match(wranglerToml, /^name = "muse-tg-wake"$/m);
  assert.match(wranglerToml, /^main = "src\/index\.js"$/m);
  assert.match(wranglerToml, /^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m);
  assert.match(wranglerToml, /^workers_dev = false$/m);
  assert.match(wranglerToml, /^preview_urls = false$/m);

  assert.match(
    wranglerToml,
    /\[\[durable_objects\.bindings\]\][\s\S]*?name = "WAKE_DO"[\s\S]*?class_name = "WakeCoordinator"/,
  );
  assert.match(
    wranglerToml,
    /\[\[migrations\]\][\s\S]*?new_sqlite_classes = \["WakeCoordinator"\]/,
  );

  assert.match(wranglerToml, /^ACCOUNTS_JSON = "\[\]"$/m);
  assert.match(wranglerToml, /^DEBOUNCE_MS = "3000"$/m);
  assert.match(wranglerToml, /^MAX_DEBOUNCE_MS = "10000"$/m);
  assert.match(wranglerToml, /^COOLDOWN_MS = "25000"$/m);
  assert.match(wranglerToml, /^PRESENCE_TTL_MS = "30000"$/m);
});

test("runtime config honors the v2.4 one-click defaults", () => {
  assert.equal(VERSION, "3.14.1");
  const config = loadConfig({
    DEBOUNCE_MS: "3000",
    MAX_DEBOUNCE_MS: "10000",
    COOLDOWN_MS: "25000",
    PRESENCE_TTL_MS: "30000",
  });
  assert.equal(config.debounceMs, 3000);
  assert.equal(config.maxDebounceMs, 10000);
  assert.equal(config.cooldownMs, 25000);
  assert.equal(config.presenceTtlMs, 30000);
});

test("README has Deploy to Cloudflare button with placeholder repo URL", () => {
  assert.match(readme, /Deploy to Cloudflare/);
  assert.match(readme, /https:\/\/deploy\.workers\.cloudflare\.com\/\?url=/);
  assert.match(readme, /<YOUR_ORG>|<YOUR_REPO>|替换.*仓库/);
});

test("muse-side/install.sh passes bash -n and contains wake dedupe / ack / presence logic", () => {
  execFileSync("bash", ["-n", installScript], { stdio: "pipe" });

  const source = fs.readFileSync(installScript, "utf8");
  assert.match(source, /--account/);
  assert.match(source, /--queue-secret/);
  assert.match(source, /--worker-url/);
  assert.match(source, /--chat-dir/);
  assert.match(source, /wake-seen\.json/);
  assert.match(source, /wake-state\.json/);
  assert.match(source, /WAKE_COOLDOWN_SEC=120/);
  assert.match(source, /\/presence\/\$ACCOUNT/);
  assert.match(source, /\/queue\/\$ACCOUNT/);
  assert.match(source, /\/ack/);
  assert.match(source, /\.batches \| type\) == "array"/);
  // 历史报错接口不得出现。
  assert.doesNotMatch(source, /hook_state_(get|set)/);
});

test("install.sh is idempotent, creates 600 secret file, and errors on missing arguments", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v24-"));
  try {
    const args = [
      installScript,
      "--account",
      "acct-a",
      "--queue-secret",
      "queue-secret-placeholder-v24",
      "--worker-url",
      "https://worker.example.test",
      "--chat-dir",
      tmp,
    ];
    const first = spawnSync("bash", args, { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);

    const secretFile = path.join(tmp, "queue-secret.txt");
    assert.equal(fs.readFileSync(secretFile, "utf8").trim(), "queue-secret-placeholder-v24");
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);

    const expectedFiles = [
      "muse-tg-wake-hook.sh",
      "wake-seen.json",
      "wake-state.json",
      "queue-secret.txt",
      "WAKE-HANDLING.md",
      "wake-handler.sh",
    ];
    for (const name of expectedFiles) {
      assert.ok(fs.existsSync(path.join(tmp, name)), `missing ${name}`);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, "wake-seen.json"), "utf8")), {});
    execFileSync("bash", ["-n", path.join(tmp, "muse-tg-wake-hook.sh")], {
      stdio: "pipe",
    });

    const firstHook = fs.readFileSync(path.join(tmp, "muse-tg-wake-hook.sh"), "utf8");
    const second = spawnSync("bash", args, { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /kept/);
    assert.equal(
      fs.readFileSync(path.join(tmp, "muse-tg-wake-hook.sh"), "utf8"),
      firstHook,
    );

    const missing = spawnSync("bash", [installScript, "--account", "acct-a"], {
      encoding: "utf8",
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /missing --queue-secret/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
