import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runtime, when } from "./apps-script-runtime.mjs";
import { deviceId, fakeDeviceToken, telemetry } from "./fixtures.mjs";

const contract = JSON.parse(readFileSync(new URL("../https-command-contract-v1.json", import.meta.url), "utf8"));
const identity = { device_id: deviceId, command_protocol_version: 1 };
const link = { boot_id: "boot-a", connection_id: "link-a" };

function scenario() {
  let now = when;
  const app = runtime({ clock: () => now });
  const token = app.login().session_token;
  let seq = 0;
  let nonce = 0;
  const state = { ...contract.state };
  const advance = (ms) => { now += ms; };
  const enable = () => app.props.set("COMMAND_CONTROL_ENABLED", "true");
  const send = (action, fields) => app.post({ ...identity, action, ...fields });
  const poll = (fields = {}) => send("device-command-poll", {
    ...link, device_token: fakeDeviceToken(), timestamp_ms: now, poll_seq: seq++, state, ...fields,
  });
  const status = (id, session_token = token) => send("command-status", { session_token, command_id: id }).command;
  const request = (field = "system_enabled", value = true) => ({
    ...link, session_token: token, command_id: `${now}-${String(++nonce).padStart(32, "0")}`,
    field, value, expected: state[field],
  });
  const submit = (fields = request()) => send("command-submit", fields);
  const ack = (cmd, fields = {}) => send("device-command-ack", {
    ...link, device_token: fakeDeviceToken(), command_id: cmd.command_id,
    timestamp_ms: now, executed_at_ms: now, status: "applied", state, ...fields,
  });
  return { app, state, enable, advance, request, submit, poll, status, ack, send, token };
}

test("command API authenticates both principals and requires server opt-in and a fresh control loop", () => {
  const { enable, poll, submit, request, send } = scenario();
  assert.equal(poll().error, "CONTROL_DISABLED");
  assert.equal(submit().error, "CONTROL_DISABLED");
  enable();
  assert.equal(submit().error, "DEVICE_OFFLINE");
  assert.equal(poll({ device_token: "wrong" }).error, "AUTH_INVALID");
  assert.equal(poll({ command_protocol_version: 2 }).error, "BAD_COMMAND");
  assert.equal(poll({ device_id: "other" }).error, "BAD_COMMAND");
  assert.equal(poll().ok, true);
  assert.equal(submit({ ...request(), session_token: fakeDeviceToken() }).error, "SESSION_INVALID");
  assert.equal(submit({ ...request(), command_id: "bad" }).error, "BAD_COMMAND_ID");
  assert.equal(submit({ ...request(), field: "motor_running" }).error, "BAD_COMMAND");
  assert.equal(submit({ ...request(), value: "true" }).error, "BAD_COMMAND");
  assert.equal(submit(request("freq_select", 45)).error, "BAD_COMMAND");
  assert.equal(submit(request("do_min", 8)).error, "BAD_COMMAND");
  assert.equal(submit(request("do_max", 20.001)).error, "BAD_COMMAND");
  assert.equal(submit({ ...request(), expected: true }).error, "STATE_CHANGED");
  assert.equal(send("device-command-ack", { session_token: request().session_token }).error, "AUTH_INVALID");
  assert.equal(submit().command.status, "queued");
});

test("all six settings retain their ID and original deadline on redelivery and require authoritative ACK", () => {
  const { app, state, enable, poll, advance, request, submit, ack, status } = scenario();
  enable();
  assert.equal(poll().command, null);
  const changed = { system_enabled: true, mode_auto: false, vfd_manual: true, freq_select: 60, do_min: 4.1, do_max: 8.1 };
  const fields = Object.keys(changed);
  const pairs = [...Object.entries(changed), ...fields.map((field) => [field, contract.state[field]])];
  for (const [field, value] of pairs) {
    const entry = request(field, value);
    assert.ok(Object.hasOwn(contract.fields, field));
    assert.equal(submit(entry).command.status, "queued");
    assert.equal(submit(entry).command.status, "queued");
    const duplicate = request(field, value);
    assert.equal(submit(duplicate).command.duplicate_of, entry.command_id);
    assert.equal(status(duplicate.command_id).duplicate_of, entry.command_id);
    const command = poll().command;
    assert.equal(command.command_id, entry.command_id);
    assert.equal(command.expected, state[field]);
    assert.equal(status(entry.command_id).status, "dispatched");
    assert.deepEqual(poll().command, command);
    assert.equal(ack(command).error, "BAD_ACK");
    state[field] = value;
    assert.equal(ack(command).status, "applied");
    assert.equal(ack(command).status, "applied");
    assert.equal(ack(command, { status: "rejected", reason: "ALARM_ACTIVE" }).error, "COMMAND_CONFLICT");
    const confirmed = status(entry.command_id);
    assert.equal(confirmed.status, "applied");
    assert.equal(confirmed.readback.field, field);
    assert.equal(confirmed.readback.value, value);
    assert.equal(confirmed.readback.boot_id, link.boot_id);
    assert.equal(confirmed.readback.connection_id, link.connection_id);
    assert.equal(submit({ ...entry, connection_id: "other" }).error, "COMMAND_CONFLICT");
    advance(100);
  }
  const anotherUser = app.login().session_token;
  const ledger = JSON.parse(app.props.get("EEEM12_COMMANDS_V1"));
  assert.equal(status(app.context.unpackCommand_(ledger.items[0], ledger).command_id, anotherUser), null);
  assert.equal(app.metrics.sheetOpens, 0);
});

test("measured safety and legacy controller rejection reasons pass through unchanged and STOP remains deliverable", () => {
  const { state, enable, advance, request, submit, poll, status, ack } = scenario();
  enable();
  state.alarm_active = true;
  assert.equal(poll().ok, true);
  const reasons = ["DO_SAFETY_LOW", "PRESSURE_LOW", "PRESSURE_HIGH", "SENSOR_DISCONNECTED", "PZEM_ERROR",
    "VFD_ERROR", "WIFI_DISCONNECTED", "SENSOR_NOT_READY", "POWER_NOT_READY"];
  for (const reason of reasons) {
    assert.ok(contract.rejected_ack_reasons.includes(reason));
    const entry = request();
    assert.equal(submit(entry).command.status, "queued");
    const command = poll().command;
    assert.equal(command.command_id, entry.command_id);
    assert.equal(ack(command, { status: "rejected", reason: "UNRECOGNIZED_FAULT" }).error, "BAD_ACK");
    assert.equal(ack(command, { status: "rejected", reason }).status, "rejected");
    assert.equal(ack(command, { status: "rejected", reason }).status, "rejected");
    const rejected = status(entry.command_id);
    assert.equal(rejected.reason, reason);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.readback, undefined);
    assert.equal(state.system_enabled, false);
    assert.equal(poll().command, null);
    advance(100);
  }
  state.system_enabled = true;
  assert.equal(poll().ok, true);
  const stop = request("system_enabled", false);
  assert.equal(submit(stop).command.status, "queued");
  const command = poll().command;
  assert.equal(command.command_id, stop.command_id);
  state.system_enabled = false;
  assert.equal(ack(command).status, "applied");
  assert.equal(status(stop.command_id).readback.value, false);
});

test("a lost redirect can recover on the same link before execution expires, without extending the deadline", () => {
  const { enable, advance, poll, request, submit, status } = scenario();
  enable();
  poll();
  const entry = request();
  submit(entry);
  const first = poll().command;
  advance(1500);
  assert.deepEqual(poll().command, first);
  advance(contract.timing_ms.execution_max - 1500);
  assert.equal(poll().command, null);
  assert.equal(status(entry.command_id).status, "dispatched");
});

test("an ACK after a presence lapse records an earlier decision without reviving controls", () => {
  const { app, enable, poll, submit, advance, state, ack } = scenario();
  enable();
  poll();
  submit();
  const command = poll().command;
  const at = command.execute_before_ms - 1;
  state.system_enabled = true;
  advance(contract.timing_ms.presence + 1);
  assert.equal(ack(command, { executed_at_ms: at, timestamp_ms: at }).status, "applied");
  assert.equal(ack(command, { executed_at_ms: at, timestamp_ms: at }).status, "applied");
  assert.equal(app.context.commandPresence_(when + contract.timing_ms.presence + 1), null);
});

test("command ledger bounds normal daily acceptance and reserves STOP after the allowance", () => {
  const { app, enable, advance, poll, request, state, submit, ack } = scenario();
  enable(); poll();
  let first;
  for (let i = 0; i < 270; i++) {
    const entry = request("mode_auto", !state.mode_auto);
    first ??= entry;
    assert.equal(submit(entry).command.status, "queued");
    const command = poll().command;
    state.mode_auto = command.value;
    assert.equal(ack(command).status, "applied");
    assert.ok(app.props.get("EEEM12_COMMANDS_V1").length < 9000);
    advance(30000); poll();
  }
  assert.equal(submit(first).error, "BAD_COMMAND_ID");
  assert.equal(submit(request("mode_auto", !state.mode_auto)).error, "COMMAND_LIMIT");
  for (let i = 0; i < 5; i++) {
    const entry = request("system_enabled", false);
    const stop = submit(entry).command;
    assert.equal(stop.status, "queued");
    const command = poll().command;
    assert.equal(command.command_id, stop.command_id);
    state.system_enabled = false;
    assert.equal(ack(command).status, "applied");
    assert.equal(submit(entry).command.status, "applied");
    advance(30000); poll();
  }
  assert.equal(JSON.parse(app.props.get("EEEM12_COMMANDS_V1")).count, 270);
  assert.equal(submit(request("mode_auto", !state.mode_auto)).error, "COMMAND_LIMIT");
});

test("sustained commands reclaim only expired replay records within the property budget", () => {
  const { app, enable, advance, poll, request, state, submit, ack } = scenario();
  enable(); poll();
  let first;
  for (let i = 0; i < 30; i++) {
    const entry = request("mode_auto", !state.mode_auto);
    first ??= entry;
    assert.equal(submit(entry).command?.status, "queued");
    const command = poll().command;
    state.mode_auto = command.value;
    assert.equal(ack(command).status, "applied");
    assert.ok(app.props.get("EEEM12_COMMANDS_V1").length < 9000);
    assert.equal(submit(entry).command.status, "applied");
    advance(15000); poll();
  }
  assert.equal(submit(first).error, "BAD_COMMAND_ID");
  state.system_enabled = true; poll();
  const stop = request("system_enabled", false);
  assert.equal(submit(stop).command.status, "queued");
  const command = poll().command;
  state.system_enabled = false;
  assert.equal(ack(command).status, "applied");
  assert.equal(submit(stop).command.status, "applied");
});

test("Offline, reboot, reconnection and revoked sessions discard queued commands", () => {
  const cases = [
    { wait: contract.timing_ms.presence + 1, fields: {} },
    { wait: 1, fields: { boot_id: "boot-b" } },
    { wait: 1, fields: { connection_id: "link-b" } },
    { wait: 1, fields: {}, logout: true },
  ];
  for (const { wait, fields, logout } of cases) {
    const { app, enable, advance, poll, request, submit, status, token } = scenario();
    enable();
    poll();
    advance(10000);
    const entry = request();
    assert.equal(submit(entry).command.status, "queued");
    if (logout) app.post({ action: "logout", session_token: token });
    // Online gap is measured from the last accepted poll, including the initial 10 seconds.
    advance(wait > 10000 ? wait - 10000 : wait);
    const reconnect = poll(fields);
    assert.equal(reconnect.command, null);
    if (!logout) assert.equal(status(entry.command_id).status, "cancelled");
    else assert.equal(app.context.commandItems_(app.context.PropertiesService.getScriptProperties()).items[0].reason, "SESSION_REVOKED");
  }
});

test("expiration, rejected ACK, late ACK and stale state are never reported as applied", () => {
  const { state, enable, advance, poll, request, submit, ack, status } = scenario();
  enable();
  poll();
  const expired = request();
  submit(expired);
  advance(contract.timing_ms.queue);
  assert.equal(poll().command, null);
  assert.equal(status(expired.command_id).status, "expired");
  const stale = request();
  submit(stale);
  state.system_enabled = true;
  assert.equal(poll().command, null);
  assert.equal(status(stale.command_id).reason, "STATE_CHANGED");
  const denied = request("system_enabled", false);
  submit(denied);
  const denyCommand = poll().command;
  assert.equal(ack(denyCommand, { status: "rejected", reason: "unrecognized" }).error, "BAD_ACK");
  assert.equal(ack(denyCommand, { status: "rejected", reason: "EEPROM_FAILURE" }).status, "rejected");
  assert.equal(status(denyCommand.command_id).reason, "EEPROM_FAILURE");
  assert.equal(status(denyCommand.command_id).readback, undefined);
  const late = request("system_enabled", false);
  submit(late);
  const lateCommand = poll().command;
  const duplicatePoll = poll({ poll_seq: 0 });
  assert.equal(duplicatePoll.error, "BAD_CONTROL_LINK");
  assert.equal(ack(lateCommand, { boot_id: "boot-b" }).error, "COMMAND_NOT_FOUND");
  advance(contract.timing_ms.execution_max);
  state.system_enabled = false;
  assert.equal(ack(lateCommand).error, "COMMAND_EXPIRED");
  advance(contract.timing_ms.queue + contract.timing_ms.ack_grace_after_expiry);
  assert.equal(status(late.command_id).status, "timed_out");
  assert.equal(ack(lateCommand).error, "COMMAND_EXPIRED");
});

test("24 hours of idle polls chooses 8s only after a warm idle check and falls back to 12s", () => {
  const { app, enable, advance, poll } = scenario();
  enable();
  const before = { ...app.metrics };
  let time = 0, warm = 0, fallback = 0;
  while (time < 86400000) {
    const reply = poll();
    assert.equal(reply.command, null);
    const ms = reply.poll_after_ms;
    if (ms === contract.timing_ms.poll_warm) warm++;
    else { assert.equal(ms, contract.timing_ms.poll); fallback++; }
    advance(ms);
    time += ms;
  }
  assert.ok(warm > fallback && fallback > 0);
  assert.equal(app.metrics.reads - before.reads, 2 * warm + 3 * fallback);
  assert.equal(app.metrics.writes - before.writes, 0);
  assert.equal(app.metrics.sheetOpens - before.sheetOpens, 0);
});

test("authenticated STOP supersedes pending and dispatched commands, and fences delayed START", () => {
  for (const alreadyDispatched of [false, true]) {
    const { enable, poll, advance, request, submit, status, state, ack } = scenario();
    enable();
    assert.equal(poll().poll_after_ms, 12000);
    assert.equal(poll().poll_after_ms, 8000);
    const start = request();
    assert.equal(submit(start).command.status, "queued");
    const previous = alreadyDispatched ? poll().command : null;
    advance(50);
    const stop = request("system_enabled", false);
    assert.equal(submit({ ...stop, session_token: fakeDeviceToken() }).error, "SESSION_INVALID");
    assert.equal(submit(stop).command.status, "queued");
    assert.equal(status(start.command_id).reason, "STOP_PRIORITY");
    if (previous) assert.equal(ack(previous).error, "COMMAND_EXPIRED");
    state.system_enabled = true; // START could already have changed the device before STOP arrived.
    const delivered = poll().command;
    assert.equal(delivered.command_id, stop.command_id);
    assert.equal(delivered.expected, false);
    state.system_enabled = false;
    assert.equal(ack(delivered).status, "applied");
    assert.equal(submit({ ...request(), command_id: `${when + 1}-0000000000000000000000000000abcd` }).error, "STOP_PRIORITY");
    assert.equal(submit(start).command.status, "cancelled");
  }
  const { app, enable, poll, advance, request, submit, status, state, ack } = scenario();
  enable();
  poll();
  for (let i = 0; i < 11; i++) {
    assert.equal(submit(request("mode_auto", !state.mode_auto)).command.status, "queued");
    const command = poll().command;
    state.mode_auto = command.value;
    assert.equal(ack(command).status, "applied");
    advance(100);
  }
  const queued = submit(request()).command;
  advance(100);
  const stop = submit(request("system_enabled", false)).command;
  assert.equal(status(queued.command_id).reason, "STOP_PRIORITY");
  assert.equal(poll().command.command_id, stop.command_id);
  assert.ok(Buffer.byteLength(app.props.get("EEEM12_COMMANDS_V1")) < 9 * 1024);
});

test("lock contention returns explicit BUSY without mutation; retry keeps original ID and deadline", () => {
  const {app, enable, poll, request, submit, advance, status, send, token} = scenario();
  enable();
  assert.ok(poll().ok);
  const entry = request("mode_auto", false);
  const lock = app.context.LockService.getScriptLock();
  assert.ok(lock.tryLock());
  assert.equal(submit(entry).error, "BUSY");
  assert.equal(poll().error, "BUSY");
  lock.releaseLock();
  advance(1000);
  const accepted = submit(entry).command;
  assert.equal(accepted.command_id, entry.command_id);
  assert.equal(accepted.expires_at_ms, Number(entry.command_id.slice(0,13)) + contract.timing_ms.queue);
  assert.deepEqual(submit(entry).command, accepted);
  assert.ok(lock.tryLock());
  assert.equal(status(entry.command_id).status, "queued");
  assert.equal(send("command-status", {session_token: "invalid", command_id: entry.command_id}).error, "SESSION_INVALID");
  lock.releaseLock();
  assert.equal(poll().command.command_id, entry.command_id);
});

test("an old never-accepted request cannot get a fresh deadline after BUSY", () => {
  const {enable, poll, request, submit, advance} = scenario();
  enable();
  poll();
  const entry = request("mode_auto", false);
  advance(contract.timing_ms.queue);
  poll();
  assert.equal(submit(entry).error, "BAD_COMMAND_ID");
  assert.equal(poll().command, null);
});


test("STOP retains priority when a burst fills the command journal without replaying retired IDs", () => {
  const {app, enable, advance, poll, request, state, submit, ack} = scenario();
  enable(); poll();
  let first;
  for (let i=0;i<50;i++) {
    const stop=request("system_enabled",false);
    first ??= stop;
    assert.equal(submit(stop).command?.status,"queued");
    const command=poll().command;
    assert.equal(command.command_id,stop.command_id);
    state.system_enabled=false;
    assert.equal(ack(command).status,"applied");
    assert.ok(app.props.get("EEEM12_COMMANDS_V1").length<9000);
    advance(100);poll();
  }
  const ledger=JSON.parse(app.props.get("EEEM12_COMMANDS_V1"));
  assert.ok(ledger.retired_stop_ids.includes(first.command_id) ||
    Number(first.command_id.slice(0,13)) <= ledger.retired_stop_before_ms);
  assert.equal(submit(first).error,"STOP_PRIORITY");
  assert.equal(poll().command,null);
  assert.equal(ledger.count,0);
});

test("authenticated control presence does not require sensor telemetry or a matching history boot", () => {
  const { app, enable, poll, request, submit, token, advance } = scenario();
  app.context.setupEEEM12();
  enable();
  assert.equal(poll({ state: { ...contract.state, alarm_active: true } }).ok, true);
  const latest = () => app.post({ action: "latest", session_token: token });
  assert.equal(latest().reading, null);
  assert.equal(latest().control.boot_id, link.boot_id);
  assert.equal(app.sensor("old-sensors", telemetry(when, { boot_id: "old-boot" })).ok, true);
  assert.equal(latest().reading, null, "previous-boot sensor readings are hidden");
  assert.equal(latest().control.boot_id, link.boot_id);
  assert.equal(submit({ ...request(), boot_id: "old-boot" }).error, "DEVICE_OFFLINE");
  assert.equal(submit({ ...request(), connection_id: "old-link" }).error, "DEVICE_OFFLINE");
  assert.equal(submit().command.status, "queued");
  assert.equal(app.post({ action: "latest" }).error, "SESSION_INVALID");
  advance(28000);
  assert.equal(latest().control, undefined);
});

for (const interval of [100, 250, 500, 1000]) {
  test(`command stress ${interval}ms, 1000 submissions under simultaneous monitoring alarm`, () => {
    const { app, state, enable, advance, request, submit, poll, status, ack } = scenario();
    enable();
    state.alarm_active = true;
    assert.equal(poll().ok, true);
    const counts = {};
    const accepted = new Map();
    const aliases = new Map();
    let nextPoll = 12000;
    let applied = 0;
    let cancelled = 0;
    let expired = 0;
    for (let i = 1; i <= 1000; i++) {
      advance(interval);
      const stop = i % 20 === 10;
      const field = stop || i % 20 === 1 ? "system_enabled" : "do_min";
      const value = stop ? false : field === "system_enabled" ? true : 5.5;
      const entry = request(field, value);
      const result = submit(entry);
      const outcome = result.ok ? result.command.duplicate_of ? "duplicate" : "queued" : result.error;
      counts[outcome] = (counts[outcome] || 0) + 1;
      assert.ok(["queued", "duplicate", "COMMAND_BUSY", "COMMAND_LIMIT", "STOP_PRIORITY"].includes(outcome), outcome);
      if (outcome === "queued") accepted.set(entry.command_id, entry);
      if (outcome === "duplicate") aliases.set(entry.command_id, result.command.duplicate_of);
      if (stop && !result.ok) assert.ok(["COMMAND_BUSY", "COMMAND_LIMIT"].includes(result.error));
      if (i * interval >= nextPoll) {
        const response = poll();
        assert.equal(response.ok, true);
        nextPoll += 12000;
        if (response.command) {
          const command = response.command;
          state[command.field] = command.value;
          const result = ack(command);
          assert.equal(result.status, "applied");
        }
      }
      for (const [id, original] of aliases) {
        const result = status(id);
        assert.ok(result, "duplicate result disappeared");
        assert.equal(result.duplicate_of, original);
        if (["applied","rejected","cancelled","expired","timed_out"].includes(result.status)) aliases.delete(id);
      }
      for (const [id] of accepted) {
        const result = status(id);
        assert.ok(result, "accepted command disappeared before a terminal outcome");
        if (result.status === "applied") { applied++; accepted.delete(id); }
        else if (result.status === "cancelled") {
          assert.ok(["STOP_PRIORITY", "SUPERSEDED"].includes(result.reason));
          cancelled++; accepted.delete(id);
        } else if (["expired", "timed_out"].includes(result.status)) {
          expired++; accepted.delete(id);
        } else assert.ok(["queued", "dispatched"].includes(result.status), result.status);
      }
    }
    advance(40000);
    assert.equal(poll().ok, true);
    for (const [id] of accepted) {
      assert.ok(["expired", "timed_out"].includes(status(id).status));
      expired++;
    }
    assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 1000);
    assert.equal(counts.queued, applied + cancelled + expired);
    assert.ok(applied > 0 && cancelled > 0 && counts.duplicate > 0);
    const ledger = JSON.parse(app.props.get("EEEM12_COMMANDS_V1"));
    assert.ok(ledger.items.length <= 65);
    assert.ok(Buffer.byteLength(JSON.stringify(ledger)) < 9000);
    console.info(`API STRESS ${interval}ms submissions=1000 ${JSON.stringify(counts)} applied=${applied} cancelled=${cancelled} expired=${expired}`);
  });
}

test("queued configuration replacement cancels only the older unexecuted setting and retains replay identity", () => {
  const {enable,poll,request,submit,status,advance,state,ack}=scenario();
  enable(); poll();
  const first=request("do_min",4.5); assert.equal(submit(first).command.status,"queued");
  advance(1);
  const second=request("do_min",5); assert.equal(submit(second).command.status,"queued");
  assert.equal(status(first.command_id).reason,"SUPERSEDED");
  assert.equal(submit(first).command.status,"cancelled");
  const delivered=poll().command; assert.equal(delivered.command_id,second.command_id);
  const next = request("do_min",5.5);
  assert.equal(submit(next).command.status,"queued");
  state.do_min=5; assert.equal(ack(delivered).status,"applied");
});

test("compact ledger supports more than twelve consecutive commands without sacrificing replay checks", () => {
  const {app,enable,poll,request,submit,ack,state,status,advance}=scenario();
  enable(); poll();
  const entries=[];
  for(let i=0;i<18;i++){
    const entry=request("freq_select",state.freq_select===50?60:50);
    assert.equal(submit(entry).command?.status,"queued");
    const cmd=poll().command; state.freq_select=cmd.value;
    assert.equal(ack(cmd).status,"applied"); entries.push(entry); advance(1);
  }
  assert.equal(status(entries[0].command_id).status,"applied");
  assert.equal(submit(entries[0]).command.status,"applied");
  assert.ok(app.props.get("EEEM12_COMMANDS_V1").length<9000);
});

test("independent queued commands proceed after an execution lease without inventing an ACK", () => {
  const {enable,poll,request,submit,status,advance,state,ack}=scenario();
  enable(); poll();
  const first=request("freq_select",60);
  assert.equal(submit(first).command.status,"queued");
  const delivered=poll().command;
  state.freq_select=60;
  const at=when;
  advance(1);
  poll(); // reports the setting but does not prove who applied it
  assert.equal(status(first.command_id).status,"dispatched");
  const next=request("do_min",5);
  assert.equal(submit(next).command.status,"queued");
  assert.equal(poll().command,null,"previous execution lease is still live");
  advance(8000);
  const nextDelivery=poll().command;
  assert.equal(nextDelivery.command_id,next.command_id);
  state.do_min=5;
  assert.equal(ack(nextDelivery).status,"applied");
  assert.equal(ack(delivered,{executed_at_ms:at,timestamp_ms:at,state:{...state,do_min:4}}).status,"applied");
  assert.equal(status(first.command_id).status,"applied");
  assert.equal(status(next.command_id).status,"applied");
});

test("duplicates retain exact ID, original deadline, authentication and replay fences after cache loss", () => {
  const {app,enable,poll,request,submit,status,advance,state,ack}=scenario();
  enable(); poll();
  const first=request("freq_select",60);
  const queued=submit(first).command;
  advance(1000);
  const duplicate=request("freq_select",60);
  const resolved=submit(duplicate).command;
  assert.equal(resolved.command_id,duplicate.command_id);
  assert.equal(resolved.duplicate_of,first.command_id);
  assert.equal(resolved.expires_at_ms,queued.expires_at_ms);
  const another=app.login().session_token;
  assert.equal(status(duplicate.command_id,another),null);
  assert.equal(submit({...duplicate,session_token:another}).error,"COMMAND_CONFLICT");
  const bucket=app.context.commandAliasBucket_(app.context.PropertiesService.getScriptProperties(),duplicate.command_id);
  app.context.CacheService.getScriptCache().remove(bucket.key);
  assert.equal(submit(duplicate).command.duplicate_of,first.command_id);
  assert.equal(submit({...duplicate,value:50}).error,"COMMAND_CONFLICT");
  const delivery=poll().command;
  assert.equal(delivery.command_id,first.command_id);
  state.freq_select=60;
  assert.equal(ack(delivery).status,"applied");
  assert.equal(status(duplicate.command_id).status,"applied");
  assert.equal(poll().command,null);
  assert.equal(app.context.commandItems_(app.context.PropertiesService.getScriptProperties()).count,1);
});

test("STOP cancels all queued and dispatched START and setting intents, including aliases", () => {
  const {enable,poll,request,submit,status,advance,state,ack}=scenario();
  enable(); poll();
  const start=request();
  assert.equal(submit(start).command.status,"queued");
  const delivered=poll().command;
  advance(1);
  const duplicate=request();
  assert.equal(submit(duplicate).command.duplicate_of,start.command_id);
  const mode=request("mode_auto",false);
  assert.equal(submit(mode).command.status,"queued");
  const freq=request("freq_select",60);
  assert.equal(submit(freq).command.status,"queued");
  advance(1);
  const stop=request("system_enabled",false);
  assert.equal(submit(stop).command.status,"queued");
  for(const entry of [start,duplicate,mode,freq]) {
    assert.equal(status(entry.command_id).status,"cancelled");
    assert.equal(status(entry.command_id).reason,"STOP_PRIORITY");
    assert.equal(submit(entry).command.status,"cancelled");
  }
  state.system_enabled=true;
  assert.equal(ack(delivered).error,"COMMAND_EXPIRED");
  const deliveredStop=poll().command;
  assert.equal(deliveredStop.command_id,stop.command_id);
  state.system_enabled=false;
  assert.equal(ack(deliveredStop).status,"applied");
  advance(10000);
  assert.equal(poll().command,null);
  assert.equal(submit(start).command.status,"cancelled");
});

test("a delayed older unsent configuration intent cannot supersede a newer applied setting", () => {
  const {enable,poll,request,submit,advance,state,ack}=scenario();
  enable(); poll();
  const old=request("do_min",4.5);
  advance(100);
  const newer=request("do_min",5);
  assert.equal(submit(newer).command.status,"queued");
  const delivery=poll().command;
  state.do_min=5;
  assert.equal(ack(delivery).status,"applied");
  assert.equal(submit({...old,expected:5}).error,"STATE_CHANGED");
  assert.equal(poll().command,null);
});

test("independent settings from the same owner queue, another owner cannot interleave an executable intent", () => {
  const {app,enable,poll,request,submit,advance}=scenario();
  enable(); poll();
  const primary = request("do_min",5);
  assert.equal(submit(primary).command.status,"queued");
  const another = app.login().session_token;
  const otherMode = {...request("mode_auto",false),session_token:another};
  assert.equal(submit(otherMode).error,"COMMAND_BUSY");
  assert.equal(submit(request("freq_select",60)).command.status,"queued");
  advance(1);
  assert.equal(submit({...request("system_enabled",false),session_token:another}).command.status,"queued");
});

test("status snapshot reduces Properties reads without bypassing logout, STOP, expiry, or ACK", () => {
  const {app,enable,poll,request,submit,status,advance,state,ack,token}=scenario();
  enable(); poll();
  const entry=request("do_min",5);
  assert.equal(submit(entry).command.status,"queued");
  const before=app.metrics.reads;
  for(let i=0;i<24;i++) assert.equal(status(entry.command_id).status,"queued");
  assert.equal(app.metrics.reads-before,24,"each status still authenticates the session");
  const delivered=poll().command;
  assert.equal(status(entry.command_id).status,"dispatched");
  state.do_min=5;
  assert.equal(ack(delivered).status,"applied");
  assert.equal(status(entry.command_id).status,"applied");
  app.context.CacheService.getScriptCache().remove("eeem12-command-status-ledger-rollback-guard-v1");
  assert.equal(status(entry.command_id).status,"applied");
  advance(1);
  const start=request();
  assert.equal(submit(start).command.status,"queued");
  advance(1);
  const stop=request("system_enabled",false);
  assert.equal(submit(stop).command.status,"queued");
  assert.equal(status(start.command_id).status,"cancelled");
  advance(25000);
  assert.equal(status(stop.command_id).status,"expired");
  assert.equal(app.post({action:"logout",session_token:token}).ok,true);
  assert.equal(app.post({...identity,action:"command-status",session_token:token,command_id:entry.command_id}).error,"SESSION_INVALID");
});
