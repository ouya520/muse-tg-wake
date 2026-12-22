import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { ACCOUNT_A, QUEUE_SECRET, T0, advance, createHarness, makeMessageUpdate, readState, sendWebhook } from "./helpers.js";

async function post(harness, path, body = {}) {
  const response = await worker.fetch(new Request(`https://muse-tg-wake.example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${QUEUE_SECRET}` },
    body: JSON.stringify(body),
  }), harness.env);
  return { response, body: await response.json() };
}

test("v3.7 ack before fallback deadline cancels fallback mail", async () => {
  const harness = createHarness();
  await post(harness, `/presence/${ACCOUNT_A}`);
  await sendWebhook(harness, makeMessageUpdate({ update_id: 3701, message_id: 71, text: "ack-me-fast" }));
  await advance(harness, T0 + 9000);
  const state = await readState(harness);
  const batchId = state.recent_batches[0].batch_id;
  const ack = await post(harness, `/queue/${ACCOUNT_A}/ack`, { batch_id: batchId });
  assert.equal(ack.body.acked, true);
  assert.ok((await harness.storage.getAlarm()) > T0, "v3.10 retention alarm scheduled");
  await advance(harness, T0 + 30 * 60 * 1000);
  assert.equal(harness.fetchMock.resendCalls.length, 0);
});

test("v3.7 unacked skipped batch gets exactly one fallback mail", async () => {
  const harness = createHarness();
  await post(harness, `/presence/${ACCOUNT_A}`);
  await sendWebhook(harness, makeMessageUpdate({ update_id: 3702, message_id: 72, text: "stuck-batch" }));
  await advance(harness, T0 + 9000);
  assert.equal(harness.fetchMock.resendCalls.length, 0);
  await advance(harness, T0 + 9000 + 90000);
  assert.equal(harness.fetchMock.resendCalls.length, 1);
  assert.match(harness.fetchMock.resendCalls[0].body.text, /stuck-batch/);
  await advance(harness, T0 + 60 * 60 * 1000);
  assert.equal(harness.fetchMock.resendCalls.length, 1);
});
