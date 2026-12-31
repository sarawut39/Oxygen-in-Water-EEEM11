import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runtime, when } from "./apps-script-runtime.mjs";
import { deviceId, fakeDeviceToken, telemetry } from "./fixtures.mjs";

const contract = JSON.parse(readFileSync(new URL("../https-command-contract-v1.json", import.meta.url)));
const link = { boot_id: "bench-quota-boot", connection_id: "bench-quota-link" };
const auth = { ...link, device_id: deviceId, command_protocol_version: 1, device_token: fakeDeviceToken() };

for (const [normal, stops, spacing, limit, readinessReads = 0] of [[60, 2, 1300000, 35000], [180, 4, 450000, 45000], [180, 4, 450000, 45000, 2], [270, 4, 300000, 45000, 2]]) {
 test(`24h workload including retry, cache eviction, ${normal + stops} commands and 20s Browser refresh, ${readinessReads} readiness reads per click meets ${limit}`, () => {
  let elapsed = 0;
  const app = runtime({clock: () => when + elapsed});
  app.context.setupEEEM12();
  app.props.set("COMMAND_CONTROL_ENABLED", "true");
  let session_token, lastTelemetry, pollSeq = 0, commands = 0, warmPolls = 0, coldPolls = 0, activePolls = 0;
  const state = { ...contract.state };
  let nextPoll = 0;
  const poll = () => app.post({...auth, action: "device-command-poll", poll_seq: pollSeq++,
    timestamp_ms: when + elapsed, state});
  for (; elapsed < 86400000; elapsed += 1000) {
    if (elapsed % (7 * 3600000 + 50 * 60000) === 0) {
      if (session_token) assert.equal(app.post({action: "logout", session_token}).ok, true);
      session_token = app.login().session_token;
      assert.ok(session_token);
    }
    if (elapsed % 60000 === 0) {
      const seq = elapsed / 60000;
      const sample = telemetry(when + elapsed, {...state, boot_id: link.boot_id, seq});
      assert.equal(app.sensor(`sensor-${seq}`, sample).ok, true);
      lastTelemetry = sample;
    }
    if (elapsed % 600000 === 1000) {
      assert.equal(app.sensor(`sensor-${lastTelemetry.seq}`, lastTelemetry).ok, true);
    }
    if (elapsed % 720000 === 1000) {
      assert.equal(app.post({action: "device-alarm", device_token: auth.device_token,
        record_id: `alarm-${elapsed}`, data: {device_id: deviceId, boot_id: link.boot_id,
          timestamp_ms: when + elapsed, alarm_code: "LOW_DO", message: "Low DO", active: elapsed % 1440000 === 1000}}).ok, true);
    }
    if (elapsed % 20000 === 0) {
      if (elapsed % 2000000 === 0) app.context.clearBenchReadCachesEEEM12();
      assert.equal(app.post({action: "latest", session_token}).ok, true);
    }
    if (elapsed % 120000 === 0) {
      assert.equal(app.post({action: "history", session_token, seconds: 600}).ok, true);
      assert.equal(app.post({action: "alarms", session_token}).ok, true);
    }
    if (elapsed < nextPoll) continue;
    if (commands < normal + stops && elapsed >= 16000 + commands * spacing) {
      for (let i = 0; i < readinessReads; i++) assert.equal(app.post({action: "latest", session_token}).ok, true);
      const field = commands < normal ? "mode_auto" : "system_enabled";
      const value = field === "mode_auto" ? !state[field] : false;
      const request = {...link, device_id: deviceId, command_protocol_version: 1, session_token,
        action: "command-submit", command_id: (when + elapsed) + "-" + String(commands).padStart(32,"0"),
        field, value, expected: state[field]};
      const lock = app.context.LockService.getScriptLock();
      assert.ok(lock.tryLock());
      assert.equal(app.post(request).error, "BUSY");
      lock.releaseLock();
      assert.equal(app.post(request).command.status, "queued");
      for (let i=0; i<24; ++i) {
        assert.equal(app.post({action:"command-status", session_token, device_id:deviceId, command_protocol_version:1,
          command_id:request.command_id}).command.command_id, request.command_id);
      }
      assert.equal(poll().command.command_id, request.command_id);
      const delivery = poll();
      assert.equal(delivery.command.command_id, request.command_id);
      state[field] = value;
      const ack = {...auth, action: "device-command-ack", command_id: request.command_id,
        status: "applied", timestamp_ms: when+elapsed, executed_at_ms: when+elapsed, state};
      assert.equal(app.post(ack).status, "applied");
      assert.equal(app.post(ack).status, "applied");
      for (let i=0;i<2;++i) assert.equal(app.post({action:"latest",session_token}).ok,true);
      ++commands;
      nextPoll = elapsed + delivery.poll_after_ms;
    } else {
      const reply = poll();
      assert.equal(reply.command, null);
      if (reply.poll_after_ms === contract.timing_ms.poll_warm) ++warmPolls;
      else if (reply.poll_after_ms === contract.timing_ms.poll_active) ++activePolls;
      else { assert.equal(reply.poll_after_ms, contract.timing_ms.poll); ++coldPolls; }
      nextPoll = elapsed + reply.poll_after_ms;
    }
  }
  const properties = app.metrics.reads + app.metrics.writes;
  console.info("BENCH DAY", JSON.stringify({commands, readinessReads, warmPolls, coldPolls, activePolls, ...app.metrics, properties}));
  assert.equal(commands, normal + stops);
  assert.ok(activePolls > 0);
  assert.ok(warmPolls > coldPolls && coldPolls > 0);
  assert.ok(properties <= limit, `${properties} Properties operations`);
});
}

test("a depleted Properties quota fails command and telemetry closed then recovers without replay", () => {
  let now = when;
  const app = runtime({clock: () => now});
  app.context.setupEEEM12();
  app.props.set("COMMAND_CONTROL_ENABLED", "true");
  const {session_token} = app.login();
  const state = {...contract.state};
  let seq = 0;
  const poll = () => app.post({...auth, action:"device-command-poll", timestamp_ms:now, poll_seq:seq++, state});
  assert.equal(poll().ok, true);
  const submit = {action:"command-submit", device_id:deviceId, command_protocol_version:1, session_token, ...link,
    command_id:now+"-"+"b".repeat(32), field:"system_enabled", value:true, expected:false};
  assert.equal(app.post(submit).command.status, "queued");
  app.blockProperties(true);
  for (let i=0;i<4;++i) {
    assert.equal(poll().error, "QUOTA_EXHAUSTED");
    assert.equal(app.post({...submit, command_id:now+"-"+"c".repeat(32)}).error, "QUOTA_EXHAUSTED");
    assert.equal(app.sensor("exhausted", telemetry(now)).error, "QUOTA_EXHAUSTED");
    now += 120000;
  }
  app.blockProperties(false);
  assert.equal(poll().command, null);
  assert.equal(app.sheets.get("Sensor_History").rows.length, 1);
});
