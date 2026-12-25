import assert from "node:assert/strict";
import { test } from "node:test";
import { submitAfterBusy } from "../src/busy-retry.ts";

test("explicit BUSY retries are bounded and keep the caller's command", async () => {
  const request = Object.freeze({command_id: "same-id"});
  const sent = [];
  let feedback = 0;
  const result = await submitAfterBusy(async () => {
    sent.push(request);
    if (sent.length < 3) throw new Error("BUSY");
    return "queued";
  }, new AbortController().signal, () => true, () => feedback++);
  assert.equal(result, "queued");
  assert.deepEqual(sent, [request, request, request]);
  assert.equal(feedback, 2);
});

test("ambiguous transport errors do not resend; cancellation stops BUSY retry", async () => {
  let calls = 0;
  await assert.rejects(submitAfterBusy(async () => {
    calls++;
    throw new Error("HTTPS_UNAVAILABLE");
  }, new AbortController().signal, () => true, () => {}), /HTTPS_UNAVAILABLE/);
  assert.equal(calls, 1);
  const controller = new AbortController();
  await assert.rejects(submitAfterBusy(async () => {
    calls++;
    throw new Error("BUSY");
  }, controller.signal, () => true, () => controller.abort()));
  assert.equal(calls, 2);
});
