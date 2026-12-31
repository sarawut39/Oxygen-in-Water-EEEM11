import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { runtime } from "./apps-script-runtime.mjs";
import { fakeDeviceToken, fakeWebsitePassword, telemetry } from "./fixtures.mjs";

const config = JSON.parse(readFileSync(new URL("../public/config.json", import.meta.url), "utf8"));
const fixture = JSON.parse(readFileSync(new URL("../https-contract-v1.json", import.meta.url), "utf8"));
const endpoint = "https://script.google.com/macros/s/eeem12_browser_test_only/exec";
let browser;
let server;
let pageUrl;

before(async () => {
  // Exercise the current source directly, without producing release artifacts.
  server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false, watch: null } });
  await server.listen();
  pageUrl = "http://127.0.0.1:" + server.httpServer.address().port + server.config.base;
  browser = await chromium.launch({ executablePath: process.env.EEEM12_BROWSER_EXE });
});
after(async () => {
  try { await browser?.close(); } finally { await server?.close(); }
});

async function scenario(run, { viewport, override, health, ready = true, touch = false } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers: "block", hasTouch: touch, isMobile: touch });
  const page = await context.newPage();
  const calls = [];
  const blocked = [];
  const origin = new URL(pageUrl).origin;
  let now = Date.now() - 10;
  const app = runtime({ clock: () => now });
  app.context.setupEEEM12();
  app.props.set("VERIFICATION_SPREADSHEET_ID", app.props.get("SPREADSHEET_ID"));
  await page.route(/.*/, (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    blocked.push(new URL(route.request().url()).origin);
    return route.abort("blockedbyclient");
  });
  await page.routeWebSocket(/.*/, (socket) => {
    const url = new URL(socket.url());
    // Allow the local Vite development connection only. All other sockets are blocked.
    if (url.protocol === "ws:" && url.host === new URL(origin).host && url.searchParams.has("token")) {
      socket.connectToServer();
      return;
    }
    blocked.push(url.origin);
    socket.close({ code: 1008 });
  });
  await page.route("**/config.json", (route) => route.fulfill({ json: {
    ...config, appsScriptUrl: ready ? endpoint : "https://elsewhere.invalid/api",
  } }));
  await page.route((url) => url.href === endpoint || url.href === endpoint + "?action=production-scope", async (route) => {
    const headers = { "access-control-allow-origin": "*" };
    if (route.request().method() === "GET") {
      const supplied = typeof health === "function" ? await health(route) : health;
      if (supplied === false) return;
      await route.fulfill({ json: supplied ?? ({ok:true,transport:"https-telemetry",protocol_version:1,environment:"production",spreadsheet_sha256:"5ffe3e7ce24eee392528db5786546be25f76bbc4fb6b3aeb4717fbf12019a207",production_revision:"eeem11-production-1"}), headers });
      return;
    }
    const request = route.request().postDataJSON();
    calls.push(request.action);
    assert.match(route.request().headers()["content-type"], /^text\/plain/i);
    const special = await override?.(request, route);
    if (special === false) return;
    const json = special ?? app.post(request);
    await route.fulfill({ json, headers });
  });
  const login = async (password = fakeWebsitePassword()) => {
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Login" }).click();
  };
  try {
    await run({ page, app, login, calls, blocked, now: () => now, advance: (ms) => { now += ms; } });
    assert.deepEqual(blocked, []);
  } finally {
    await context.close();
  }
}

test("Desktop and mobile load the production shell and preserve the configured form", async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
    await scenario(async ({ page }) => {
      await page.goto(pageUrl);
      await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Login" })).toBeEnabled();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }, { viewport });
  }
});

test("rejects an invalid non-Google config without attempting network or login", async () => {
  await scenario(async ({ page, calls }) => {
    await page.goto(pageUrl);
    await expect(page.getByRole("alert")).toContainText("configuration is unavailable");
    await expect(page.getByRole("button", { name: "Login" })).toBeDisabled();
    assert.deepEqual(calls, []);
  }, { ready: false });
});

test("blocks website password submission to an outdated Apps Script deployment", async () => {
  await scenario(async ({ page, calls }) => {
    await page.goto(pageUrl);
    await expect(page.getByRole("alert")).toContainText("configuration is unavailable");
    await expect(page.getByRole("button", { name: "Login" })).toBeDisabled();
    assert.deepEqual(calls, []);
  }, { health: { ok: true, transport: "https-telemetry", protocol_version: 1, environment: "test",
    spreadsheet_sha256: "a".repeat(64), bench_control_revision: "link-recovery-1" } });
});

test("Login rejects invalid credentials and Logout revokes latest, history and alarms", async () => {
  let token;
  await scenario(async ({ page, login, app, calls }) => {
    await page.goto(pageUrl);
    await login("bad");
    assert.ok(await page.getByLabel("Password", { exact: true }).evaluate((input) => input.validity.tooShort));
    assert.deepEqual(calls, []);
    await login("Wrong123");
    await expect(page.getByRole("alert")).toContainText("Password rejected");
    const response = page.waitForResponse((response) => response.request().postDataJSON()?.action === "login");
    await login();
    token = (await (await response).json()).session_token;
    await expect(page.locator("#dashboard")).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await page.getByRole("button", { name: "Logout" }).click();
    await expect(page.locator("#login")).toBeVisible();
    await expect.poll(() => calls.includes("logout")).toBe(true);
    await expect.poll(() => app.post({ action: "latest", session_token: token }).error).toBe("SESSION_INVALID");
    for (const action of ["history", "alarms"]) assert.equal(app.post({ action, session_token: token }).error, "SESSION_INVALID");
  });
});

test("all field mappings render on mobile and desktop and unavailable controls explain a press", async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
    await scenario(async ({ page, app, now, login, calls }) => {
      const { data } = fixture.examples.telemetry;
      assert.equal(app.sensor("one-fixture", { ...data, timestamp_ms: now() }).ok, true);
      await page.goto(pageUrl);
      await login();
      await expect(page.locator("#status")).toContainText("Live");
      const fields = {
        do: data.do_mg_l, ph: data.ph, temperature_c: data.temperature_c, pressure_bar: data.pressure_bar,
        voltage_v: data.voltage_v, current_a: data.current_a, power_w: data.power_w, energy_kwh: data.energy_kwh,
        line_frequency_hz: data.line_frequency_hz, power_factor: data.power_factor, vfd_frequency_hz: data.vfd_frequency_hz,
        "limit-min": data.do_min, "limit-max": data.do_max,
      };
      for (const [id, value] of Object.entries(fields)) await expect(page.locator("#" + id)).toHaveValue(String(value));
      for (const id of ["pump", "valve"]) await expect(page.locator("#" + id)).toHaveAttribute("data-on", "true");
      for (const [id, value] of [["system", "ON"], ["mode", "Manual"], ["manual", "ON"], ["hz", "60 Hz"]]) {
        await expect(page.locator("#" + id)).toHaveText(value);
      }
      for (const id of ["system", "mode", "manual", "hz", "slider-min", "slider-max"]) {
        await expect(page.locator("#" + id)).toBeEnabled();
        await page.locator("#" + id).dispatchEvent("click");
        await page.locator("#" + id).dispatchEvent("change");
      }
      await expect(page.locator("#status")).toContainText("Command was not sent");
      assert.ok(calls.every((action) => ["login", "latest", "history", "alarms"].includes(action)));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }, { viewport });
  }
});

for (const [condition, doValue] of [["connected sensors", 5.5], ["DO High advisory", 9]]) {
  test(`all six HTTPS controls show confirmed ESP32 state with ${condition} and stop on link disconnect`, { timeout: 50000 }, async () => {
    await scenario(async ({ page, app, login, now, advance, calls }) => {
      const state = { ...telemetry(now(), { do_mg_l: doValue }), alarm_active: false };
      assert.equal(app.sensor("initial", state).ok, true);
      if (condition === "DO High advisory") {
        assert.equal(app.post({ action: "device-alarm", device_token: fakeDeviceToken(), record_id: "do-high-advisory",
          data: { protocol_version: 1, device_id: config.deviceId, boot_id: state.boot_id, timestamp_ms: now(),
            alarm_code: "DO_HIGH", message: "DO High", active: true } }).ok, true);
      }
      app.props.set("COMMAND_CONTROL_ENABLED", "true");
      const device = { command_protocol_version: 1, device_id: config.deviceId,
        device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "browser-link" };
      let seq = 0;
      function heartbeat() {
        return app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
      }
      assert.equal(heartbeat().ok, true);
      await page.goto(pageUrl);
      await login();
      const cases = [
        ["system", "system_enabled", true, "OFF", "ON"],
        ["mode", "mode_auto", false, "Auto", "Manual"],
        ["manual", "vfd_manual", true, "OFF", "ON"],
        ["hz", "freq_select", 60, "50 Hz", "60 Hz"],
        ["slider-min", "do_min", 4.5, "4", "4.5"],
        ["limit-max", "do_max", 8.125, "8", "8.125"],
      ];
      for (const [id, field, value, previous, current] of cases) {
        const control = page.locator("#" + id);
        await expect(page.locator("#status")).toContainText("Live");
        await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
        await expect(control).toBeEnabled();
        const pending = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
        const slider = id.startsWith("slider-");
        const typed = id.startsWith("limit-");
        if (slider) {
          await control.evaluate((input, setting) => { input.value = String(setting); }, value);
          await control.dispatchEvent("change");
        } else if (typed) {
          await control.fill(String(value));
          await control.press("Enter");
        } else await control.click();
        assert.equal((await (await pending).json()).command.status, "queued");
        await expect(page.locator("#status")).toContainText("Waiting for ESP32 acknowledgement");
        await expect(control).toBeEnabled();
        const shown = slider ? page.locator("#" + id.replace("slider", "limit")) : control;
        if (slider || typed) await expect(shown).toHaveValue(previous);
        else await expect(shown).toHaveText(previous);
        advance(1);
        const command = heartbeat().command;
        assert.equal(command.field, field);
        assert.equal(command.value, value);
        assert.deepEqual(heartbeat().command, command);
        state[field] = value;
        assert.equal(app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
          status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
        await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
        if (slider || typed) await expect(shown).toHaveValue(current);
        else await expect(shown).toHaveText(current);
      }
      assert.equal(calls.filter((call) => call === "command-submit").length, 6);
      const submitCount = calls.length;
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await expect(page.locator("#system")).toBeEnabled();
      await page.locator("#system").click();
      await expect(page.locator("#status")).toContainText("Command was not sent");
      assert.equal(calls.length, submitCount);
      advance(29_000);
      const recovered = page.waitForResponse((response) => response.request().postDataJSON()?.action === "latest");
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      assert.equal((await (await recovered).json()).control, undefined);
      await expect(page.locator("#system")).toBeEnabled();
    });
  });
}

async function sliderPoint(slider, value) {
  const box = await slider.boundingBox();
  assert.ok(box);
  return { x: box.x + 15.5 + (box.width - 31) * value / 20, y: box.y + box.height / 2 };
}

async function assertSliderPreview(page, limit) {
  const slider = page.locator(`#slider-${limit}`);
  const tooltip = page.locator(`#tooltip-${limit}`);
  const value = Number(await slider.inputValue());
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText(value.toFixed(1));
  const position = await sliderPoint(slider, value);
  const box = await tooltip.boundingBox();
  assert.ok(Math.abs(box.x + box.width / 2 - position.x) < 2, "tooltip follows thumb center");
  assert.ok(box.y + box.height <= position.y - 15.5, "tooltip is above the thumb");
  return value;
}

for (const touch of [false, true]) {
  test(`DO slider ${touch ? "touch" : "mouse"} preview follows the thumb, submits once and restores confirmed state`, async () => {
    await scenario(async ({ page, app, login, now, advance, calls }) => {
      const state = { ...telemetry(now()), alarm_active: false };
      assert.equal(app.sensor("slider-preview", state).ok, true);
      app.props.set("COMMAND_CONTROL_ENABLED", "true");
      const device = { command_protocol_version: 1, device_id: config.deviceId,
        device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "slider-preview-link" };
      let seq = 0;
      const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
      assert.equal(poll().ok, true);
      await page.goto(pageUrl);
      await login();
      const cdp = touch ? await page.context().newCDPSession(page) : undefined;
      const move = async (point, start = false) => {
        if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: start ? "touchStart" : "touchMove", touchPoints: [point] });
        else {
          await page.mouse.move(point.x, point.y);
          if (start) await page.mouse.down();
        }
      };
      const end = async (cancel = false) => {
        if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: cancel ? "touchCancel" : "touchEnd", touchPoints: [] });
        else {
          if (cancel) await page.keyboard.press("Escape");
          await page.mouse.up();
        }
      };
      const submits = () => calls.filter((call) => call === "command-submit").length;

      for (const [index, limit] of ["min", "max"].entries()) {
        const slider = page.locator(`#slider-${limit}`);
        const tooltip = page.locator(`#tooltip-${limit}`);
        const readout = page.locator(`#limit-${limit}`);
        const field = `do_${limit}`;
        const previous = state[field];
        await expect(readout).toHaveValue(String(previous));
        await expect(slider).toHaveValue(String(previous));
        await slider.scrollIntoViewIfNeeded();
        await expect(tooltip).toBeHidden();
        if (!touch) {
          await slider.hover();
          await expect(tooltip).toBeHidden();
        }

        await move(await sliderPoint(slider, previous), true);
        const firstTarget = touch ? (limit === "min" ? 0 : 14) : previous + 1;
        const finalTarget = touch ? (limit === "min" ? 6 : 18) : previous + 2;
        await move(await sliderPoint(slider, firstTarget));
        const first = await assertSliderPreview(page, limit);
        await move(await sliderPoint(slider, finalTarget));
        const selected = await assertSliderPreview(page, limit);
        assert.ok(selected > first && first !== previous && selected !== previous,
          `expected distinct preview values, got ${previous}, ${first}, ${selected}`);
        await expect(readout).toHaveValue(String(previous));
        await page.waitForTimeout(1100); // A dashboard refresh must not overwrite an active drag.
        await expect(slider).toHaveValue(String(selected));
        await assertSliderPreview(page, limit);
        assert.equal(submits(), index);

        const submitted = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
        await end();
        await expect(tooltip).toBeHidden();
        assert.equal((await (await submitted).json()).command.status, "queued");
        await expect(readout).toHaveValue(String(previous));
        await expect(slider).toHaveValue(String(previous));
        advance(1);
        const command = poll().command;
        assert.equal(command.field, field);
        assert.equal(command.value, selected);
        state[field] = selected;
        assert.equal(app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
          status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
        await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
        await expect(readout).toHaveValue(String(selected));
        await expect(slider).toHaveValue(String(selected));
        await expect(tooltip).toBeHidden();
        assert.equal(submits(), index + 1);

        await move(await sliderPoint(slider, selected), true);
        await move(await sliderPoint(slider, touch ? 0 : selected + 1));
        await assertSliderPreview(page, limit);
        await end(true);
        await expect(tooltip).toBeHidden();
        await expect(slider).toHaveValue(String(selected));
        await expect(readout).toHaveValue(String(selected));
        assert.equal(submits(), index + 1);
      }
      if (cdp) await cdp.detach();
    }, { viewport: touch ? { width: 375, height: 812 } : { width: 1440, height: 900 }, touch });
  });
}

test("DO slider cancellation on offline and keyboard changes keep the confirmed value and validation", async () => {
  await scenario(async ({ page, app, login, now, calls }) => {
    const state = { ...telemetry(now()), alarm_active: false };
    app.sensor("slider-safety", state);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    app.post({ action: "device-command-poll", command_protocol_version: 1, device_id: config.deviceId,
      device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "slider-safety", timestamp_ms: now(), poll_seq: 0, state });
    await page.goto(pageUrl);
    await login();
    const slider = page.locator("#slider-min");
    const tooltip = page.locator("#tooltip-min");
    await expect(slider).toHaveValue("4");
    await slider.press("End");
    await expect(page.locator("#status")).toContainText("DO Min must be lower than DO Max");
    await expect(slider).toHaveValue("4");
    await expect(tooltip).toBeHidden();
    await slider.scrollIntoViewIfNeeded();
    const start = await sliderPoint(slider, 4);
    const target = await sliderPoint(slider, 6);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y);
    await assertSliderPreview(page, "min");
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(tooltip).toBeHidden();
    await page.mouse.up();
    await expect(tooltip).toBeHidden();
    await expect(page.locator("#limit-min")).toHaveValue("");
    assert.equal(calls.filter((call) => call === "command-submit").length, 0);
  });
});

test("a rejected command and an unanswered command leave the Website state unchanged", { timeout: 25000 }, async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    const state = { ...telemetry(now()), alarm_active: false };
    app.sensor("initial", state);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId,
      device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "test-connection" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    poll();
    await page.clock.install({ time: new Date(now()) });
    await page.goto(pageUrl);
    await login();
    const system = page.locator("#system");
    await expect(system).toBeEnabled();
    let submitted = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
    await system.click();
    assert.equal((await (await submitted).json()).command.status, "queued");
    const delivered = poll().command;
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivered.command_id,
      status: "rejected", reason: "EEPROM_FAILURE", timestamp_ms: now(), executed_at_ms: now(), state }).status, "rejected");
    await expect(page.locator("#status")).toContainText("could not save the setting to EEPROM");
    await expect(system).toHaveText("OFF");
    await expect(system).toBeEnabled();
    advance(2500);
    poll();
    submitted = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
    await system.click();
    assert.equal((await (await submitted).json()).command.status, "queued");
    assert.ok(poll().command);
    advance(41000);
    await page.clock.fastForward(43000);
    await expect(page.locator("#status")).toContainText("No acknowledgement from ESP32");
    await expect(system).toHaveText("OFF");
    await expect(system).toBeEnabled();
    assert.equal(calls.filter((call) => call === "command-submit").length, 2);
  });
});

test("click shows Pending within 100ms and a second press supersedes an unconfirmed START with STOP", async () => {
  await scenario(async ({ page, app, login, now, advance }) => {
    const state = { ...telemetry(now()), alarm_active: false };
    app.sensor("pending-timing", state);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "priority-stop" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    poll();
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#system")).toHaveText("OFF");
    await page.evaluate(() => {
      const status = document.querySelector("#status");
      let clicked;
      document.querySelector("#system").addEventListener("click", () => { clicked = performance.now(); }, { capture: true, once: true });
      const observer = new MutationObserver(() => {
        if (clicked !== undefined && status.dataset.pending === "system_enabled") {
          status.dataset.measuredPendingMs = String(performance.now() - clicked);
          observer.disconnect();
        }
      });
      observer.observe(status, { attributes: true });
    });
    const submission = (value) => page.waitForResponse((response) => {
      const request = response.request().postDataJSON();
      return request?.action === "command-submit" && request.value === value;
    });
    const start = submission(true);
    const pendingPaint = page.waitForEvent("console", (message) => message.text().startsWith("Bench UI pending"));
    await page.locator("#system").click();
    const first = (await (await start).json()).command;
    await expect(page.locator("#status")).toContainText("Pending");
    await expect(page.locator("#system")).toHaveText("OFF");
    const pendingMs = await page.locator("#status").getAttribute("data-measured-pending-ms");
    assert.ok(pendingMs !== null && Number(pendingMs) < 100, `click to Pending DOM: ${pendingMs} ms`);
    console.info(`BENCH TIMING browser click to Pending DOM ${Number(pendingMs).toFixed(1)} ms`);
    const paint = (await (await pendingPaint).args()[1].jsonValue()).paint_ms;
    assert.ok(paint < 100, `click to Pending frame opportunity: ${paint} ms`);
    console.info(`BENCH TIMING browser click to Pending frame opportunity ${paint} ms`);
    advance(50);
    const stop = submission(false);
    const confirmed = page.waitForEvent("console", (message) => message.text().startsWith("Bench command timing"));
    await page.locator("#system").click();
    const second = (await (await stop).json()).command;
    assert.notEqual(first.command_id, second.command_id);
    assert.equal(poll().command.command_id, second.command_id);
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: second.command_id,
      status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
    await expect(page.locator("#status")).toContainText("Command confirmed by ESP32 state readback");
    await expect(page.locator("#system")).toHaveText("OFF");
    const timing = await (await confirmed).args()[1].jsonValue();
    assert.ok(timing.click_to_readback_ms >= 0 && timing.submit_to_controller_ms >= 0);
    assert.ok(Number.isFinite(timing.click_to_controller_estimate_ms));
    console.info(`BENCH TIMING mock click to readback ${timing.click_to_readback_ms} ms`);
  });
});

test("a lost submit response queries its original ID and never resubmits", { timeout: 15000 }, async () => {
  let app;
  let submitted;
  await scenario(async ({ page, app: server, login, now, calls }) => {
    app = server;
    const state = { ...telemetry(now()), alarm_active: false };
    app.sensor("initial", state);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "lost-response-link" };
    app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: 0, state });
    await page.goto(pageUrl);
    await login();
    const system = page.locator("#system");
    await expect(system).toBeEnabled();
    await system.click();
    await expect.poll(() => submitted?.status).toBe("queued");
    const delivery = app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: 1, state });
    assert.equal(delivery.command.command_id, submitted.command_id);
    state.system_enabled = true;
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: submitted.command_id,
      status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
    await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
    await expect(system).toHaveText("ON");
    assert.equal(calls.filter((call) => call === "command-submit").length, 1);
  }, { override: async (request, route) => {
    if (request.action !== "command-submit") return;
    submitted = app.post(request).command;
    await route.abort("failed");
    return false;
  } });
});

test("controller safety rejection, AUTO manual lockout, and bare applied ACK are handled", async () => {
  let appForStatus;
  await scenario(async ({ page, app, now, advance, login, calls }) => {
    appForStatus = app;
    const reading = telemetry(now());
    app.sensor("bench-idle", reading);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const state = { ...reading, alarm_active: true };
    const device = { command_protocol_version: 1, device_id: config.deviceId,
      device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "bench-idle" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    const ack = (command, status, reason) => app.post({ ...device, action: "device-command-ack",
      command_id: command.command_id, status, ...(reason ? { reason } : {}), timestamp_ms: now(), executed_at_ms: now(), state });
    const clickQueued = async (id) => {
      const submit = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
      await page.locator("#" + id).click();
      assert.equal((await (await submit).json()).command.status, "queued");
      advance(1);
      return poll().command;
    };
    assert.equal(poll().ok, true);
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#system")).toHaveText("OFF");
    const start = await clickQueued("system");
    assert.equal(start.field, "system_enabled");
    assert.equal(ack(start, "rejected", "ALARM_ACTIVE").status, "rejected");
    await expect(page.locator("#status")).toContainText("Command rejected by ESP32: an alarm is active");
    await expect(page.locator("#system")).toHaveText("OFF");
    await expect(page.locator("#manual")).toBeDisabled();
    await expect(page.locator("#hz")).toBeDisabled();
    const count = calls.filter(name => name === "command-submit").length;
    await page.locator("#manual").dispatchEvent("click");
    await page.locator("#hz").dispatchEvent("click");
    assert.equal(calls.filter(name => name === "command-submit").length, count);
    const mode = await clickQueued("mode");
    assert.equal(mode.field, "mode_auto");
    state.mode_auto = false;
    state.vfd_manual = false;
    assert.equal(ack(mode, "applied").status, "applied");
    await expect(page.locator("#mode")).toHaveText("Manual");
    await expect(page.locator("#hz")).toBeEnabled();
    const queued = await clickQueued("hz");
    assert.equal(queued.field, "freq_select");
    state.freq_select = 60;
    assert.equal(ack(queued, "applied").status, "applied");
    await expect(page.locator("#status")).toContainText("could not be confirmed from ESP32 state readback");
    await expect(page.locator("#system")).toHaveText("OFF");
  }, { override(request) {
    if (request.action !== "command-status") return;
    const answer = appForStatus.post(request);
    if (answer.command?.status === "applied" && answer.command?.readback?.field === "freq_select") delete answer.command.readback;
    return answer;
  } });
});

test("confirmed mode transitions preserve V12 and V21, reset V20, and gate manual widgets", { timeout: 50000 }, async () => {
  await scenario(async ({ page, app, now, advance, login, calls }) => {
    const state = { ...telemetry(now(), { system_enabled: true, mode_auto: false,
      vfd_manual: true, motor_running: true, valve_open: true, freq_select: 50 }), alarm_active: false };
    app.sensor("manual-running", state);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "mode-transition" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    const acknowledge = (command) => app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
      status: "applied", timestamp_ms: now(), executed_at_ms: now(), state });
    async function submit(id) {
      const response = page.waitForResponse(r => r.request().postDataJSON()?.action === "command-submit");
      await page.locator("#" + id).click();
      assert.equal((await (await response).json()).command.status, "queued");
      advance(1);
      return poll().command;
    }
    assert.equal(poll().ok, true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#system")).toHaveText("ON");
    await expect(page.locator("#mode")).toHaveText("Manual");
    await expect(page.locator("#manual")).toHaveText("ON");
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    const enterAuto = await submit("mode");
    assert.equal(enterAuto.field, "mode_auto");
    await expect(page.locator("#mode")).toHaveText("Manual");
    await expect(page.locator("#manual")).toBeDisabled();
    await expect(page.locator("#manual")).toHaveText("ON");
    state.mode_auto = true; state.vfd_manual = false;
    assert.equal(acknowledge(enterAuto).status, "applied");
    await expect(page.locator("#mode")).toHaveText("Auto");
    await expect(page.locator("#system")).toHaveText("ON");
    await expect(page.locator("#manual")).toHaveText("OFF");
    await expect(page.locator("#manual")).toBeDisabled();
    await expect(page.locator("#hz")).toBeDisabled();
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    await expect(page.locator("#pump")).toHaveAttribute("data-on", "true");
    const count = calls.filter(name => name === "command-submit").length;
    await page.locator("#manual").dispatchEvent("click");
    await page.locator("#hz").dispatchEvent("click");
    assert.equal(calls.filter(name => name === "command-submit").length, count);
    const enterManual = await submit("mode");
    state.mode_auto = false; state.vfd_manual = false; state.motor_running = false; state.valve_open = false;
    assert.equal(acknowledge(enterManual).status, "applied");
    await expect(page.locator("#mode")).toHaveText("Manual");
    await expect(page.locator("#system")).toHaveText("ON");
    await expect(page.locator("#manual")).toHaveText("OFF");
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    await expect(page.locator("#pump")).toHaveAttribute("data-on", "false");
    await expect(page.locator("#manual")).toBeEnabled();
    await expect(page.locator("#hz")).toBeEnabled();
    const freshStart = await submit("manual");
    assert.equal(freshStart.field, "vfd_manual");
    assert.equal(freshStart.value, true);
    state.vfd_manual = true; state.motor_running = true;
    assert.equal(acknowledge(freshStart).status, "applied");
    await expect(page.locator("#manual")).toHaveText("ON");
    assert.equal(calls.filter(name => name === "command-submit").length, 3);
  });
});


for (const currentFirmware of [true, false]) {
  test(`switch to Manual with an armed VFD during an alarm (${currentFirmware ? "current" : "legacy"} firmware ACK)`, async () => {
    await scenario(async ({ page, app, login, now, calls }) => {
      const reading = telemetry(now(), { do_mg_l: null, system_enabled: true, mode_auto: true, vfd_manual: true });
      const state = { ...reading, alarm_active: true };
      assert.equal(app.sensor("mode-interlock", reading).ok, true);
      app.props.set("COMMAND_CONTROL_ENABLED", "true");
      const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
        boot_id: state.boot_id, connection_id: "mode-interlock" };
      let seq = 0;
      const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
      assert.equal(poll().ok, true);
      await page.goto(pageUrl);
      await login();
      await expect(page.locator("#mode")).toHaveText("Auto");
      const pending = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
      await page.locator("#mode").click();
      assert.equal((await (await pending).json()).command.status, "queued");
      const command = poll().command;
      assert.equal(command.field, "mode_auto");
      assert.equal(command.value, false);
      if (currentFirmware) {
        state.mode_auto = false;
        state.vfd_manual = false;
      }
      const status = currentFirmware ? "applied" : "rejected";
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
        status, ...(currentFirmware ? {} : { reason: "ALARM_ACTIVE" }), timestamp_ms: now(), executed_at_ms: now(), state }).status, status);
      await expect(page.locator("#status")).toContainText(currentFirmware ? "Command confirmed by ESP32" : "(ALARM_ACTIVE)");
      await expect(page.locator("#mode")).toHaveText(currentFirmware ? "Manual" : "Auto");
      await expect(page.locator("#manual")).toHaveText(currentFirmware ? "OFF" : "ON");
      await expect(page.locator("#pump")).toHaveAttribute("data-on", "false");
      assert.equal(calls.filter((name) => name === "command-submit").length, 1);
      assert.equal(poll().command, null);
    });
  });
}

for (const [alarm, doValue, runRejection] of [
  ["SENSOR_DISCONNECT", null, null],
  ["ALL_SENSOR_ERRORS", null, null],
  ["DO_HIGH", 9, null],
  ["DO_LOW", 2.5, null],
  ["PRESSURE_HIGH", 6.5, "PRESSURE_HIGH"],
]) {
  test(`all six controls reach the controller during ${alarm}, with authoritative ACK and STOP`, { timeout: 50000 }, async () => {
    await scenario(async ({ page, app, login, now, advance, calls }) => {
      const unavailable = alarm === "ALL_SENSOR_ERRORS" ? {
        ph: null, temperature_c: null, pressure_bar: null, voltage_v: null,
        current_a: null, power_w: null, energy_kwh: null, line_frequency_hz: null, power_factor: null,
      } : {};
      const reading = telemetry(now(), { ...unavailable, ...(alarm === "PRESSURE_HIGH" ? { pressure_bar: 9 } : {}), do_mg_l: doValue, system_enabled: true, mode_auto: false, vfd_manual: true });
      const state = { ...reading, alarm_active: true };
      assert.equal(app.sensor("safety-sample", reading).ok, true);
      assert.equal(app.post({ action: "device-alarm", device_token: fakeDeviceToken(), record_id: "active-alarm",
        data: { protocol_version: 1, device_id: config.deviceId, boot_id: state.boot_id, timestamp_ms: now(),
          alarm_code: alarm === "ALL_SENSOR_ERRORS" ? "SENSOR_DISCONNECTED" : alarm, message: alarm, active: true } }).ok, true);
      app.props.set("COMMAND_CONTROL_ENABLED", "true");
      const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
        boot_id: state.boot_id, connection_id: "safety-commands" };
      let seq = 0;
      const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
      assert.equal(poll().ok, true);
      await page.goto(pageUrl);
      await login();
      const cases = [
        ["manual", "vfd_manual", false, "ON", "OFF"],
        ["manual", "vfd_manual", true, "OFF", runRejection ? "OFF" : "ON", runRejection],
        ["system", "system_enabled", false, "ON", "OFF"],
        ["manual", "vfd_manual", true, "OFF", "OFF", "SYSTEM_STOPPED"],
        ["mode", "mode_auto", true, "Manual", "Auto"],
        ["system", "system_enabled", true, "OFF", runRejection ? "OFF" : "ON", runRejection],
        ["mode", "mode_auto", false, "Auto", "Manual"],
        ["hz", "freq_select", 60, "50 Hz", "60 Hz"],
        ["hz", "freq_select", 50, "60 Hz", "50 Hz"],
        ["limit-min", "do_min", 4.15, "4", "4.15"],
        ["limit-max", "do_max", 8.25, "8", "8.25"],
      ];
      let count = 0;
      for (const [id, field, value, previous, current, reason] of cases) {
        const control = page.locator("#" + id);
        const typed = id.startsWith("limit-");
        await expect(control).toBeEnabled();
        const submitted = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
        if (typed) {
          await control.fill(String(value));
          await control.press("Enter");
        } else await control.click();
        assert.equal((await (await submitted).json()).command.status, "queued");
        await expect(page.locator("#status")).toContainText("Waiting for ESP32 acknowledgement");
        if (typed) await expect(control).toHaveValue(previous);
        else await expect(control).toHaveText(previous);
        const command = poll().command;
        assert.equal(command.field, field);
        assert.equal(command.value, value);
        if (!reason) {
          state[field] = value;
          if (field === "mode_auto" || (field === "system_enabled" && !value)) state.vfd_manual = false;
        }
        const ack = app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
          status: reason ? "rejected" : "applied", ...(reason ? { reason } : {}),
          timestamp_ms: now(), executed_at_ms: now(), state });
        assert.equal(ack.status, reason ? "rejected" : "applied");
        if (reason) {
          await expect(page.locator("#status")).toContainText("(" + reason + ")");
          await expect(page.locator("#status")).not.toContainText("Command confirmed by ESP32");
        } else await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
        await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
        if (typed) await expect(control).toHaveValue(current);
        else await expect(control).toHaveText(current);
        assert.equal(calls.filter((name) => name === "command-submit").length, ++count);
        assert.equal(poll().command, null);
        advance(100);
      }
      assert.equal(calls.filter((name) => name === "command-submit").length, cases.length);
    });
  });
}

for (const [fault, fields] of Object.entries({
  DO: { do_mg_l: null }, pH: { ph: null }, Pressure: { pressure_bar: null },
  DS18B20: { temperature_c: null }, PZEM: { voltage_v: null, current_a: null, power_w: null,
    energy_kwh: null, line_frequency_hz: null, power_factor: null },
  All: { do_mg_l: null, ph: null, pressure_bar: null, temperature_c: null, voltage_v: null, current_a: null,
    power_w: null, energy_kwh: null, line_frequency_hz: null, power_factor: null },
  NoTelemetry: {}, PreviousBoot: {},
})) for (const auto of [false, true]) test(`V3 monitoring alarm with ${fault} in ${auto ? "Auto" : "Manual"} never disables mode-permitted controls`, { timeout: 50000 }, async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    const reading = telemetry(now(), { ...fields, mode_auto: auto, system_enabled: false, vfd_manual: false });
    const state = { ...reading, alarm_active: true };
    if (fault !== "NoTelemetry") assert.equal(app.sensor("monitoring-fault",
      fault === "PreviousBoot" ? { ...reading, boot_id: "previous-boot" } : reading).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "monitoring-fault-link" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(poll().ok, true);
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#active-alarms")).toHaveText("(Alarm active)");
    if (auto) {
      await expect(page.locator("#manual")).toBeDisabled();
      await expect(page.locator("#hz")).toBeDisabled();
    }
    const cases = auto ? [
      ["system", "system_enabled", true], ["limit-min", "do_min", 4.6], ["limit-max", "do_max", 8.6],
      ["system", "system_enabled", false], ["mode", "mode_auto", false],
    ] : [
      ["system", "system_enabled", true], ["manual", "vfd_manual", true],
      ["hz", "freq_select", 60], ["limit-min", "do_min", 4.5], ["limit-max", "do_max", 8.5],
      ["manual", "vfd_manual", false], ["system", "system_enabled", false],
      ["mode", "mode_auto", true], ["mode", "mode_auto", false],
    ];
    for (const [id, field, value] of cases) {
      const input = page.locator("#" + id);
      await expect(input).toBeEnabled();
      const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
      if (id.startsWith("limit-")) {
        await input.fill(String(value));
        await input.press("Enter");
      } else await input.click();
      const response = await (await pending).json();
      assert.equal(response.command?.status, "queued", `${fault} ${field}: ${JSON.stringify(response)}`);
      const delivery = poll().command;
      assert.equal(delivery.field, field);
      assert.equal(delivery.value, value);
      state[field] = value;
      if (field === "system_enabled" && !value || field === "mode_auto") state.vfd_manual = false;
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
        status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
      await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
      await expect(page.locator("#active-alarms")).toHaveText("(Alarm active)");
      if (state.mode_auto) {
        await expect(page.locator("#manual")).toBeDisabled();
        await expect(page.locator("#hz")).toBeDisabled();
      }
      assert.equal(poll().command, null);
      advance(100);
    }
    assert.equal(calls.filter(action => action === "command-submit").length, cases.length);
  });
});

test("manual system arming with a measured pressure hazard accepts START, rejects VFD ON, and accepts STOP", async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    const reading = telemetry(now(), { do_mg_l: null, pressure_bar: 9, mode_auto: false });
    const state = { ...reading, alarm_active: true };
    assert.equal(app.sensor("manual-arming", reading).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "manual-arming" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(poll().ok, true);
    await page.goto(pageUrl);
    await login();
    for (const [id, field, value, reason] of [
      ["system", "system_enabled", true], ["manual", "vfd_manual", true, "PRESSURE_HIGH"],
      ["system", "system_enabled", false],
    ]) {
      await expect(page.locator("#status")).toContainText("Live");
      await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
      const pending = page.waitForResponse((response) => response.request().postDataJSON()?.action === "command-submit");
      await page.locator("#" + id).click();
      assert.equal((await (await pending).json()).command.status, "queued");
      const command = poll().command;
      assert.equal(command.field, field);
      assert.equal(command.value, value);
      if (!reason) state[field] = value;
      const status = reason ? "rejected" : "applied";
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
        status, ...(reason ? { reason } : {}), timestamp_ms: now(), executed_at_ms: now(), state }).status, status);
      await expect(page.locator("#status")).toContainText(reason ? "(" + reason + ")" : "Command confirmed by ESP32");
      await expect(page.locator("#system")).toHaveText(state.system_enabled ? "ON" : "OFF");
      await expect(page.locator("#manual")).toHaveText("OFF");
      await expect(page.locator("#pump")).toHaveAttribute("data-on", "false");
      await expect(page.locator("#valve")).toHaveAttribute("data-on", "false");
      assert.equal(poll().command, null);
      advance(100);
    }
    assert.equal(calls.filter((name) => name === "command-submit").length, 3);
  });
});

test("current controller can arm Manual while safety blocks VFD RUN, then confirms STOP", async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    const reading = telemetry(now(), { do_mg_l: null, pressure_bar: 9, system_enabled: false, mode_auto: false, vfd_manual: false });
    const state = { ...reading, alarm_active: true };
    assert.equal(app.sensor("manual-arm", reading).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "manual-arm" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(poll().ok, true);
    await page.goto(pageUrl);
    await login();
    for (const [id, field, value, reason, displayed] of [
      ["system", "system_enabled", true, null, "ON"],
      ["manual", "vfd_manual", true, "PRESSURE_HIGH", "OFF"],
      ["system", "system_enabled", false, null, "OFF"],
    ]) {
      const control = page.locator("#" + id);
      await expect(control).toBeEnabled();
      const submitted = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
      await control.click();
      assert.equal((await (await submitted).json()).command.status, "queued");
      const command = poll().command;
      assert.equal(command.field, field);
      assert.equal(command.value, value);
      if (!reason) state[field] = value;
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: command.command_id,
        status: reason ? "rejected" : "applied", ...(reason ? { reason } : {}),
        timestamp_ms: now(), executed_at_ms: now(), state }).status, reason ? "rejected" : "applied");
      await expect(page.locator("#status")).toContainText(reason ? "(" + reason + ")" : "Command confirmed by ESP32");
      await expect(control).toHaveText(displayed);
      await expect(page.locator("#pump")).toHaveAttribute("data-on", "false");
      assert.equal(poll().command, null);
      advance(100);
    }
    assert.equal(calls.filter(name => name === "command-submit").length, 3);
  });
});

test("end-to-end telemetry stays live during simulated Blynk quota exhaustion", async () => {
  await scenario(async ({ page, app, login, now }) => {
    const snapshot = telemetry(now() - 20, { do_mg_l: 8.17, motor_running: true });
    const fakeBlynk = () => { throw new Error("Blynk quota exhausted (simulated)"); };
    assert.throws(() => fakeBlynk(snapshot), /quota exhausted/);
    assert.equal(app.sensor("independent-source", snapshot).ok, true);
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Live");
    await expect(page.locator("#do")).toHaveValue("8.17");
  });
});

test("empty and old values are hidden, and network recovery shows a new confirmed reading", async () => {
  let available = true;
  await scenario(async ({ page, app, login, now, advance }) => {
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Waiting");
    await expect(page.locator("#do")).toHaveValue("");
    assert.equal(app.sensor("old", telemetry(now() - 130000)).ok, true);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await expect(page.locator("#status")).toContainText("Stale");
    await expect(page.locator("#do")).toHaveValue("");
    available = false;
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await expect(page.locator("#status")).toContainText("Retrying HTTPS");
    await expect(page.locator("#pump")).toHaveAttribute("data-unknown", "true");
    available = true;
    advance(30000);
    app.sensor("new", telemetry(now(), { seq: 2, do_mg_l: 8, motor_running: true }));
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await expect(page.locator("#status")).toContainText("Live");
    await expect(page.locator("#do")).toHaveValue("8");
    await expect(page.locator("#pump")).toHaveAttribute("data-on", "true");
  }, { override: async ({ action }, route) => {
    if (action === "latest" && !available) { await route.abort("internetdisconnected"); return false; }
  } });
});

test("device offline is distinguished from an HTTPS connection failure", async () => {
  await scenario(async ({ page, app, login, now, advance }) => {
    app.sensor("old", telemetry(now() - 1));
    advance(161000);
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("ESP32 has stopped reporting");
    await expect(page.locator("#do")).toHaveValue("");
    await expect(page.locator("#valve")).toHaveAttribute("data-unknown", "true");
  });
});

test("timed-out latest request is cleared and a later successful HTTPS request restores live data", { timeout: 30000 }, async () => {
  let first = true;
  let release = () => {};
  const hold = new Promise((resolve) => { release = resolve; });
  try {
    await scenario(async ({ page, app, login, now }) => {
      app.sensor("test", telemetry(now() - 1, { do_mg_l: 5.4 }));
      await page.goto(pageUrl);
      await login();
      await expect(page.locator("#status")).toContainText("HTTPS connection unavailable", { timeout: 18000 });
      release();
      await page.evaluate(() => dispatchEvent(new Event("online")));
      await expect(page.locator("#do")).toHaveValue("5.4");
    }, { override: async ({ action }, route) => {
      if (action === "latest" && first) {
        first = false;
        await hold;
        await route.abort().catch(() => {});
        return false;
      }
    } });
  } finally { release(); }
});

test("hidden browser pauses telemetry polling and immediately fetches once visible again", async () => {
  await scenario(async ({ page, app, login, now, calls }) => {
    await page.clock.install();
    app.sensor("seed", telemetry(now(), { do_mg_l: 5.4 }));
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Live");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const before = calls.filter((action) => action === "latest").length;
    await page.clock.fastForward(61000);
    assert.equal(calls.filter((action) => action === "latest").length, before);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(() => calls.filter((action) => action === "latest").length).toBe(before + 1);
  });
});

test("session expiration and revocation hide readings and preserve the local storage boundary", async () => {
  await scenario(async ({ page, app, login, now, advance }) => {
    app.sensor("reading", telemetry(now() - 1));
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Live");
    advance(8 * 3600000 + 1);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await expect(page.getByRole("alert")).toContainText("Session expired");
    await expect(page.locator("#dashboard")).toBeHidden();
    await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  });
});

test("30-day chart uses real API code with 43,200 historical rows and renders Alarm safely", { timeout: 30000 }, async () => {
  await scenario(async ({ page, app, login, now }) => {
    const timestamp = now();
    const seeded = app.sensor("seed", telemetry(timestamp - 1000));
    assert.equal(seeded.ok, true);
    const sheet = app.sheets.get("Sensor_History");
    const original = sheet.rows[1];
    for (let minute = 1; minute < 43200; minute++) {
      const row = [...original];
      row[0] = timestamp - minute * 60000;
      row[4] = "history-" + minute;
      row[7] = minute === 20001 ? 1.25 : minute === 20002 ? 18.75 : 6 + minute % 5 / 2;
      sheet.rows.push(row);
    }
    const message = '<img src=x onerror="globalThis.injected=true">';
    const alarm = app.post({ action: "device-alarm", device_token: fakeDeviceToken(), record_id: "case-alarm",
      data: { device_id: config.deviceId, boot_id: "boot-a", timestamp_ms: timestamp,
        alarm_code: "TEST", message, active: true } });
    assert.equal(alarm.ok, true);
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Live");
    const history = page.waitForResponse((response) => response.request().postDataJSON()?.seconds === 2592000);
    await page.getByRole("button", { name: "30D" }).click();
    const { points } = await (await history).json();
    assert.equal(points.length, 480);
    assert.ok(points.some((point) => point.value === 1.25) && points.some((point) => point.value === 18.75));
    assert.ok(points[0].time <= timestamp - 29 * 86400000);
    await expect(page.locator("#series")).toHaveAttribute("d", /^M.*L/);
    await page.locator("#alarms summary").click();
    await expect(page.locator("#alarm-list")).toContainText(message);
    await expect(page.locator("#active-alarms")).toContainText("1 active");
    assert.equal(await page.evaluate(() => globalThis.injected), undefined);
  }, { viewport: { width: 375, height: 812 } });
});

test("explicit lock BUSY is retried by the Website with one ID and authoritative readback", {timeout: 15000}, async () => {
  let app, accepted;
  const ids = [];
  await scenario(async ({page, app: server, login, now}) => {
    app = server;
    const state = {...telemetry(now(), { mode_auto: false }), alarm_active:false};
    assert.ok(app.sensor("busy-initial", state).ok);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = {command_protocol_version:1, device_id:config.deviceId, device_token:fakeDeviceToken(),
      boot_id:state.boot_id, connection_id:"busy-link"};
    assert.ok(app.post({...device, action:"device-command-poll", timestamp_ms:now(), poll_seq:0, state}).ok);
    await page.goto(pageUrl);
    await login();
    const system = page.locator("#hz");
    await expect(system).toBeEnabled();
    await system.click();
    await expect.poll(() => accepted?.status).toBe("queued");
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    await expect(system).toHaveText("50 Hz");
    const delivery = app.post({...device, action:"device-command-poll", timestamp_ms:now(), poll_seq:1, state});
    assert.equal(delivery.command.command_id, ids[0]);
    state.freq_select = 60;
    assert.equal(app.post({...device, action:"device-command-ack", command_id:ids[0],
      status:"applied", timestamp_ms:now(), executed_at_ms:now(), state}).status, "applied");
    await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
    await expect(system).toHaveText("60 Hz");
  }, {override: async (request) => {
    if (request.action !== "command-submit") return;
    ids.push(request.command_id);
    if (ids.length === 1) {
      const lock = app.context.LockService.getScriptLock();
      assert.ok(lock.tryLock());
      try { return app.post(request); } finally { lock.releaseLock(); }
    }
    const result = app.post(request);
    accepted = result.command;
    return result;
  }});
});


test("Login recovers from a transient production health transport failure without sending password", async () => {
  let checks = 0;
  await scenario(async ({page, calls}) => {
    await page.goto(pageUrl);
    await expect(page.getByRole("button", {name:"Login"})).toBeEnabled({timeout:10000});
    assert.equal(checks, 2);
    assert.deepEqual(calls, []);
  }, {health: async route => {
    if (++checks === 1) {
      await route.abort("timedout");
      return false;
    }
  }});
});

test("wrong production revision remains blocked and is not retried", async () => {
  let checks = 0;
  await scenario(async ({page, calls}) => {
    await page.goto(pageUrl);
    await expect(page.getByRole("alert")).toContainText("configuration is unavailable");
    await expect(page.getByRole("button", {name:"Login"})).toBeDisabled();
    assert.equal(checks, 1);
    assert.deepEqual(calls, []);
  }, {health: () => {
    checks++;
    return {ok:true,transport:"https-telemetry",protocol_version:1,environment:"production",
      spreadsheet_sha256:"5ffe3e7ce24eee392528db5786546be25f76bbc4fb6b3aeb4717fbf12019a207",production_revision:"wrong-revision"};
  }});
});

test("persistent production health failure stops after three attempts and leaves Login disabled", async () => {
  let checks = 0;
  await scenario(async ({page, calls}) => {
    await page.goto(pageUrl);
    await expect(page.getByRole("alert")).toContainText("configuration is unavailable", {timeout:10000});
    assert.equal(checks, 3);
    await expect(page.getByRole("button", {name:"Login"})).toBeDisabled();
    assert.deepEqual(calls, []);
  }, {health: async route => {
    checks++;
    await route.fulfill({status:503, body:"temporary", headers:{"access-control-allow-origin":"*"}});
    return false;
  }});
});


test("historical alarm activations do not remain active after clear or reboot", async () => {
  await scenario(async ({page, app, login, now}) => {
    const reading=telemetry(now(), {boot_id:"current-boot"});
    assert.equal(app.sensor("alarm-current-reading",reading).ok,true);
    const at=now();
    const record=(id,boot,code,active,timestamp)=>app.post({action:"device-alarm",device_token:fakeDeviceToken(),record_id:id,
      data:{device_id:config.deviceId,boot_id:boot,alarm_code:code,message:id,active,timestamp_ms:timestamp}});
    assert.equal(record("past-active","past-boot","DO_LOW",true,at-4000).ok,true);
    assert.equal(record("legacy-active","current-boot","SYSTEM_ALARM",true,at-3000).ok,true);
    assert.equal(record("pressure-start","current-boot","PRESSURE_LOW",true,at-2000).ok,true);
    assert.equal(record("pressure-clear","current-boot","PRESSURE_LOW",false,at-1000).ok,true);
    assert.equal(record("current-active","current-boot","DO_HIGH",true,at-500).ok,true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#status")).toContainText("Live");
    await page.locator("#alarms summary").click();
    await expect(page.locator("#active-alarms")).toHaveText("(1 active)");
    for(const message of ["past-active","legacy-active","pressure-start"]) {
      await expect(page.locator("#alarm-list li").filter({hasText:message})).toContainText("Triggered");
    }
    await expect(page.locator("#alarm-list li").filter({hasText:"pressure-clear"})).toContainText("Cleared");
    await expect(page.locator("#alarm-list li").filter({hasText:"current-active"})).toContainText("Active");
  });
});

test("readiness refresh waits for a renewed heartbeat before issuing a single command", { timeout: 25000 }, async () => {
  let server, device, state, heartbeat, reads = 0;
  await scenario(async ({ page, app, login, now, calls }) => {
    server = app;
    state = { ...telemetry(now(), { pressure_bar: 9 }), alarm_active: true };
    assert.equal(app.sensor("readiness-recovery", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "renewed-link" };
    let seq = 0;
    heartbeat = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#system")).toHaveText("OFF");
    await expect(page.locator("#status")).toContainText("Control link unavailable or busy");
    const submitted = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit", { timeout: 12000 });
    await page.locator("#system").click();
    assert.equal((await (await submitted).json()).command.status, "queued");
    const delivery = heartbeat().command;
    assert.equal(delivery.field, "system_enabled");
    assert.equal(delivery.value, true);
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
      status: "rejected", reason: "PRESSURE_HIGH", timestamp_ms: now(), executed_at_ms: now(), state }).status, "rejected");
    await expect(page.locator("#status")).toContainText("(PRESSURE_HIGH)");
    await expect(page.locator("#system")).toHaveText("OFF");
    assert.equal(calls.filter(action => action === "command-submit").length, 1);
  }, { override: request => {
    if (request.action !== "latest") return;
    if (++reads === 3) assert.equal(heartbeat().ok, true);
    return server.post(request);
  }});
});

test("unknown frontend state refreshes on click without guessing an ON command", async () => {
  await scenario(async ({ page, app, login, now, calls }) => {
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#status")).toContainText("Waiting for ESP32 telemetry");
    const state = { ...telemetry(now()), alarm_active: false };
    assert.equal(app.sensor("initial-recovered", state).ok, true);
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "initial-recovery" };
    assert.equal(app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: 0, state }).ok, true);
    await page.locator("#system").click();
    await expect(page.locator("#system")).toHaveText("OFF");
    await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
    assert.equal(calls.filter(action => action === "command-submit").length, 0);
  });
});


test("near-expiry heartbeat and slow response recover with a bounded second read", { timeout: 25000 }, async () => {
  let server, heartbeat, advanceClock, reads = 0;
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    server = app; advanceClock = advance;
    const state = { ...telemetry(now(), { mode_auto: false }), alarm_active: false };
    assert.equal(app.sensor("latency-initial", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "latency-link" };
    let seq = 0;
    heartbeat = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(heartbeat().ok, true);
    advance(26000);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    await expect(page.locator("#status")).toContainText("Control link unavailable or busy");
    const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
    await page.locator("#hz").click();
    assert.equal((await (await pending).json()).command.status, "queued");
    const delivery = heartbeat().command;
    assert.equal(delivery.field, "freq_select"); assert.equal(delivery.value, 60);
    state.freq_select = 60;
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
      status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
    await expect(page.locator("#hz")).toHaveText("60 Hz");
    assert.equal(calls.filter(action => action === "command-submit").length, 1);
  }, { override: async request => {
    if (request.action !== "latest") return;
    if (++reads === 3) { advanceClock(4000); assert.equal(heartbeat().ok, true); }
    const response = server.post(request);
    if (reads <= 2) await new Promise(resolve => setTimeout(resolve, 1200));
    return response;
  }});
});

test("a replacement boot requires a fresh user click and automatically restores command readiness", async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    let state = { ...telemetry(now()), alarm_active: false };
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    assert.equal(app.sensor("old-boot", state).ok, true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#system")).toHaveText("OFF");
    advance(1000);
    state = { ...telemetry(now(), { boot_id: "replacement-boot", pressure_bar: 0.1 }), alarm_active: true };
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "replacement-link" };
    let seq = 0;
    const heartbeat = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(heartbeat().ok, true);
    assert.equal(app.sensor("replacement-boot", state).ok, true);
    await page.locator("#system").click();
    await expect(page.locator("#status")).toContainText("ESP32 restarted. Review the current state and press again");
    await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
    assert.equal(calls.filter(action => action === "command-submit").length, 0);
    const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
    await page.locator("#system").click();
    assert.equal((await (await pending).json()).command.status, "queued");
    const delivery = heartbeat().command;
    assert.equal(delivery.boot_id, state.boot_id);
    assert.equal(delivery.connection_id, device.connection_id);
    assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
      status: "rejected", reason: "PRESSURE_LOW", timestamp_ms: now(), executed_at_ms: now(), state }).status, "rejected");
    await expect(page.locator("#status")).toContainText("(PRESSURE_LOW)");
    assert.equal(calls.filter(action => action === "command-submit").length, 1);
  });
});

test("explicit BUSY for START is never automatically resubmitted", async () => {
  let submits = 0;
  await scenario(async ({ page, app, login, now }) => {
    const state = { ...telemetry(now()), alarm_active: false };
    assert.equal(app.sensor("on-busy", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "on-busy-link" };
    assert.equal(app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: 0, state }).ok, true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#system")).toHaveText("OFF");
    await page.locator("#system").click();
    await expect(page.locator("#status")).toContainText("Google server is busy");
    await page.waitForTimeout(1900);
    assert.equal(submits, 1);
    await expect(page.locator("#system")).toHaveText("OFF");
    assert.equal(app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: 1, state }).command, null);
  }, { override: request => {
    if (request.action === "command-submit") { submits++; return { ok: false, error: "BUSY" }; }
  }});
});

test("STOP supersedes a START during readiness recovery without sending the old ON", { timeout: 20000 }, async () => {
  let server, heartbeat, reads = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await scenario(async ({ page, app, login, now, calls }) => {
      server = app;
      const state = { ...telemetry(now()), alarm_active: true };
      assert.equal(app.sensor("stop-recovery", state).ok, true);
      app.props.set("COMMAND_CONTROL_ENABLED", "true");
      const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
        boot_id: state.boot_id, connection_id: "stop-recovery-link" };
      let seq = 0;
      heartbeat = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
      await page.goto(pageUrl); await login();
      await expect(page.locator("#system")).toHaveText("OFF");
      await page.locator("#system").click();
      await expect.poll(() => reads).toBe(2);
      assert.equal(heartbeat().ok, true);
      const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
      await page.locator("#system").click();
      assert.equal((await (await pending).json()).command.status, "queued");
      const delivery = heartbeat().command;
      assert.equal(delivery.value, false);
      release();
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
        status: "applied", timestamp_ms: now(), executed_at_ms: now(), state }).status, "applied");
      await expect(page.locator("#status")).toContainText("Command confirmed by ESP32");
      assert.equal(calls.filter(action => action === "command-submit").length, 1);
      assert.equal(heartbeat().command, null);
    }, { override: async (request, route) => {
      if (request.action !== "latest") return;
      if (++reads === 2) {
        const stale = server.post(request);
        await held;
        await route.fulfill({ json: stale, headers: { "access-control-allow-origin": "*" } }).catch(() => {});
        return false;
      }
    }});
  } finally { release(); }
});


test("explicit quota exhaustion retains the sixty-second cooldown even when operators press controls", async () => {
  let quota = false;
  await scenario(async ({ page, app, login, now, calls }) => {
    const state = { ...telemetry(now(), { mode_auto: false }), alarm_active: false };
    assert.equal(app.sensor("readiness-quota", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    assert.equal(app.post({ action: "device-command-poll", command_protocol_version: 1, device_id: config.deviceId,
      device_token: fakeDeviceToken(), boot_id: state.boot_id, connection_id: "readiness-quota", timestamp_ms: now(), poll_seq: 0, state }).ok, true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    quota = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator("#status")).toContainText("Retrying HTTPS");
    const before = calls.filter(action => action === "latest").length;
    await page.locator("#system").click();
    await expect(page.locator("#status")).toContainText("Google service quota exhausted");
    await page.locator("#mode").click();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    assert.equal(calls.filter(action => action === "latest").length, before);
    assert.equal(calls.filter(action => action === "command-submit").length, 0);
  }, { override: request => request.action === "latest" && quota ? { ok: false, error: "QUOTA_EXHAUSTED" } : undefined });
});


test("V3 observed 23725 ms heartbeat gap recovers when the second read crosses renewal", { timeout: 30000 }, async () => {
  const gap = 23725;
  let server, heartbeat, advanceClock, nowClock, firstHeartbeatAt, firstReadFinished, reads = 0;
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    server = app; advanceClock = advance; nowClock = now;
    const state = { ...telemetry(now(), { mode_auto: false }), alarm_active: false };
    assert.equal(app.sensor("v3-observed-gap", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "v3-observed-gap" };
    let seq = 0;
    heartbeat = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    await page.goto(pageUrl); await login();
    await expect(page.locator("#hz")).toHaveText("50 Hz");
    await expect(page.locator("#status")).toContainText("Control link unavailable or busy");
    firstHeartbeatAt = now();
    assert.equal(heartbeat().ok, true);
    // The displayed state has not been polled again during this 14.5s interval.
    await page.clock.install({ time: new Date(now()) });
    advance(14500);
    await page.clock.fastForward(14500);
    const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit", { timeout: 22000 });
    await page.locator("#hz").click();
    assert.equal((await (await pending).json()).command.status, "queued");
    const delivery = heartbeat().command;
    assert.equal(delivery.field, "freq_select");
    assert.equal(delivery.value, 60);
    state.freq_select = 60;
    const stamp = now();
    const ack = { ...device, action: "device-command-ack", command_id: delivery.command_id,
      status: "applied", timestamp_ms: stamp, executed_at_ms: stamp, state };
    assert.equal(app.post(ack).status, "applied");
    assert.equal(app.post(ack).status, "applied"); // repeat an ACK whose response was lost
    await expect(page.locator("#hz")).toHaveText("60 Hz");
    assert.equal(calls.filter(action => action === "command-submit").length, 1);
    assert.equal(heartbeat().command, null);
  }, { override: async request => {
    if (request.action !== "latest") return;
    if (++reads === 2) {
      // Request-side latency: the server snapshots its lease at age 21s,
      // leaving 7s but less than the 6.5s RTT + 1.5s safety margin.
      await new Promise(resolve => setTimeout(resolve, 6500));
      advanceClock(6500);
      const result = server.post(request);
      firstReadFinished = Date.now();
      return result;
    }
    if (reads === 3) {
      const since = Date.now() - firstReadFinished;
      if (nowClock() - firstHeartbeatAt + since >= gap) {
        advanceClock(gap - (nowClock() - firstHeartbeatAt));
        assert.equal(heartbeat().ok, true);
      } else {
        advanceClock(since);
        const stale = server.post(request);
        await new Promise(resolve => setTimeout(resolve, 4500));
        return stale;
      }
    }
    return server.post(request);
  }});
});


test("stale sensor telemetry with a fresh matching heartbeat keeps all mode-permitted controls usable", { timeout: 60000 }, async () => {
  await scenario(async ({ page, app, login, now, advance, calls }) => {
    const reading = telemetry(now(), { mode_auto: false, system_enabled: true, do_mg_l: null,
      ph: null, temperature_c: null, pressure_bar: null, voltage_v: null, current_a: null,
      power_w: null, energy_kwh: null, line_frequency_hz: null, power_factor: null });
    assert.equal(app.sensor("late-sensor-history", reading).ok, true);
    advance(161000);
    const state = { ...reading, alarm_active: true };
    app.props.set("COMMAND_CONTROL_ENABLED", "true");
    const device = { command_protocol_version: 1, device_id: config.deviceId, device_token: fakeDeviceToken(),
      boot_id: state.boot_id, connection_id: "sensor-history-late" };
    let seq = 0;
    const poll = () => app.post({ ...device, action: "device-command-poll", timestamp_ms: now(), poll_seq: seq++, state });
    assert.equal(poll().ok, true);
    await page.goto(pageUrl); await login();
    await expect(page.locator("#do")).toHaveValue("");
    await expect(page.locator("#system")).toHaveText("ON");
    await expect(page.locator("#active-alarms")).toHaveText("(Alarm active)");
    const cases = [
      ["manual", "vfd_manual", true, "OFF", "ON"],
      ["hz", "freq_select", 60, "50 Hz", "60 Hz"],
      ["limit-min", "do_min", 4.5, "4", "4.5"],
      ["limit-max", "do_max", 8.5, "8", "8.5"],
      ["mode", "mode_auto", true, "Manual", "Auto"],
      ["system", "system_enabled", false, "ON", "OFF"],
      ["system", "system_enabled", true, "OFF", "ON"],
      ["mode", "mode_auto", false, "Auto", "Manual"],
    ];
    let count = 0;
    for (const [id, field, value, previous, current, reason] of cases) {
      await expect(page.locator("#status")).not.toContainText("Control link unavailable or busy");
      const input = page.locator("#" + id), typed = id.startsWith("limit-");
      await expect(input).toBeEnabled();
      const pending = page.waitForResponse(response => response.request().postDataJSON()?.action === "command-submit");
      if (typed) { await input.fill(String(value)); await input.press("Enter"); }
      else await input.click();
      assert.equal((await (await pending).json()).command.status, "queued");
      await expect(page.locator("#status")).toContainText("Waiting for ESP32 acknowledgement");
      if (typed) await expect(input).toHaveValue(previous); else await expect(input).toHaveText(previous);
      const delivery = poll().command;
      assert.equal(delivery.field, field);
      assert.equal(delivery.value, value);
      if (!reason) {
        state[field] = value;
        if (field === "mode_auto" || (field === "system_enabled" && !value)) state.vfd_manual = false;
      }
      const status = reason ? "rejected" : "applied";
      assert.equal(app.post({ ...device, action: "device-command-ack", command_id: delivery.command_id,
        status, ...(reason ? { reason } : {}), timestamp_ms: now(), executed_at_ms: now(), state }).status, status);
      await expect(page.locator("#status")).toContainText(reason ? "(" + reason + ")" : "Command confirmed by ESP32");
      if (reason) await expect(page.locator("#status")).not.toContainText("Command confirmed by ESP32");
      if (typed) await expect(input).toHaveValue(current); else await expect(input).toHaveText(current);
      if (state.mode_auto) {
        await expect(page.locator("#manual")).toBeDisabled();
        await expect(page.locator("#hz")).toBeDisabled();
      }
      await expect(page.locator("#do")).toHaveValue("");
      assert.equal(calls.filter(action => action === "command-submit").length, ++count);
      assert.equal(poll().command, null);
      advance(100);
    }
  });
});

test("rapid Manual settings suppress repeated toggles and queue independent and superseding absolute settings", async () => {
  await scenario(async ({ page, app, now, advance, login, calls }) => {
    const state = { ...telemetry(now(), { mode_auto:false }), alarm_active:true };
    app.sensor("rapid-controls",state);
    app.props.set("COMMAND_CONTROL_ENABLED","true");
    const device = { command_protocol_version:1, device_id:config.deviceId, device_token:fakeDeviceToken(),
      boot_id:state.boot_id, connection_id:"rapid-controls" };
    let seq=0;
    const poll=()=>app.post({...device,action:"device-command-poll",timestamp_ms:now(),poll_seq:seq++,state});
    const submit=async (action) => {
      const pending=page.waitForResponse(response=>response.request().postDataJSON()?.action==="command-submit");
      await action();
      const reply=await (await pending).json();
      assert.equal(reply.command?.status,"queued",JSON.stringify(reply));
      return reply.command;
    };
    poll();
    await page.goto(pageUrl);
    await login();
    await expect(page.locator("#hz")).toBeEnabled();
    const frequency=await submit(()=>page.locator("#hz").click());
    await page.locator("#hz").click();
    assert.equal(calls.filter(action=>action==="command-submit").length,1);
    const changeMin=async value=>{
      await page.locator("#limit-min").fill(String(value));
      await page.locator("#limit-min").press("Enter");
    };
    advance(10);
    const first=await submit(()=>changeMin(5));
    advance(10);
    const second=await submit(()=>changeMin(5.5));
    const ledger=app.context.commandItems_(app.context.PropertiesService.getScriptProperties());
    assert.equal(ledger.items.find(item=>item.command_id===first.command_id).reason,"SUPERSEDED");
    for(const [expected,field,value] of [[frequency,"freq_select",60],[second,"do_min",5.5]]) {
      const delivery=poll().command;
      assert.equal(delivery.command_id,expected.command_id);
      state[field]=value;
      assert.equal(app.post({...device,action:"device-command-ack",command_id:delivery.command_id,
        status:"applied",timestamp_ms:now(),executed_at_ms:now(),state}).status,"applied");
    }
    await expect(page.locator("#status")).toContainText("confirmed by ESP32 state readback");
    await expect(page.locator("#hz")).toHaveText("60 Hz");
    await expect(page.locator("#limit-min")).toHaveValue("5.5");
    assert.equal(poll().command,null);
    assert.equal(calls.filter(action=>action==="command-submit").length,3);
  });
});


test("Rapid Auto then ON queues both commands in order", async () => {
  await scenario(async ({ page, app, now, advance, login, calls }) => {
    const state = { ...telemetry(now(), {
      system_enabled: false, mode_auto: false,
      vfd_manual: false, motor_running: false, valve_open: false
    }), alarm_active: true };

    assert.equal(app.sensor("rapid-auto-on", state).ok, true);
    app.props.set("COMMAND_CONTROL_ENABLED", "true");

    const device = {
      command_protocol_version: 1,
      device_id: config.deviceId,
      device_token: fakeDeviceToken(),
      boot_id: state.boot_id,
      connection_id: "rapid-auto-on"
    };

    let seq = 0;
    const poll = () => app.post({ ...device,
      action: "device-command-poll", timestamp_ms: now(),
      poll_seq: seq++, state
    });

    const submit = async (id) => {
      const pending = page.waitForResponse(
        r => r.request().postDataJSON()?.action === "command-submit",
        { timeout: 10000 }
      );
      await page.locator("#" + id).click();
      const reply = await (await pending).json();
      assert.equal(reply.command?.status, "queued", JSON.stringify(reply));
      return reply.command;
    };

    assert.equal(poll().ok, true);
    await page.goto(pageUrl);
    await login();

    await expect(page.locator("#mode")).toHaveText("Manual");
    await expect(page.locator("#system")).toHaveText("OFF");

    const auto = await submit("mode");
    advance(10);
    const start = await submit("system");

    assert.notEqual(auto.command_id, start.command_id);

    for (const [expected, field, value] of [
      [auto, "mode_auto", true],
      [start, "system_enabled", true]
    ]) {
      const delivered = poll().command;
      assert.equal(delivered.command_id, expected.command_id);
      assert.equal(delivered.field, field);
      assert.equal(delivered.value, value);
      state[delivered.field] = delivered.value;

      assert.equal(app.post({ ...device,
        action: "device-command-ack",
        command_id: delivered.command_id,
        status: "applied", timestamp_ms: now(),
        executed_at_ms: now(), state
      }).status, "applied");
    }

    await expect(page.locator("#mode")).toHaveText("Auto");
    await expect(page.locator("#system")).toHaveText("ON");

    assert.equal(poll().command, null);
    assert.equal(calls.filter(x => x === "command-submit").length, 2);
  });
});
