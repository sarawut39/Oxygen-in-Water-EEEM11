import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { runtime } from "./apps-script-runtime.mjs";
import { deviceId, fakeDeviceToken, fakeWebsitePassword, telemetry } from "./fixtures.mjs";

// Real-time, offline browser soak. No production requests are permitted.
const duration = 30 * 60_000;
const cycleMs = 5 * 60_000;
const endpoint = "https://script.google.com/macros/s/eeem12_readiness_soak/exec";
const app = runtime({ clock: Date.now });
app.context.setupEEEM12();
app.props.set("COMMAND_CONTROL_ENABLED", "true");
const server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false } });
await server.listen();
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
let browser, context, heartbeatTimer, telemetryTimer;
let state = { ...telemetry(Date.now(), { mode_auto: false }), alarm_active: false };
let boot = 0, connection = 0, pollSeq = 0, sensorSeq = 0;
let paused = false, heartbeatCount = 0, telemetryCount = 0, delayedReads = 0, failedReads = 0;
let delayNext = false, failNext = false, rebootOnClick = false, failure;
const observedPollGap = 23725;
let lastHeartbeatAt = 0, observedGapChecks = 0, ackResponseRetries = 0;
const requests = [], acknowledgements = [], blocked = [];
const identity = () => ({ command_protocol_version: 1, device_id: deviceId,
  device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: `soak-link-${connection}` });
function sensor() {
  const sample = telemetry(Date.now(), { ...state, timestamp_ms: Date.now(), seq: sensorSeq++ });
  assert.equal(app.sensor(`soak-${boot}-${sample.seq}`, sample).ok, true);
  telemetryCount++;
}
function poll() {
  const now = Date.now();
  const reply = app.post({ ...identity(), action: "device-command-poll", timestamp_ms: now, poll_seq: pollSeq++, state });
  assert.equal(reply.ok, true);
  heartbeatCount++;
  lastHeartbeatAt = now;
  if (reply.command) {
    const command = reply.command;
    assert.ok(requests.some(request => request.command_id === command.command_id));
    assert.ok(!acknowledgements.includes(command.command_id), "duplicate actuation");
    assert.equal(command.boot_id, state.boot_id);
    assert.equal(command.connection_id, identity().connection_id);
    assert.notEqual(command.field, "system_enabled", "soak must never intentionally energize the virtual actuator");
    state[command.field] = command.value;
    const stamp = Date.now();
    const ack = { ...identity(), action: "device-command-ack", command_id: command.command_id,
      status: "applied", timestamp_ms: stamp, executed_at_ms: stamp, state };
    assert.equal(app.post(ack).status, "applied");
    if (!ackResponseRetries) {
      // Simulate a committed ACK whose response is lost. Retry the exact ACK, never the actuator command.
      assert.equal(app.post(ack).status, "applied");
      ackResponseRetries++;
    }
    acknowledgements.push(command.command_id);
  }
  return reply.poll_after_ms;
}
function heartbeatLoop() {
  try { heartbeatTimer = setTimeout(heartbeatLoop, paused ? 1000 : poll()); }
  catch (error) { failure = error; }
}
function restart() {
  ++boot; ++connection; pollSeq = 0; sensorSeq = 0;
  state = { ...state, boot_id: `soak-boot-${boot}` };
  clearTimeout(heartbeatTimer);
  heartbeatLoop();
}
async function until(when) { if (Date.now() < when) await wait(when - Date.now()); if (failure) throw failure; }
try {
  sensor(); heartbeatLoop();
  telemetryTimer = setInterval(() => { try { sensor(); } catch (error) { failure = error; } }, 60_000);
  browser = await chromium.launch({ executablePath: process.env.EEEM12_BROWSER_EXE });
  context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  await page.route(/.*/, route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    blocked.push(new URL(route.request().url()).origin); return route.abort("blockedbyclient");
  });
  await page.routeWebSocket(/.*/, socket => {
    const url = new URL(socket.url());
    if (url.protocol === "ws:" && url.host === new URL(origin).host && url.searchParams.has("token")) return socket.connectToServer();
    blocked.push(url.origin); socket.close({ code: 1008 });
  });
  await page.route("**/config.json", route => route.fulfill({ json: { appsScriptUrl: endpoint, deviceId } }));
  await page.route(url => url.href === endpoint || url.href === endpoint + "?action=production-scope", async route => {
    const headers = { "access-control-allow-origin": "*" };
    if (route.request().method() === "GET") return route.fulfill({ headers, json: { ok: true, transport: "https-telemetry",
      protocol_version: 1, environment: "production", spreadsheet_sha256: "5ffe3e7ce24eee392528db5786546be25f76bbc4fb6b3aeb4717fbf12019a207", production_revision: "eeem11-production-1" } });
    const request = route.request().postDataJSON();
    if (request.action === "command-submit") requests.push(request);
    if (request.action === "latest" && failNext) { failNext = false; failedReads++; return route.abort("failed"); }
    if (request.action === "latest" && rebootOnClick && await page.locator("#status").getAttribute("data-pending") === "system_enabled") {
      rebootOnClick = false;
      paused = false;
      restart();
    }
    const response = app.post(request);
    if (request.action === "latest" && delayNext) { delayNext = false; delayedReads++; await wait(2200); }
    await route.fulfill({ headers, json: response }).catch(() => {});
  });
  await page.goto(origin + server.config.base);
  await page.getByLabel("Password", { exact: true }).fill(fakeWebsitePassword());
  await page.getByRole("button", { name: "Login" }).click();
  const status = page.locator("#status"), frequency = page.locator("#hz");
  const ready = async () => {
    await expect(status).toContainText("Live", { timeout: 90000 });
    await expect(status).not.toContainText("Control link unavailable or busy", { timeout: 90000 });
  };
  const changeFrequency = async () => {
    const count = requests.length;
    const prior = await frequency.textContent();
    await frequency.click();
    await expect.poll(() => requests.length, { timeout: 25000 }).toBe(count + 1);
    await expect(status).toContainText("Command confirmed by ESP32", { timeout: 25000 });
    await expect(frequency).toHaveText(prior === "50 Hz" ? "60 Hz" : "50 Hz", { timeout: 25000 });
    assert.equal(requests.length, count + 1);
  };
  await ready();
  const started = Date.now();
  for (let cycle = 0; cycle < duration / cycleMs; cycle++) {
    const base = started + cycle * cycleMs;
    await until(base);
    await ready();
    await changeFrequency();
    // Expire a genuine 28 s heartbeat, then renew while an explicit click waits.
    await until(base + 25_000);
    paused = true;
    await until(base + 59_000);
    await expect(status).toContainText("Control link unavailable or busy", { timeout: 5000 });
    delayNext = true;
    const resumeTimer = setTimeout(() => { paused = false; }, 1200);
    try { await changeFrequency(); } finally { clearTimeout(resumeTimer); paused = false; }
    // Reboot between telemetry samples. The new heartbeat cannot authorize an old boot.
    await until(base + 100_000);
    paused = true;
    await until(base + 130_000);
    await expect(status).toContainText("Control link unavailable or busy", { timeout: 5000 });
    const before = requests.length;
    rebootOnClick = true;
    await page.locator("#system").click();
    await expect(status).toContainText("ESP32 restarted. Review the current state and press again");
    assert.equal(rebootOnClick, false);
    assert.equal(requests.length, before, "old boot must not authorize START");
    await expect(status).not.toContainText("Control link unavailable or busy");
    // Reproduce the observed V3 23,725ms inter-poll gap without extending the 28s lease.
    await until(base + 155_000);
    clearTimeout(heartbeatTimer);
    const last = lastHeartbeatAt;
    await until(last + observedPollGap);
    heartbeatLoop();
    assert.ok(lastHeartbeatAt - last >= observedPollGap);
    observedGapChecks++;
    await ready();
    assert.equal(requests.length, before, "heartbeat renewal must never create a command");
    // Single failed read must recover through normal polling without page reload.
    await until(base + 210_000);
    failNext = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(status).toContainText("Retrying HTTPS", { timeout: 10000 });
    await ready();
    assert.equal(requests.length, before, "background reads must never create commands");
    assert.deepEqual(blocked, []);
    if (failure) throw failure;
    console.log(JSON.stringify({ cycle: cycle + 1, elapsedSeconds: Math.round((Date.now() - started) / 1000),
      heartbeatCount, telemetryCount, delayedReads, failedReads, observedGapChecks, ackResponseRetries, submitted: requests.length, acked: acknowledgements.length }));
  }
  await until(started + duration);
  assert.equal(requests.length, 12);
  assert.equal(new Set(requests.map(request => request.command_id)).size, requests.length);
  assert.equal(acknowledgements.length, requests.length);
  assert.equal(delayedReads, 6); assert.equal(failedReads, 6);
  assert.equal(observedGapChecks, 6); assert.equal(ackResponseRetries, 1);
  assert.deepEqual(blocked, []);
  console.log(JSON.stringify({ result: "PASS", elapsedMs: Date.now() - started, heartbeatCount, telemetryCount,
    delayedReads, failedReads, observedGapChecks, ackResponseRetries, submitted: requests.length, acked: acknowledgements.length,
    properties: app.metrics.reads + app.metrics.writes, externalRequests: blocked.length }));
} finally {
  clearTimeout(heartbeatTimer); clearInterval(telemetryTimer);
  await context?.close(); await browser?.close(); await server.close();
}
