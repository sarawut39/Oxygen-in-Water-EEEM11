import test from "node:test";
import assert from "node:assert/strict";
import { runtime, when } from "./apps-script-runtime.mjs";
import { telemetry } from "./fixtures.mjs";

test("contention retains atomic history and correlates sanitized execution diagnostics", () => {
  const app = runtime();
  app.context.setupEEEM12();
  const lock = app.context.LockService.getScriptLock();
  assert.equal(lock.tryLock(), true);
  const sample = telemetry(when);
  assert.equal(app.sensor("retry-record", sample).error, "BUSY");
  assert.equal(app.sheets.get("Sensor_History").rows.length, 1);
  lock.releaseLock();
  const before = app.metrics.lockedSheetOpens;
  assert.equal(app.sensor("retry-record", sample).ok, true);
  assert.equal(app.sensor("retry-record", sample).ok, true);
  assert.equal(app.sheets.get("Sensor_History").rows.length, 2);
  assert.equal(app.metrics.lockedSheetOpens, before);
  const busy = app.diagnostics.find(d => d.event === "script-lock" && d.result === "BUSY");
  assert.equal(busy.endpoint, "device-telemetry");
  assert.equal(busy.held_ms, 0);
  const execution = app.diagnostics.find(d => d.event === "api-execution" && d.request_id === busy.request_id);
  assert.equal(execution.result, "BUSY");
  assert.equal(execution.endpoint, busy.endpoint);
  assert.equal(typeof execution.duration_ms, "number");
});

test("Production never exposes TEST cloud recovery identity", () => {
  const app = runtime();
  app.context.setupEEEM12();
  const request = {parameter:{action:"verification-scope"}};
  assert.equal(app.context.doGet(request).error, "BAD_ACTION");
  app.props.set("VERIFICATION_SPREADSHEET_ID",app.props.get("SPREADSHEET_ID"));
  const scope = app.context.doGet(request);
  assert.equal(scope.ok, false);
  assert.equal(scope.error, "BAD_ACTION");
  assert.equal(scope.environment, undefined);
  assert.equal(scope.cloud_recovery_revision, undefined);
  assert.equal(scope.bench_control_revision, undefined);
});
