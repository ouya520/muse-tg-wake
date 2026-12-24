import assert from "node:assert/strict";
import test from "node:test";

import { gasChannelConfigured, sendWakeMail } from "../src/mail.js";

const batch = {
  batch_id: "tgw_test_1",
  subject: "[TG唤醒][需回复][BRIDGE][acct-a] 1条",
  text: "ACTION_REQUIRED: test",
  account_id: "acct-a",
};
const account = {
  account_id: "acct-a",
  wake_from: "wake@example.test",
  wake_to: "muse@example.test",
  mail_channel: "resend",
  resend_api_key: "resend-key-placeholder",
};

function fetchMock({ resendOk = true, gasOk = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const isGas = String(url).includes("script.google.com");
    const ok = isGas ? gasOk : resendOk;
    return {
      ok,
      status: ok ? 200 : 500,
      clone() {
        return { json: async () => ({ ok }) };
      },
      json: async () => ({ ok }),
    };
  };
  return { calls, fetchImpl };
}

test("GAS 默认关/配置缺失不影响现有链路", async () => {
  assert.equal(gasChannelConfigured({}), null);
  assert.equal(gasChannelConfigured({ WAKE_GAS_ENABLED: "1" }), null);
  const { calls, fetchImpl } = fetchMock();
  const result = await sendWakeMail({}, batch, account, { fetchImpl });
  assert.equal(result.channel, "resend");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("api.resend.com"));
});

test("双通道并行：任一成功即成功", async () => {
  const env = {
    WAKE_GAS_ENABLED: "1",
    WAKE_GAS_WEBHOOK_URL: "https://script.google.com/macros/s/placeholder/exec",
  };
  // Resend 失败、GAS 成功
  let mock = fetchMock({ resendOk: false, gasOk: true });
  let result = await sendWakeMail(env, batch, account, { fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.channels, ["gas"]);
  assert.equal(mock.calls.length, 2);
  const gasCall = mock.calls.find((c) => c.url.includes("script.google.com"));
  const payload = JSON.parse(gasCall.init.body);
  assert.equal(payload.to, account.wake_to);
  assert.equal(payload.batch_id, batch.batch_id);

  // 两边都成功
  mock = fetchMock({ resendOk: true, gasOk: true });
  result = await sendWakeMail(env, batch, account, { fetchImpl: mock.fetchImpl });
  assert.deepEqual(result.channels.sort(), ["gas", "resend"]);
});

test("双通道都失败抛主通道错误走现有重试", async () => {
  const env = {
    WAKE_GAS_ENABLED: "1",
    WAKE_GAS_WEBHOOK_URL: "https://script.google.com/macros/s/placeholder/exec",
  };
  const { fetchImpl } = fetchMock({ resendOk: false, gasOk: false });
  await assert.rejects(
    () => sendWakeMail(env, batch, account, { fetchImpl }),
    /resend_http_500/,
  );
});
