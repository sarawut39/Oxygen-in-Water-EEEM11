export const sensors = [
  "do_mg_l", "ph", "temperature_c", "pressure_bar", "voltage_v", "current_a",
  "power_w", "energy_kwh", "line_frequency_hz", "power_factor", "vfd_frequency_hz",
] as const;
const switches = ["system_enabled", "motor_running", "valve_open", "mode_auto", "vfd_manual"] as const;
export const historySeconds = [600, 3600, 43200, 86400, 604800, 2592000] as const;
export const pollIntervalMs = 20_000;
export const staleAfterMs = 120_000;
export const offlineAfterMs = 150_000;
const futureToleranceMs = 5_000;

export type Reading = {
  protocol_version: 1; device_id: string; boot_id: string; timestamp_ms: number; seq: number;
  freq_select: 50 | 60; do_min: number; do_max: number;
} & Record<(typeof sensors)[number], number | null> & Record<(typeof switches)[number], boolean>;

// alarm_active reports controller alarms, including monitoring notifications.
// The ESP32 evaluates the specific motion permissives and returns its own ACK.
export type ControlState = Pick<Reading, "system_enabled" | "mode_auto" | "vfd_manual" | "motor_running" |
  "valve_open" | "freq_select" | "do_min" | "do_max"> & { alarm_active: boolean };
export type ControlField = Exclude<keyof ControlState, "motor_running" | "valve_open" | "alarm_active">;
export type ControlPresence = {
  boot_id: string; connection_id: string; seen_at_ms: number; valid_until_ms: number;
  state_at_ms: number; poll_seq?: number; state: ControlState;
};

export type Latest = { serverTime: number; receivedAt: number; reading: Reading; control?: ControlPresence } |
  { serverTime: number; receivedAt: null; reading: null; control?: ControlPresence };

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const epoch = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
export const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value);

const limit = (value: unknown): value is number => finite(value) && value >= 0 && value <= 20;

export function parseReading(value: unknown, deviceId: string): Reading | null {
  if (!isObject(value) || value.protocol_version !== 1 || value.device_id !== deviceId ||
      !validId(value.boot_id) || !epoch(value.timestamp_ms) ||
      typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 0 ||
      !sensors.every((name) => value[name] === null || finite(value[name])) ||
      !switches.every((name) => typeof value[name] === "boolean") ||
      (value.freq_select !== 50 && value.freq_select !== 60) ||
      !limit(value.do_min) || !limit(value.do_max) || value.do_min >= value.do_max) return null;
  return value as Reading;
}

export function parseLatest(value: unknown, deviceId: string): Latest | null {
  if (!isObject(value) || !epoch(value.server_time_ms)) return null;
  const serverTime = value.server_time_ms;
  const control = parseControl(value.control, serverTime);
  if (value.reading === null && value.received_at_ms === null) return { serverTime, receivedAt: null, reading: null, ...(control ? { control } : {}) };
  const reading = parseReading(value.reading, deviceId);
  if (!reading || !epoch(value.received_at_ms) || value.received_at_ms > serverTime + futureToleranceMs ||
      reading.timestamp_ms > value.received_at_ms + futureToleranceMs) {
    // Discard malformed sensor telemetry without discarding a separately
    // validated heartbeat. Wrong device/protocol identity still fails closed.
    if (control && isObject(value.reading) && value.reading.device_id === deviceId &&
        value.reading.protocol_version === 1) {
      return { serverTime, receivedAt: null, reading: null, control };
    }
    return null;
  }
  return { serverTime, receivedAt: value.received_at_ms, reading, ...(control ? { control } : {}) };
}

function parseControl(value: unknown, now: number): ControlPresence | null {
  if (!isObject(value) || !validId(value.boot_id) || !validId(value.connection_id) ||
      !epoch(value.seen_at_ms) || value.seen_at_ms > now || !epoch(value.valid_until_ms) ||
      value.valid_until_ms !== value.seen_at_ms + 28000 || value.valid_until_ms <= now ||
      !epoch(value.state_at_ms) || value.state_at_ms > now + futureToleranceMs ||
      !isObject(value.state)) return null;
  const state = value.state;
  if (!switches.every((key) => typeof state[key] === "boolean") || typeof state.alarm_active !== "boolean" ||
      (state.freq_select !== 50 && state.freq_select !== 60) ||
      !limit(state.do_min) || !limit(state.do_max) || state.do_min >= state.do_max) return null;
  return {
    boot_id: value.boot_id, connection_id: value.connection_id, seen_at_ms: value.seen_at_ms,
    valid_until_ms: value.valid_until_ms, state_at_ms: value.state_at_ms,
    ...(typeof value.poll_seq === "number" && Number.isSafeInteger(value.poll_seq) && value.poll_seq >= 0
      ? { poll_seq: value.poll_seq } : {}),
    state: { system_enabled: state.system_enabled as boolean, mode_auto: state.mode_auto as boolean,
      vfd_manual: state.vfd_manual as boolean, motor_running: state.motor_running as boolean,
      valve_open: state.valve_open as boolean, freq_select: state.freq_select, do_min: state.do_min, do_max: state.do_max,
      alarm_active: state.alarm_active },
  };
}

export class DeviceState {
  private online: boolean | null = null;
  private sample?: Latest;
  private lastAcceptedReading?: Reading;
  private discardTelemetry = false;
  private observedAt = 0;
  private responseLatencyMs = 0;
  private confirmedControl?: ControlPresence;

  disconnected() {
    this.online = false;
  }

  accept(latest: Latest, now: number, responseLatencyMs = 0) {
    const previous = this.lastAcceptedReading;
    const reading = latest.reading;
    const regressed = !!(previous && reading && (reading.timestamp_ms < previous.timestamp_ms ||
      (reading.boot_id === previous.boot_id && reading.seq < previous.seq) ||
      (reading.boot_id !== previous.boot_id && reading.timestamp_ms === previous.timestamp_ms)));
    if (regressed && !latest.control) return false;
    const changed = !regressed && reading !== null && (!previous || previous.boot_id !== reading.boot_id ||
      previous.seq !== reading.seq || previous.timestamp_ms !== reading.timestamp_ms);
    if (this.sample && latest.serverTime < this.sample.serverTime) return false;
    const priorControl = this.sample?.control;
    const nextControl = latest.control;
    if (priorControl && nextControl && (nextControl.seen_at_ms < priorControl.seen_at_ms || (priorControl.boot_id === nextControl.boot_id &&
        (nextControl.state_at_ms < priorControl.state_at_ms ||
          (nextControl.connection_id === priorControl.connection_id && nextControl.poll_seq !== undefined &&
            priorControl.poll_seq !== undefined && nextControl.poll_seq < priorControl.poll_seq))))) return false;
    this.online = true;
    if (nextControl) {
      this.confirmedControl = nextControl;
    } else if (reading?.boot_id !== this.confirmedControl?.boot_id) {
      this.confirmedControl = undefined;
    }
    this.discardTelemetry = regressed;
    if (reading && !regressed) this.lastAcceptedReading = reading;
    this.sample = latest;
    this.observedAt = now;
    this.responseLatencyMs = responseLatencyMs;
    return changed;
  }

  isCurrent(latest: Latest) {
    return this.sample === latest;
  }

  controls(now: number) {
    // Sensor telemetry and the authenticated controller heartbeat have independent lifetimes.
    if (this.online !== true || !this.sample?.control) return null;
    const serverTime = this.sample.serverTime + Math.max(0, now - this.observedAt);
    const link = this.sample.control;
    if (serverTime + this.responseLatencyMs + 1_500 >= link.valid_until_ms) return null;
    return { ...link, serverTime };
  }

  settingConflict(field: ControlField, link: ControlPresence) {
    const reading = this.sample?.reading;
    if (this.discardTelemetry || !reading || reading.boot_id !== link.boot_id || reading.timestamp_ms <= link.state_at_ms) return false;
    const fields: ControlField[] = field === "do_min" || field === "do_max" ? ["do_min", "do_max"] : [field];
    return fields.some((key) => !sameControlValue(reading[key], link.state[key]));
  }

  display(reading: Reading | null, now?: number) {
    if (!reading && now !== undefined) {
      const control = this.controls(now);
      // Display only the confirmed controller fields when sensor history is stale.
      return control ? { ...control.state, boot_id: control.boot_id } : null;
    }
    const confirmed = this.confirmedControl;
    return reading && confirmed && confirmed.boot_id === reading.boot_id &&
      confirmed.state_at_ms >= reading.timestamp_ms ? { ...reading, ...confirmed.state } : reading;
  }

  view(now: number) {
    if (this.online === null) return { status: "checking", reading: null } as const;
    if (!this.online) return { status: "offline", reading: null } as const;
    if (this.discardTelemetry) return { status: "stale", reading: null } as const;
    if (!this.sample?.reading) return { status: "checking", reading: null } as const;
    const { serverTime, receivedAt, reading, control } = this.sample;
    if (control && control.boot_id !== reading.boot_id) return { status: "stale", reading: null } as const;
    const estimatedServerTime = serverTime + Math.max(0, now - this.observedAt);
    if (estimatedServerTime - receivedAt >= offlineAfterMs) return { status: "offline", reading: null } as const;
    if (estimatedServerTime - reading.timestamp_ms >= staleAfterMs) return { status: "stale", reading: null } as const;
    return { status: "live", reading } as const;
  }
}

export function sameControlValue(a: unknown, b: unknown) {
  return finite(a) && finite(b) ? Math.abs(a - b) <= 1e-5 : a === b;
}

export function controlRejection(field: ControlField, value: boolean | number, state: ControlState) {
  // AUTO owns frequency and RUN; actual equipment safety remains the controller's responsibility.
  if (field === "freq_select" && value !== 50 && value !== 60) return "INVALID_VALUE";
  if ((field === "vfd_manual" || field === "freq_select") && state.mode_auto) return "MODE_REQUIRED";
  if (field === "do_min" || field === "do_max") {
    if (!limit(value)) return "INVALID_VALUE";
    if (field === "do_min" ? value >= state.do_max : value <= state.do_min) return "THRESHOLD_CHANGED";
  }
  return null;
}
