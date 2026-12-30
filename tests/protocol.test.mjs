import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DeviceState, controlRejection, parseLatest, parseReading, sensors, staleAfterMs, offlineAfterMs } from "../src/protocol.ts";
import { deviceId, telemetry } from "./fixtures.mjs";

const when = 1796947200000;
const reading = telemetry(when);
const snapshot = (sample, serverTime = when, receivedAt = when) => ({ reading: sample, serverTime, receivedAt });

test("HTTPS fixture parses through the production telemetry and latest validators", () => {
  const fixture = JSON.parse(readFileSync(new URL("../https-contract-v1.json", import.meta.url), "utf8"));
  assert.deepEqual(parseReading(fixture.examples.telemetry.data, deviceId), fixture.examples.telemetry.data);
  assert.deepEqual(parseLatest(fixture.examples.latest, deviceId)?.reading, fixture.examples.telemetry.data);
});

test("invalid device, missing sensor, non-finite values, invalid switches and thresholds are rejected", () => {
  assert.equal(parseReading(reading, "other-device"), null);
  for (const name of sensors) {
    assert.equal(parseReading({ ...reading, [name]: undefined }, deviceId), null);
    assert.equal(parseReading({ ...reading, [name]: NaN }, deviceId), null);
    assert.equal(parseReading({ ...reading, [name]: null }, deviceId)?.[name], null);
  }
  for (const name of ["system_enabled", "motor_running", "valve_open", "mode_auto", "vfd_manual"]) {
    assert.equal(parseReading({ ...reading, [name]: 0 }, deviceId), null);
  }
  assert.equal(parseReading({ ...reading, freq_select: 55 }, deviceId), null);
  assert.equal(parseReading({ ...reading, seq: -1 }, deviceId), null);
  assert.equal(parseReading({ ...reading, do_min: 10 }, deviceId), null);
  assert.equal(parseReading({ ...reading, do_max: 21 }, deviceId), null);
});

test("browser validates configuration but defers all operational permissives to ESP32", () => {
  const valid = [
    ["system_enabled", true], ["system_enabled", false], ["mode_auto", true], ["mode_auto", false],
    ["vfd_manual", true], ["vfd_manual", false], ["freq_select", 50], ["freq_select", 60],
    ["do_min", 4.5], ["do_max", 8.5],
  ];
  for (const do_mg_l of [null, 2.5, 5, 9.5]) {
    for (const mode_auto of [true, false]) {
      for (const alarm_active of [true, false]) {
        const state = { ...telemetry(when, { do_mg_l, mode_auto }), alarm_active };
        for (const [field, value] of valid) {
          const expected = mode_auto && (field === "vfd_manual" || field === "freq_select") ? "MODE_REQUIRED" : null;
          assert.equal(controlRejection(field, value, state), expected);
        }
      }
    }
  }
  const state = { ...reading, alarm_active: true };
  assert.equal(controlRejection("freq_select", 55, state), "INVALID_VALUE");
  assert.equal(controlRejection("do_min", -1, state), "INVALID_VALUE");
  assert.equal(controlRejection("do_max", 21, state), "INVALID_VALUE");
  assert.equal(controlRejection("do_min", NaN, state), "INVALID_VALUE");
  assert.equal(controlRejection("do_min", 8, state), "THRESHOLD_CHANGED");
  assert.equal(controlRejection("do_max", 4, state), "THRESHOLD_CHANGED");
});

test("latest rejects malformed server times, mismatched empty readings and future time tampering", () => {
  assert.deepEqual(parseLatest({ server_time_ms: when, received_at_ms: null, reading: null }, deviceId),
    { serverTime: when, receivedAt: null, reading: null });
  assert.equal(parseLatest({ server_time_ms: when, received_at_ms: null, reading }, deviceId), null);
  assert.equal(parseLatest({ server_time_ms: when, received_at_ms: when + 5001, reading }, deviceId), null);
  assert.equal(parseLatest({ server_time_ms: when, received_at_ms: when,
    reading: { ...reading, timestamp_ms: when + 5001 } }, deviceId), null);
});

test("telemetry ages from live to stale to offline without showing a fabricated measurement", () => {
  const state = new DeviceState();
  assert.equal(state.view(0).status, "checking");
  assert.equal(state.accept(snapshot(reading), 0), true);
  assert.equal(state.view(staleAfterMs - 1).status, "live");
  assert.deepEqual(state.view(staleAfterMs), { status: "stale", reading: null });
  assert.deepEqual(state.view(offlineAfterMs), { status: "offline", reading: null });
});

test("same sample does not refresh last measurement or received time on reconnect", () => {
  const state = new DeviceState();
  assert.equal(state.accept(snapshot(reading), 0), true);
  state.disconnected();
  assert.equal(state.view(100).status, "offline");
  assert.equal(state.accept(snapshot(reading, when + offlineAfterMs, when), offlineAfterMs), false);
  assert.equal(state.view(offlineAfterMs).status, "offline");
  const next = telemetry(when + offlineAfterMs + 100, { seq: 2 });
  assert.equal(state.accept(snapshot(next, next.timestamp_ms, next.timestamp_ms), offlineAfterMs + 100), true);
  assert.deepEqual(state.view(offlineAfterMs + 100).reading, next);
});

test("old, future, out-of-order and previous-boot responses cannot replace a recent reading", () => {
  const state = new DeviceState();
  assert.equal(state.accept(snapshot(reading), 0), true);
  const next = telemetry(when + 500, { boot_id: "reboot", seq: 0 });
  assert.equal(state.accept(snapshot(next, when + 500, when + 500), 500), true);
  assert.equal(state.accept(snapshot(reading, when + 1000), 1000), false);
  assert.equal(state.accept(snapshot(telemetry(when + 501, { boot_id: "reboot", seq: 1 }), when + 499), 1000), false);
  assert.deepEqual(state.view(1000).reading, next);
});

test("failed first HTTPS request is offline and approved empty recovery displays unknown", () => {
  const state = new DeviceState();
  state.disconnected();
  assert.deepEqual(state.view(10), { status: "offline", reading: null });
  assert.equal(state.accept({ serverTime: when, receivedAt: null, reading: null }, 20), false);
  assert.deepEqual(state.view(20), { status: "checking", reading: null });
});

test("a newer ESP32 reading blocks a command based on an older Blynk setting", () => {
  const device = new DeviceState();
  const next = telemetry(when + 1000, { system_enabled: true, seq: 2 });
  const control = { boot_id: next.boot_id, connection_id: "link", seen_at_ms: when,
    valid_until_ms: when + 28000, state_at_ms: when, state: { ...reading, alarm_active: false } };
  const parse = (heartbeat) => parseLatest({ server_time_ms: when + 1000, received_at_ms: when + 1000,
    reading: next, control: heartbeat }, deviceId);
  device.accept(parse(control), 1000);
  assert.equal(device.settingConflict("system_enabled", device.controls(1000)), true);
  assert.equal(device.settingConflict("freq_select", device.controls(1000)), false);
  assert.equal(device.display(device.view(1000).reading).system_enabled, true);
  device.accept(parse({ ...control, state_at_ms: when + 1000, state: { ...next, alarm_active: false } }), 1000);
  assert.equal(device.controls(1000).state.system_enabled, true);
  assert.equal(device.controls(28000), null);
});

test("late latest responses leave fresh telemetry visible but do not authorize a near-expiry link", () => {
  const device = new DeviceState();
  const heartbeat = { boot_id: reading.boot_id, connection_id: "link", seen_at_ms: when - 24000,
    valid_until_ms: when + 4000, state_at_ms: when, state: { ...reading, alarm_active: false } };
  const latest = parseLatest({ server_time_ms: when, received_at_ms: when, reading, control: heartbeat }, deviceId);
  device.accept(latest, 3000, 3000);
  assert.equal(device.controls(3000), null);
  assert.equal(device.view(3000).status, "live");
  const renewed = { ...heartbeat, seen_at_ms: when, valid_until_ms: when + 28000 };
  device.accept(parseLatest({ server_time_ms: when, received_at_ms: when, reading, control: renewed }, deviceId),
    3200, 200);
  assert.equal(device.controls(3200).connection_id, "link");
});


test("late and regressing responses cannot revive an offline state or replace a newer heartbeat", () => {
  const device = new DeviceState();
  const control = { boot_id: reading.boot_id, connection_id: "race", seen_at_ms: when,
    valid_until_ms: when + 28000, state_at_ms: when, poll_seq: 4, state: { ...reading, alarm_active: false } };
  const initial = parseLatest({ server_time_ms: when, received_at_ms: when, reading, control }, deviceId);
  device.accept(initial, 0);
  const next = { ...initial, serverTime: when + 8000, control: { ...control, seen_at_ms: when + 8000,
    valid_until_ms: when + 36000, state_at_ms: when + 8000, poll_seq: 5 } };
  device.accept(next, 8000);
  assert.equal(device.isCurrent(next), true);
  device.disconnected();
  assert.equal(device.accept(initial, 8500), false);
  assert.equal(device.view(8500).status, "offline");
  const regressed = { ...initial, serverTime: when + 9000 };
  assert.equal(device.accept(regressed, 9000), false);
  assert.equal(device.isCurrent(regressed), false);
  assert.equal(device.view(9000).status, "offline");
  const recovered = { ...next, serverTime: when + 10000 };
  device.accept(recovered, 10000);
  assert.equal(device.controls(10000).poll_seq, 5);
});


test("V3 reported maximum gap preserves the exact 28s lease and latency safety margin", () => {
  const gap = 23725;
  const lease = { boot_id: reading.boot_id, connection_id: "v3-gap", seen_at_ms: when,
    valid_until_ms: when + 28000, state_at_ms: when, poll_seq: 173, state: { ...reading, alarm_active: false } };
  const snapshot = parseLatest({ server_time_ms: when + gap, received_at_ms: when, reading, control: lease }, deviceId);
  const device = new DeviceState();
  device.accept(snapshot, gap, 2774);
  assert.ok(device.controls(gap), "one millisecond before the safety cutoff");
  device.accept(snapshot, gap, 2775);
  assert.equal(device.controls(gap), null, "exactly at the safety cutoff");
  assert.equal(device.view(gap).status, "live", "telemetry and command readiness remain independent");
  const refreshed = parseLatest({ server_time_ms: when + gap, received_at_ms: when, reading,
    control: { ...lease, seen_at_ms: when + gap, valid_until_ms: when + gap + 28000,
      state_at_ms: when + gap, poll_seq: 174 } }, deviceId);
  device.accept(refreshed, gap + 100, 100);
  assert.equal(device.controls(gap + 100).poll_seq, 174);
  assert.equal(device.controls(gap + 100 + 28000), null);
});


test("fresh authenticated control heartbeat remains usable while sensor telemetry is stale or offline", () => {
  for (const age of [staleAfterMs + 1000, offlineAfterMs + 1000]) {
    const device = new DeviceState();
    const time = when + age;
    const control = { boot_id: reading.boot_id, connection_id: "sensor-history-late", seen_at_ms: time,
      valid_until_ms: time + 28000, state_at_ms: time, poll_seq: 9,
      state: { ...reading, mode_auto: false, alarm_active: true } };
    const latest = parseLatest({ server_time_ms: time, received_at_ms: when, reading, control }, deviceId);
    device.accept(latest, age, 100);
    assert.equal(device.view(age).reading, null, "stale sensor readings must remain hidden");
    assert.equal(device.controls(age)?.connection_id, control.connection_id);
    const shown = device.display(device.view(age).reading, age);
    assert.equal(shown.boot_id, reading.boot_id);
    assert.equal(shown.mode_auto, false);
    assert.equal(shown.do_mg_l, undefined, "control feedback must not invent sensor readings");
    assert.equal(device.controls(age + 28000), null, "heartbeat expiry is unchanged");
    assert.equal(device.display(device.view(age + 28000).reading, age + 28000), null);
  }
});


test("independent heartbeat preserves boot identity, connection validation and actual network loss", () => {
  const time = when + offlineAfterMs + 1000;
  const device = new DeviceState();
  const control = { boot_id: reading.boot_id, connection_id: "current-link", seen_at_ms: time,
    valid_until_ms: time + 28000, state_at_ms: time, poll_seq: 9,
    state: { ...reading, mode_auto: false, alarm_active: true } };
  for (const invalid of [{ ...control, boot_id: "" }, { ...control, connection_id: "" },
    { ...control, valid_until_ms: time + 28001 }]) {
    const latest = parseLatest({ server_time_ms: time, received_at_ms: when, reading, control: invalid }, deviceId);
    assert.equal(latest.control, undefined);
    device.accept(latest, 0);
    assert.equal(device.controls(0), null);
    assert.equal(device.display(null, 0), null);
  }
  const valid = parseLatest({ server_time_ms: time, received_at_ms: when, reading, control }, deviceId);
  device.accept(valid, 1);
  assert.ok(device.controls(1));
  device.disconnected();
  assert.equal(device.controls(1), null);
  assert.equal(device.display(null, 1), null);
});

test("current heartbeat supports absent and previous-boot telemetry without mixing state", () => {
  for (const sample of [{ reading: null, received_at_ms: null }, { reading, received_at_ms: when }]) {
    const device = new DeviceState();
    const time = when + 1000;
    const control = { boot_id: "new-boot", connection_id: "new-link", seen_at_ms: time,
      valid_until_ms: time + 28000, state_at_ms: time, poll_seq: 1,
      state: { ...reading, mode_auto: false, alarm_active: true } };
    const latest = parseLatest({ server_time_ms: time, ...sample, control }, deviceId);
    device.accept(latest, 0);
    assert.equal(device.controls(0).boot_id, "new-boot");
    assert.equal(device.view(0).reading, null);
    assert.equal(device.display(null, 0).boot_id, "new-boot");
    assert.equal(device.settingConflict("mode_auto", device.controls(0)), false);
    assert.equal(device.controls(28000), null);
  }
});

test("invalid sensor payloads and reordered telemetry cannot invalidate an authenticated current heartbeat", () => {
  const time = when + 1000;
  const control = { boot_id: reading.boot_id, connection_id: "current-link", seen_at_ms: time,
    valid_until_ms: time + 28000, state_at_ms: time, poll_seq: 10,
    state: { ...reading, alarm_active: true } };
  for (const field of ["do_mg_l", "ph", "temperature_c", "pressure_bar", "voltage_v", "current_a",
    "power_w", "energy_kwh", "line_frequency_hz", "power_factor"]) {
    const latest = parseLatest({ server_time_ms: time, received_at_ms: when,
      reading: { ...reading, [field]: "invalid" }, control }, deviceId);
    assert.equal(latest.reading, null);
    assert.equal(latest.control.boot_id, reading.boot_id);
  }
  assert.equal(parseLatest({ server_time_ms: time, received_at_ms: when,
    reading: { ...reading, device_id: "other-device" }, control }, deviceId), null);
  const device = new DeviceState();
  device.accept(parseLatest({ server_time_ms: when, received_at_ms: when, reading }, deviceId), 0);
  const latest = parseLatest({ server_time_ms: time, received_at_ms: when,
    reading: { ...reading, timestamp_ms: when - 100 }, control }, deviceId);
  device.accept(latest, 1000);
  assert.equal(device.view(1000).reading, null);
  assert.equal(device.controls(1000).poll_seq, 10);
  assert.equal(device.settingConflict("mode_auto", device.controls(1000)), false);
});
