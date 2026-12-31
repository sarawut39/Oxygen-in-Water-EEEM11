import "./style.css";
import { loadConfig, type Config } from "./config.ts";
import { addLivePoint, clearChart, drawChart, el, onLimitSliderChange, onRangeChange, range, render, setHistory } from "./dashboard-view.ts";
import { HistoryApi, sessionError, type CommandResult, type HistoryAlarm, type AlarmStatus, type Session } from "./history-api.ts";
import { submitAfterBusy } from "./busy-retry.ts";
import { DeviceState, controlRejection, epoch, isObject, pollIntervalMs, sameControlValue, type ControlField } from "./protocol.ts";

type PendingCommand = { field: ControlField; value: boolean | number; cancel: AbortController; submitted: boolean };

type DashboardSession = {
  api: HistoryApi;
  credentials: Session;
  deviceId: string;
  device: DeviceState;
  lastConfirmedControl?: NonNullable<ReturnType<DeviceState["controls"]>>;
  lifetime: AbortController;
  pollTimer?: ReturnType<typeof setTimeout>;
  pending?: AbortController;
  historyRequest?: AbortController;
  alarmRequest?: AbortController;
  readFailed: boolean;
  networkOffline?: boolean;
  quotaBlockedUntil?: number;
  nextPoll: number;
  refreshAfter: number;
  alarms: HistoryAlarm[];
  currentAlarms: AlarmStatus[];
  commandPending?: PendingCommand;
  pendingCommands: Set<PendingCommand>;
  lastCommandIssueTime?: number;
  commandRefreshRequired?: boolean;
  commandMessage?: string;
};

const passwordInput = el<HTMLInputElement>("website-password");
const visibility = el<HTMLButtonElement>("access-visibility");
const submit = el<HTMLButtonElement>("access-submit");
const details = el<HTMLDetailsElement>("alarms");
const controlInputs = ["system", "mode", "manual", "hz", "slider-min", "slider-max", "limit-min", "limit-max"]
  .map((id) => el<HTMLButtonElement | HTMLInputElement>(id));
const time = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Bangkok", dateStyle: "medium", timeStyle: "medium",
});
let config: Config | undefined;
let active: DashboardSession | undefined;
let loginAttempt = 0;
let loggingIn = false;

function loginMessage(message = "") {
  el("access-error").textContent = message;
  el("access-error").hidden = !message;
}

function clearLoginInput() {
  passwordInput.value = "";
  passwordInput.type = "password";
  visibility.textContent = "Show";
}

function updateDashboard() {
  const session = active;
  if (!session) return;
  const now = performance.now();
  const view = session.device.view(now);
  renderControlStatus(session, view.status);
  const confirmed = session.device.display(view.reading, now);
  const liveControl = session.device.controls(now);

  if (liveControl) session.lastConfirmedControl = liveControl;

  const staleControl = !confirmed && !session.networkOffline ? session.lastConfirmedControl : undefined;

  const displayed = confirmed ?? (staleControl
    ? { ...staleControl.state, boot_id: staleControl.boot_id }
    : null);

  if (staleControl) {
    el("status").textContent += " | Last confirmed control state (STALE)";
  }
  const manualDisabled = confirmed?.mode_auto === true || [...session.pendingCommands].some(command => command.field === "mode_auto") ||
    (!!session.commandRefreshRequired && !session.commandPending);
  for (const control of controlInputs) {
    control.disabled = (!!staleControl && control.id.startsWith("slider-")) || ((control.id === "manual" || control.id === "hz") && manualDisabled);
  }
  render(displayed);
  el("clock").textContent = time.format(Date.now()) + " ICT";
}

function renderControlStatus(session: DashboardSession, connection: ReturnType<DeviceState["view"]>["status"]) {
  const control = session.device.controls(performance.now());
  const enabled = !session.readFailed && !!control && !session.commandPending &&
    !session.commandRefreshRequired && !document.hidden;
  const status = el("status");
  status.dataset.state = connection;
  status.dataset.pending = session.commandPending ? session.commandPending.field : "";
  status.textContent = {
    checking: session.readFailed ? "Offline • HTTPS connection unavailable" : control
      ? "Sensor telemetry unavailable • ESP32 control link active" : "Waiting for ESP32 telemetry",
    offline: session.readFailed ? "Offline • HTTPS connection unavailable" : control
      ? "Stale data • Waiting for fresh ESP32 telemetry" : "Offline • ESP32 has stopped reporting",
    stale: "Stale data • Waiting for fresh ESP32 telemetry",
    live: "Live • ESP32 telemetry",
  }[connection] + (session.readFailed && (connection === "live" || connection === "stale")
    ? " • Retrying HTTPS" : "") +
    (enabled ? "" : " • Control link unavailable or busy") +
    (session.commandMessage ? " • " + session.commandMessage : "");
}

function renderAlarms() {
  const session = active;
  const now = performance.now();
  const view = session?.device.view(now);
  const boot = !session?.readFailed ? (view?.status === "live" ? view.reading.boot_id :
    session?.device.controls(now)?.boot_id) : undefined;
  const current = new Map<string, AlarmStatus>();
  for (const alarm of session?.currentAlarms ?? []) {
    if (alarm.boot_id !== boot || alarm.alarm_code === "SYSTEM_ALARM") continue;
    const previous = current.get(alarm.alarm_code);
    if (!previous || alarm.timestamp_ms > previous.timestamp_ms) current.set(alarm.alarm_code, alarm);
  }
  const count = [...current.values()].filter(alarm => alarm.active).length;
  const reportedAlarm = !!boot && session?.device.controls(now)?.state.alarm_active === true;
  el("active-alarms").textContent = count ? "(" + count + " active)" : reportedAlarm ? "(Alarm active)" : "";
  if (!details.open) return;
  el("alarm-list").replaceChildren(...(session?.alarms ?? []).map((alarm) => {
    const row = document.createElement("li");
    const latest = current.get(alarm.alarm_code);
    const isActive = alarm.active && latest?.active && latest.boot_id === alarm.boot_id &&
      latest.timestamp_ms === alarm.timestamp_ms;
    row.textContent = time.format(alarm.timestamp_ms) + " ICT ? " + alarm.alarm_code +
      " ? " + (alarm.active ? isActive ? "Active" : "Triggered" : "Cleared") + " ? " + alarm.message;
    return row;
  }));
}

function logout(message = "", leaving = false) {
  const session = active;
  active = undefined;
  ++loginAttempt;
  if (session) {
    clearTimeout(session.pollTimer);
    session.lifetime.abort();
    session.pending?.abort();
    const token = session.credentials.token;
    session.credentials.token = "";
    if (token) void session.api.logout(token, leaving).catch(() => {
      if (!leaving && !active && el("login").hidden === false) {
        loginMessage("Signed out locally. Session revocation could not be confirmed.");
      }
    });
  }
  loggingIn = false;
  clearLoginInput();
  passwordInput.disabled = visibility.disabled = false;
  el("login").hidden = false;
  el("dashboard").hidden = true;
  el("alarm-status").textContent = "";
  for (const control of controlInputs) control.disabled = true;
  render(null);
  renderAlarms();
  clearChart();
  submit.disabled = !config;
  loginMessage(message);
  if (!leaving) passwordInput.focus();
}

const rejectedCommands: Record<string, string> = {
  BUSY: "Google server is busy. Command was not confirmed; review the current state",
  DEVICE_OFFLINE: "Command blocked: ESP32 control link unavailable",
  CONTROL_DISABLED: "Command blocked: server control disabled",
  COMMAND_BUSY: "Another command is pending",
  COMMAND_LIMIT: "Command limit reached. System STOP remains available",
  QUOTA_EXHAUSTED: "Google service quota exhausted. ESP32 control is temporarily unavailable",
  STOP_PRIORITY: "Command cancelled by a newer STOP",
  BAD_COMMAND: "Command rejected: invalid setting",
  BAD_COMMAND_ID: "Command rejected: request expired",
  COMMAND_CONFLICT: "Command conflict",
  STATE_CHANGED: "Setting changed at ESP32. Refreshing confirmed state; review and press again",
  STATE_CONFLICT: "Command rejected: the setting changed before ESP32 could apply it",
  ALARM_ACTIVE: "Command rejected by ESP32: an alarm is active",
  DO_SAFETY_LOW: "Command rejected by ESP32: DO below the independent safety limit",
  PRESSURE_LOW: "Command rejected by ESP32: pressure below the safety limit",
  PRESSURE_HIGH: "Command rejected by ESP32: pressure above the safety limit",
  SENSOR_DISCONNECTED: "Command rejected by ESP32: sensor disconnected or invalid",
  PZEM_ERROR: "Command rejected by ESP32: power meter communication fault",
  VFD_ERROR: "Command rejected by ESP32: VFD fault",
  WIFI_DISCONNECTED: "Command rejected by ESP32: Wi-Fi fault",
  SENSOR_NOT_READY: "Command rejected by ESP32: safety sensor readings are not ready",
  POWER_NOT_READY: "Command rejected by ESP32: power measurements are not ready",
  MODE_REQUIRED: "Manual RUN and frequency selection require MANUAL mode",
  SYSTEM_STOPPED: "Command rejected by ESP32: the system is OFF",
  INVALID_STATE: "Command rejected: the current ESP32 state does not allow this change",
  INVALID_VALUE: "Invalid value: enter a number from 0 to 20 mg/L for a DO limit",
  THRESHOLD_CHANGED: "DO Min must be lower than DO Max",
  EEPROM_FAILURE: "Command rejected: ESP32 could not save the setting to EEPROM",
  READBACK_MISMATCH: "Command could not be confirmed from ESP32 state readback",
};
const commandMessages: Partial<Record<CommandResult["status"], string>> = {
  applied: "Command confirmed by ESP32",
  rejected: "Command rejected by ESP32 or its current settings",
  cancelled: "Command cancelled: control link or session changed",
  expired: "Command expired before delivery",
  timed_out: "Command expired without a confirmed ESP32 result",
};

async function sendCommand(field: ControlField, select: (current: boolean | number) => boolean | number) {
  const pressed = performance.now();
  const pressedAtUtc = Date.now();
  const session = active;
  if (!session) return;
  if (Date.now() >= session.credentials.expiresAt) { logout("Session expired. Sign in again."); return; }
  const tell = (message: string) => { session.commandMessage = message; updateDashboard(); };
  if (session.networkOffline || document.hidden) { tell("ESP32 control link unavailable. Command was not sent"); return; }
  if (pressed < (session.quotaBlockedUntil ?? 0)) { tell(rejectedCommands.QUOTA_EXHAUSTED); return; }
  let link = session.readFailed || session.commandRefreshRequired && !session.commandPending ? null : session.device.controls(pressed);
  const shown = session.device.display(session.device.view(pressed).reading, pressed);
  const pendingForField = [...session.pendingCommands].filter(command => command.field === field);
  const previous = pendingForField.at(-1);
  const pendingStop = [...session.pendingCommands].some(command => command.field === "system_enabled" && command.value === false);
  if (link && session.device.settingConflict(field, link)) link = null;
  const initialIssueTime = link?.serverTime;
  if (!shown) {
    // An unknown displayed value cannot define a safe toggle intent. Refresh only.
    if (!session.commandPending) await poll(session);
    if (active === session && !session.commandPending) tell(session.device.controls(performance.now())
      ? "ESP32 is ready. Review the current state and press again" : "ESP32 is not ready. Command was not sent");
    return;
  }
  const startPending = previous?.field === "system_enabled" && previous.value === true;
  if ((field === "vfd_manual" || field === "freq_select") && (link?.state.mode_auto ||
      [...session.pendingCommands].some(command => command.field === "mode_auto"))) {
    tell(rejectedCommands.MODE_REQUIRED); return;
  }
  const expected = link?.state[field] ?? shown[field];
  const value = field === "system_enabled" && startPending ? false : select(expected);
  const stop = field === "system_enabled" && value === false;
  if (pendingStop || !stop && previous && sameControlValue(previous.value, value)) {
    tell(previous?.field === field && sameControlValue(previous.value, value)
      ? "Same command already pending; waiting for ESP32 acknowledgement"
      : "Another command is pending or refreshing its state"); return;
  }
  // Allow independent fields and confirmed submissions of absolute settings to
  // overlap. Toggles still use confirmed state and never guess a second ON.
  const absoluteSetting = field === "do_min" || field === "do_max";
  if (!stop && (session.pendingCommands.size >= 6 ||
      previous && (!absoluteSetting || !previous.submitted || pendingForField.length >= 2) ||
      session.commandPending && !link)) {
    tell("Another command is pending or refreshing its state"); return;
  }
  if (link) {
    const blocked = !stop && session.device.settingConflict(field, link) ? "STATE_CONFLICT" : controlRejection(field, value, link.state);
    if (blocked) { tell(rejectedCommands[blocked]); return; }
    if (!stop && sameControlValue(value, expected)) { tell("ESP32 already reports this setting"); return; }
  }
  if (stop) {
    for (const command of session.pendingCommands) command.cancel.abort();
    session.pendingCommands.clear();
  }
  // Own the next readiness read. A background response must not overwrite the
  // state used to authorize this click or a newer priority STOP.
  clearTimeout(session.pollTimer);
  session.pending?.abort();
  session.pending = undefined;
  const pendingCommand: PendingCommand = { field, value, cancel: new AbortController(), submitted: false };
  session.pendingCommands.add(pendingCommand);
  session.commandPending = pendingCommand;
  if (field === "mode_auto") {
    el<HTMLButtonElement>("manual").disabled = true;
    el<HTMLButtonElement>("hz").disabled = true;
  }
  session.historyRequest?.abort();
  session.alarmRequest?.abort();
  session.commandMessage = stop ? "STOP pending • Waiting for ESP32 acknowledgement" : "Pending • Waiting for ESP32 acknowledgement";
  renderControlStatus(session, session.device.view(pressed).status);
  requestAnimationFrame(() => requestAnimationFrame(() => console.info("Bench UI pending", {
    field, paint_ms: Math.round(performance.now() - pressed),
  })));
  const timeout = AbortSignal.timeout(42_000);
  const signal = AbortSignal.any([session.lifetime.signal, pendingCommand.cancel.signal, timeout]);
  let submissionStarted = false;
  try {
    if (!link) {
      // At most two read-only requests within the original click window. A
      // temporarily missing heartbeat can be renewed without repeating a command.
      const readinessSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      const readinessDeadline = pressed + 20_000;
      let retryDelay = 2000;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) {
          // Reserve time for the second read within the original click window.
          const delay = Math.min(retryDelay, Math.max(0, readinessDeadline - performance.now() - 2500));
          await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
        if (readinessSignal.aborted || performance.now() >= readinessDeadline || active !== session ||
            !session.pendingCommands.has(pendingCommand) || session.networkOffline || document.hidden) break;
        const started = performance.now();
        try {
          const latest = await session.api.latest(session.credentials.token, session.deviceId, readinessSignal);
          if (readinessSignal.aborted || active !== session || !session.pendingCommands.has(pendingCommand) ||
              session.networkOffline || document.hidden) break;
          const receivedAt = performance.now();
          session.device.accept(latest, receivedAt, receivedAt - started);
          if (!session.device.isCurrent(latest)) continue;
          session.readFailed = false;
          const newestBoot = latest.control?.boot_id ?? latest.reading?.boot_id;
          if (newestBoot && newestBoot !== shown.boot_id) {
            tell("ESP32 restarted. Review the current state and press again"); return;
          }
          link = session.device.controls(receivedAt);
          if (link) { session.commandRefreshRequired = false; break; }
          // Allow a near-expiry heartbeat time to renew before the final read.
          // This does not authorize a command or extend the old lease.
          if (latest.control) retryDelay = Math.max(2000,
            Math.min(5000, latest.control.valid_until_ms - latest.serverTime));
        } catch (error) {
          if (readinessSignal.aborted || active !== session || !session.pendingCommands.has(pendingCommand)) break;
          if (error instanceof Error && (error.message === sessionError || error.message === "QUOTA_EXHAUSTED")) throw error;
          session.readFailed = true;
        }
      }
      if (active !== session || !session.pendingCommands.has(pendingCommand)) return;
      if (!link || link.boot_id !== shown.boot_id || readinessSignal.aborted || performance.now() >= readinessDeadline ||
          session.networkOffline || document.hidden) { tell("ESP32 is not ready. Command was not sent"); return; }
      if (!stop && (!sameControlValue(link.state[field], expected) || session.device.settingConflict(field, link))) {
        tell(rejectedCommands.STATE_CONFLICT); return;
      }
      const blocked = controlRejection(field, value, link.state);
      if (blocked) { tell(rejectedCommands[blocked]); return; }
      if (!stop && sameControlValue(value, expected)) { tell("ESP32 already reports this setting"); return; }
    }
    if (signal.aborted || session.networkOffline || document.hidden || active !== session ||
        !session.pendingCommands.has(pendingCommand) || Date.now() >= session.credentials.expiresAt) return;
    const clickIssueTime = Math.floor(initialIssueTime ?? link.serverTime - (performance.now() - pressed));
    // A fresh heartbeat can move an estimated server clock backwards by a few
    // milliseconds. Keep this session's issued click IDs ordered.
    const issueTime = Math.max(clickIssueTime, (session.lastCommandIssueTime ?? 0) + 1);
    session.lastCommandIssueTime = issueTime;
    const id = `${issueTime}-${crypto.randomUUID().replaceAll("-", "")}`;
    session.commandRefreshRequired = true;
    submissionStarted = true;
    const originalLink = link;
    const submitStarted = performance.now();
    const originalDeadline = Math.min(link.valid_until_ms, clickIssueTime + 25_000) - 1500;
    let outcome: CommandResult | null = null;
    try {
      outcome = await submitAfterBusy(
        () => session.api.submitCommand(session.credentials.token, session.deviceId, id, originalLink, field, value, signal),
        signal,
        () => {
          if ((field === "system_enabled" || field === "vfd_manual") && value === true) return false;
          if (active !== session || !session.pendingCommands.has(pendingCommand) || session.readFailed || session.networkOffline ||
              document.hidden || Date.now() >= session.credentials.expiresAt ||
              originalLink.serverTime + performance.now() - submitStarted >= originalDeadline) return false;
          const current = session.device.controls(performance.now());
          return !!current && current.boot_id === originalLink.boot_id &&
            current.connection_id === originalLink.connection_id && current.serverTime < originalDeadline &&
            (stop || sameControlValue(current.state[field], originalLink.state[field]) &&
              !session.device.settingConflict(field, current)) &&
            !controlRejection(field, value, current.state);
        },
        () => tell("Google server busy. Retrying the same pending command"),
      );
      pendingCommand.submitted = true;
      console.info("Bench command", { command_id: id, field, status: outcome.status, connection_id: link.connection_id });
    } catch (error) {
      // A lost response may mean the server already accepted this ID. Query it without resubmitting.
      if (error instanceof Error && (error.message === sessionError || error.message in rejectedCommands)) throw error;
    }
    // Bound the status-read cost of one command even if Google is slow or unreachable.
    let statusBusy = 0;
    for (let attempt = 0; attempt < 24 && !signal.aborted && (!outcome || !commandMessages[outcome.status]); attempt++) {
      const interval = attempt < 6 ? (outcome?.status === "dispatched" ? 500 : 1000) : 2000;
      const delay = statusBusy ? Math.min(3000, interval + 250 * 2 ** statusBusy) : interval;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (signal.aborted) break;
      try {
        outcome = await session.api.commandStatus(session.credentials.token, session.deviceId, id, signal);
        statusBusy = 0;
        if (outcome) console.info("Bench command", { command_id: id, field, status: outcome.status });
      } catch (error) {
        if (error instanceof Error && (error.message === sessionError || error.message === "QUOTA_EXHAUSTED")) throw error;
        if (error instanceof Error && error.message === "BUSY") {
          statusBusy = Math.min(statusBusy + 1, 4);
          tell("Google server busy. Waiting for ESP32 confirmation");
        }
      }
    }
    if (session.commandPending !== pendingCommand) return;
    session.commandMessage = outcome && commandMessages[outcome.status] || "No acknowledgement from ESP32";
    if (outcome?.status === "applied") {
      const state = outcome.readback;
      const executedAt = isObject(state) ? state.executed_at_ms : undefined;
      const confirmed = isObject(state) && state.field === field && state.boot_id === link.boot_id &&
        state.connection_id === link.connection_id && sameControlValue(state.value, value) &&
        epoch(state.state_at_ms) && epoch(executedAt) && executedAt <= state.state_at_ms &&
        state.state_at_ms >= link.state_at_ms;
      session.commandMessage = confirmed ? "Command confirmed by ESP32 state readback" : rejectedCommands.READBACK_MISMATCH;
      if (confirmed) console.info("Bench command timing", { command_id: id, field,
        click_to_readback_ms: Math.round(performance.now() - pressed),
        click_to_controller_estimate_ms: executedAt - pressedAtUtc,
        submit_to_controller_ms: outcome.createdAt === undefined ? null : executedAt - outcome.createdAt,
      });
    }
    if (outcome?.status === "rejected" && outcome.reason && rejectedCommands[outcome.reason])
      session.commandMessage = rejectedCommands[outcome.reason] + " (" + outcome.reason + ")";
    if (outcome?.status === "cancelled" && outcome.reason === "LINK_CHANGED")
      session.commandMessage = "Command cancelled: ESP32 control link changed";
    if (outcome?.status === "cancelled" && outcome.reason === "SESSION_REVOKED")
      session.commandMessage = "Command cancelled: Website session revoked";
    if (outcome?.status === "cancelled" && outcome.reason === "SUPERSEDED")
      session.commandMessage = "Command replaced by a newer setting";
    if (outcome?.status === "cancelled" && outcome.reason === "STOP_PRIORITY")
      session.commandMessage = rejectedCommands.STOP_PRIORITY;
  } catch (error) {
    if (session.commandPending !== pendingCommand) return;
    if (sessionInvalid(error, session)) return;
    if (error instanceof Error && error.message === "QUOTA_EXHAUSTED") {
      session.quotaBlockedUntil = performance.now() + 60_000;
      session.readFailed = true;
    }
    session.commandMessage = error instanceof Error && rejectedCommands[error.message] ||
      (submissionStarted ? "No acknowledgement from ESP32" : "ESP32 is not ready. Command was not sent");
  } finally {
    if (active === session && session.pendingCommands.delete(pendingCommand)) {
      if (session.commandPending === pendingCommand) session.commandPending = [...session.pendingCommands].at(-1);
      updateDashboard();
      if (!session.commandPending) void poll(session);
    }
  }
}

function sessionInvalid(error: unknown, session: DashboardSession) {
  if (active !== session || !(error instanceof Error) || error.message !== sessionError) return false;
  logout("Session expired. Sign in again.");
  return true;
}

async function loadHistory() {
  const session = active;
  if (!session || document.hidden) return;
  session.historyRequest?.abort();
  const request = new AbortController();
  session.historyRequest = request;
  const signal = AbortSignal.any([request.signal, session.lifetime.signal]);
  try {
    const result = await session.api.history(session.credentials.token, range, signal);
    if (!signal.aborted && active === session) setHistory(result.points);
  } catch (error) {
    if (!signal.aborted && active === session && !sessionInvalid(error, session)) setHistory([], true);
  }
}

async function loadAlarms() {
  const session = active;
  if (!session || document.hidden) return;
  session.alarmRequest?.abort();
  const request = new AbortController();
  session.alarmRequest = request;
  const signal = AbortSignal.any([request.signal, session.lifetime.signal]);
  try {
    const result = await session.api.alarms(session.credentials.token, signal);
    if (signal.aborted || active !== session) return;
    session.alarms = result.alarms;
    session.currentAlarms = result.current;
    el("alarm-status").textContent = result.alarms.length ? "" : "No alarms in the last 30 days";
    renderAlarms();
  } catch (error) {
    if (!signal.aborted && active === session && !sessionInvalid(error, session)) {
      el("alarm-status").textContent = "Alarm history unavailable";
    }
  }
}

async function poll(session: DashboardSession) {
  if (active !== session || document.hidden || session.pending || session.commandPending) return;
  const quotaWait = (session.quotaBlockedUntil ?? 0) - performance.now();
  if (quotaWait > 0) {
    clearTimeout(session.pollTimer);
    session.pollTimer = setTimeout(() => { void poll(session); }, quotaWait);
    return;
  }
  const afterCommand = session.commandRefreshRequired && !session.commandPending;
  clearTimeout(session.pollTimer);
  const request = new AbortController();
  const startedAt = performance.now();
  session.pending = request;
  try {
    const latest = await session.api.latest(session.credentials.token, session.deviceId, request.signal);
    if (active !== session || request.signal.aborted) return;
    session.nextPoll = pollIntervalMs;
    const control = latest.control;
    console.info("Bench latest", control ? { boot_id: control.boot_id, connection_id: control.connection_id,
      poll_seq: control.poll_seq, seen_at_ms: control.seen_at_ms, server_time_ms: latest.serverTime } :
      { control: "absent", server_time_ms: latest.serverTime });
    const receivedAt = performance.now();
    const changed = session.device.accept(latest, receivedAt, receivedAt - startedAt);
    if (session.device.isCurrent(latest)) {
      session.readFailed = false;
      session.networkOffline = false;
      session.quotaBlockedUntil = undefined;
      if (afterCommand) session.commandRefreshRequired = false;
      if (session.device.controls(receivedAt) && (session.commandMessage === "ESP32 is not ready. Command was not sent" ||
          session.commandMessage === "ESP32 control link unavailable. Command was not sent" ||
          session.commandMessage === rejectedCommands.QUOTA_EXHAUSTED)) {
        session.commandMessage = "ESP32 is ready. Review the current state and press again";
      }
      if (changed) {
        const reading = session.device.view(performance.now()).reading;
        if (reading) addLivePoint(reading);
      }
    }
    if (!session.commandPending && performance.now() >= session.refreshAfter) {
      session.refreshAfter = performance.now() + 120_000;
      void loadHistory();
      void loadAlarms();
    }
  } catch (error) {
    if (active !== session || request.signal.aborted || sessionInvalid(error, session)) return;
    if (error instanceof Error && error.message === "QUOTA_EXHAUSTED") {
      session.quotaBlockedUntil = performance.now() + 60_000;
      session.nextPoll = 60_000;
    } else session.nextPoll = session.readFailed ? Math.min(session.nextPoll * 2, pollIntervalMs) : 2_000;
    session.readFailed = true;
  } finally {
    if (session.pending === request) session.pending = undefined;
    if (active === session && !request.signal.aborted && !document.hidden) {
      updateDashboard();
      renderAlarms();
      session.pollTimer = setTimeout(() => { void poll(session); }, session.nextPoll);
    }
  }
}

function resume() {
  const session = active;
  if (!session || document.hidden) return;
  if (Date.now() >= session.credentials.expiresAt) {
    logout("Session expired. Sign in again.");
    return;
  }
  session.refreshAfter = 0;
  void poll(session);
}

visibility.onclick = () => {
  passwordInput.type = passwordInput.type === "password" ? "text" : "password";
  visibility.textContent = passwordInput.type === "password" ? "Show" : "Hide";
};

el<HTMLFormElement>("access-login").onsubmit = async (event) => {
  event.preventDefault();
  const settings = config;
  if (!settings || loggingIn) return;
  passwordInput.disabled = visibility.disabled = submit.disabled = true;
  loggingIn = true;
  const attempt = ++loginAttempt;
  loginMessage();
  const api = new HistoryApi(settings.appsScriptUrl);
  const authorizing = api.login(passwordInput.value);
  clearLoginInput();
  try {
    const credentials = await authorizing;
    if (attempt !== loginAttempt) {
      void api.logout(credentials.token, true).catch(() => {});
      credentials.token = "";
      return;
    }
    active = {
      api, credentials, deviceId: settings.deviceId, device: new DeviceState(), lifetime: new AbortController(),
      pendingCommands: new Set(),
      readFailed: false, nextPoll: pollIntervalMs, refreshAfter: performance.now() + 60_000, alarms: [], currentAlarms: [],
    };
    el("login").hidden = true;
    el("dashboard").hidden = false;
    updateDashboard();
    void loadHistory();
    void loadAlarms();
    void poll(active);
  } catch (error) {
    if (attempt !== loginAttempt) return;
    const reason = error instanceof Error ? error.message : "";
    logout(reason === "AUTH_INVALID" ? "Password rejected." :
      reason === "RATE_LIMITED" ? "Too many attempts. Wait before trying again." :
        "HTTPS authentication is unavailable.");
  } finally {
    if (attempt === loginAttempt) loggingIn = false;
  }
};

el("system").onclick = () => { void sendCommand("system_enabled", (v) => !v); };
el("mode").onclick = () => { void sendCommand("mode_auto", (v) => !v); };
el("manual").onclick = () => { void sendCommand("vfd_manual", (v) => !v); };
el("hz").onclick = () => { void sendCommand("freq_select", (v) => v === 50 ? 60 : 50); };
for (const limit of ["min", "max"] as const) {
  onLimitSliderChange(limit, (value) => { void sendCommand(`do_${limit}`, () => value); });
  const input = el<HTMLInputElement>(`limit-${limit}`);
  input.onchange = () => {
    const text = input.value.trim();
    void sendCommand(`do_${limit}`, () => /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN);
  };
  input.onkeydown = (event) => {
    if (event.key === "Enter") { event.preventDefault(); input.blur(); }
  };
}
el("dashboard-logout").onclick = () => { logout(); };
onRangeChange(() => { void loadHistory(); });
details.ontoggle = () => { if (details.open) void loadAlarms(); renderAlarms(); };
document.addEventListener("visibilitychange", () => {
  if (!active) return;
  if (document.hidden) {
    clearTimeout(active.pollTimer);
    const pending = active.pending;
    active.pending = undefined;
    pending?.abort();
    active.historyRequest?.abort();
    active.alarmRequest?.abort();
  } else {
    resume();
  }
});
window.addEventListener("online", () => {
  if (active) active.networkOffline = false;
  resume();
});
window.addEventListener("offline", () => {
  if (!active) return;
  active.readFailed = true;
  active.networkOffline = true;
  active.device.disconnected();
  const pending = active.pending;
  active.pending = undefined;
  pending?.abort();
  updateDashboard();
  if (!document.hidden) {
    const session = active;
    clearTimeout(session.pollTimer);
    session.pollTimer = setTimeout(() => { void poll(session); }, pollIntervalMs);
  }
});
window.addEventListener("pagehide", () => { logout("", true); });

setInterval(() => {
  if (!active) return;
  if (Date.now() >= active.credentials.expiresAt) {
    logout("Session expired. Sign in again.");
    return;
  }
  if (document.hidden) return;
  updateDashboard();
  renderAlarms();
  drawChart();
}, 1000);

render(null);
drawChart();
void loadConfig().then(async (settings) => {
  await new HistoryApi(settings.appsScriptUrl).verifyTransport(() => loginMessage("HTTPS is temporarily unavailable. Retrying connection."));
  config = settings;
  loginMessage();
  submit.disabled = false;
}).catch(() => { loginMessage("The website configuration is unavailable. Refresh to retry."); });
