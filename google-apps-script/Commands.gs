const COMMAND_PROPERTY = "EEEM12_COMMANDS_V1";
const BENCH_CONTROL_REVISION = "bench-control-4-latency-3";
const CONTROL_PRESENCE = "eeem12-control-presence-v1";
const CONTROL_EMPTY = "eeem12-no-pending-command-latency-3";
const CONTROL_FAST = "eeem12-recent-accepted-command-latency-3";
const FAST_POLL_MS = 6000;
const FAST_WINDOW_SECONDS = 45;
const QUICK_POLL_MS = 8000;
const BASE_POLL_MS = 12000;
const CONTROL_LINK_MS = 28000;
const COMMAND_WAIT_MS = 25000;
const COMMAND_EXECUTE_MS = 8000;
const COMMAND_ACK_GRACE_MS = 15000;
const COMMAND_KEEP_MS = 300000;
const COMMAND_LIMIT = 24;
const COMMAND_DAILY_LIMIT = 180;
const COMMAND_REPLAY_KEEP_MS = 100000; // ID acceptance is 90s + 5s future tolerance.
const COMMAND_NORMAL_BYTES = 7000;
const COMMAND_STOP_BYTES = 8000; // reserve space for the terminal ACK below 9 KB.
const COMMAND_DAY_MS = 86400000;
// Historical communication-error reason codes are valid only as an older
// device's reported ACK. Server submission/dispatch uses no sensor permissives.
const DEVICE_REASONS = ["ALARM_ACTIVE", "MODE_REQUIRED", "SYSTEM_STOPPED", "INVALID_STATE",
  "INVALID_VALUE", "EEPROM_FAILURE", "STATE_CONFLICT", "READBACK_MISMATCH", "STOP_PRIORITY",
  "DO_SAFETY_LOW", "PRESSURE_LOW", "PRESSURE_HIGH", "SENSOR_DISCONNECTED", "PZEM_ERROR",
  "VFD_ERROR", "WIFI_DISCONNECTED", "SENSOR_NOT_READY", "POWER_NOT_READY"];

function commandState_(state) {
  // alarm_active reports controller alarm state (safety-blocking conditions on current firmware).
  // The controller decides operational permissives; command delivery does not gate on this flag.
  const switches = ["system_enabled", "mode_auto", "vfd_manual", "motor_running", "valve_open", "alarm_active"];
  if (!object_(state) || !switches.every((key) => typeof state[key] === "boolean") ||
      ![50, 60].includes(state.freq_select) || !limit_(state.do_min) || !limit_(state.do_max) ||
      state.do_min >= state.do_max) fail_("BAD_CONTROL_STATE");
  const data = { freq_select: state.freq_select, do_min: state.do_min, do_max: state.do_max };
  for (const key of switches) data[key] = state[key];
  return data;
}

function commandPresence_(now) {
  const cached = CacheService.getScriptCache().get(CONTROL_PRESENCE);
  const presence = cached ? JSON.parse(cached) : null;
  return presence && presence.seen_at_ms <= now && now < presence.valid_until_ms ? presence : null;
}

function commandLink_(body, expected) {
  return body.boot_id === expected.boot_id && body.connection_id === expected.connection_id;
}

function commandEnabled_(props) {
  if (props.getProperty("COMMAND_CONTROL_ENABLED") === "true") return;
  CacheService.getScriptCache().remove(CONTROL_PRESENCE);
  fail_("CONTROL_DISABLED");
}

function commandItems_(props) {
  const ledger = getState_(props, COMMAND_PROPERTY);
  return Array.isArray(ledger.items) ? ledger : { items: [], window_start_ms: 0, count: 0 };
}

function saveCommands_(props, ledger) {
  // All ledger mutations and poll lookups run under the same script lock.
  // A missing cache entry always requires checking the authoritative ledger.
  CacheService.getScriptCache().remove(CONTROL_EMPTY);
  props.setProperty(COMMAND_PROPERTY, JSON.stringify(ledger));
}

function commandStatus_(item, now) {
  if (item.status === "queued" && now >= item.expires_at_ms) return "expired";
  if (item.status === "dispatched" && now >= item.ack_deadline_ms) return "timed_out";
  return item.status;
}

function commandPublic_(item, now) {
  return {
    command_id: item.command_id, status: commandStatus_(item, now), expires_at_ms: item.expires_at_ms,
    ack_deadline_ms: item.ack_deadline_ms, created_at_ms: item.created_at_ms,
    ...(item.reason ? { reason: item.reason } : {}),
    ...(item.status === "applied" && item.readback ? { readback: {
      ...item.readback, field: item.field, boot_id: item.boot_id, connection_id: item.connection_id,
    } } : {}),
  };
}

function commandValue_(field, value) {
  if (["system_enabled", "mode_auto", "vfd_manual"].includes(field) && typeof value === "boolean") return;
  if (field === "freq_select" && [50, 60].includes(value)) return;
  if (["do_min", "do_max"].includes(field) && limit_(value)) return;
  fail_("BAD_COMMAND");
}

function commandThreshold_(field, value, state) {
  return field === "do_min" ? value < state.do_max : field === "do_max" ? value > state.do_min : true;
}

function sameSetting_(left, right) {
  return finite_(left) && finite_(right) ? Math.abs(left - right) <= 1e-5 : left === right;
}

function isStop_(item) {
  return item.field === "system_enabled" && item.value === false;
}

function fitCommandLedger_(ledger, stop, now) {
  const maxItems = COMMAND_LIMIT + (stop ? 1 : 0);
  const maxBytes = stop ? COMMAND_STOP_BYTES : COMMAND_NORMAL_BYTES;
  // All journal strings are validated ASCII IDs, field names, or fixed reasons.
  // Retain results for five minutes when space allows. A terminal entry older
  // than 100s cannot be replayed because its issue ID is outside the 90s window.
  while (ledger.items.length > maxItems || JSON.stringify(ledger).length > maxBytes) {
    const index = ledger.items.findIndex(item => {
      const status = commandStatus_(item, now);
      return status !== "queued" && status !== "dispatched" &&
        (stop || now - item.created_at_ms >= COMMAND_REPLAY_KEEP_MS);
    });
    if (index < 0) fail_("COMMAND_LIMIT");
    const removed = ledger.items.splice(index, 1)[0];
    if (stop) {
      // STOP may retire an older completed entry to make room even during
      // bursts. Fence its issued ID before removing its deduplication record.
      const issued = Number(removed.command_id.slice(0, 13));
      if (isStop_(removed)) {
        if (issued >= now - 90000) {
          if (!Array.isArray(ledger.retired_stop_ids)) ledger.retired_stop_ids = [];
          ledger.retired_stop_ids.push(removed.command_id);
        }
      } else ledger.last_stop_request_ms = Math.max(ledger.last_stop_request_ms || 0, issued);
    }
  }
}

function commandSubmit_(props, body, now) {
  const session = requireSession_(props, body.session_token, now);
  commandEnabled_(props);
  const id = typeof body.command_id === "string" && /^(\d{13})-[0-9a-f]{32}$/.exec(body.command_id);
  if (!id || +id[1] < now - 90000 || +id[1] > now + 5000) fail_("BAD_COMMAND_ID");
  commandValue_(body.field, body.value);
  const ledger = commandItems_(props);
  ledger.items = ledger.items.filter((item) => now < item.created_at_ms + COMMAND_KEEP_MS);
  for (const item of ledger.items) item.status = commandStatus_(item, now);
  const existing = ledger.items.find((item) => item.command_id === body.command_id);
  if (existing) {
    if (existing.owner !== session.key || !commandLink_(body, existing) ||
        existing.field !== body.field || existing.value !== body.value || existing.expected !== body.expected) {
      fail_("COMMAND_CONFLICT");
    }
    return { ok: true, command: commandPublic_(existing, now) };
  }
  // A BUSY retry may arrive later than the original click. Never extend its window.
  const expiry = Math.min(now + COMMAND_WAIT_MS, +id[1] + COMMAND_WAIT_MS);
  if (now >= expiry) fail_("BAD_COMMAND_ID");
  const presence = commandPresence_(now);
  if (!presence || !commandLink_(body, presence)) fail_("DEVICE_OFFLINE");
  const stop = isStop_(body);
  if (!stop && +id[1] <= (ledger.last_stop_request_ms || 0)) fail_("STOP_PRIORITY");
  ledger.retired_stop_ids = (ledger.retired_stop_ids || []).filter(retired => Number(retired.slice(0, 13)) >= now - 90000);
  if (stop && ledger.retired_stop_ids.includes(body.command_id)) fail_("STOP_PRIORITY");
  if (stop ? typeof body.expected !== "boolean" : !sameSetting_(presence.state[body.field], body.expected))
    fail_("STATE_CHANGED");
  if (!commandThreshold_(body.field, body.value, presence.state)) fail_("BAD_COMMAND");
  const active = ledger.items.filter((item) => ["queued", "dispatched"].includes(item.status));
  if (active.some((item) => !stop || isStop_(item))) fail_("COMMAND_BUSY");
  if (!ledger.window_start_ms || now >= ledger.window_start_ms + COMMAND_DAY_MS) {
    ledger.window_start_ms = now;
    ledger.count = 0;
  }
  // Normal commands are budgeted; an authenticated STOP is prioritized even
  // when the normal daily allowance or journal capacity has been reached.
  if (!stop && ledger.count >= COMMAND_DAILY_LIMIT) fail_("COMMAND_LIMIT");
  for (const item of active) {
    item.status = "cancelled";
    item.reason = "STOP_PRIORITY";
  }
  if (stop) {
    ledger.last_stop_request_ms = Math.max(ledger.last_stop_request_ms || 0, now, +id[1]);

  }
  const item = {
    command_id: body.command_id, boot_id: presence.boot_id, connection_id: presence.connection_id,
    field: body.field, value: body.value, expected: body.expected, owner: session.key, created_at_ms: now,
    expires_at_ms: expiry, ack_deadline_ms: expiry + COMMAND_ACK_GRACE_MS,
    status: "queued",
  };
  ledger.items.push(item);
  if (!stop) ledger.count++;
  fitCommandLedger_(ledger, stop, now);
  saveCommands_(props, ledger);
  // At most one bounded burst per newly accepted command; status reads and retries
  // of an existing ID never extend the burst or consume a new command slot.
  CacheService.getScriptCache().put(CONTROL_FAST, "1", FAST_WINDOW_SECONDS);
  return { ok: true, command: commandPublic_(item, now) };
}

function newCommandPresence_(body, now) {
  if (!id_(body.boot_id) || !id_(body.connection_id) || !epoch_(body.timestamp_ms) ||
      body.timestamp_ms < now - 10000 || body.timestamp_ms > now + 5000 ||
      !Number.isSafeInteger(body.poll_seq) || body.poll_seq < 0) fail_("BAD_CONTROL_LINK");
  return {
    boot_id: body.boot_id, connection_id: body.connection_id, poll_seq: body.poll_seq,
    seen_at_ms: now, valid_until_ms: now + CONTROL_LINK_MS, state_at_ms: body.timestamp_ms,
    state: commandState_(body.state),
  };
}

function storePresence_(presence) {
  CacheService.getScriptCache().put(CONTROL_PRESENCE, JSON.stringify(presence), 35);
}

function pollCadence_(cache, presence, usual) {
  // Retain a longer history opportunity every fourth poll during an active burst.
  return presence.poll_seq % 4 !== 0 && cache.get(CONTROL_FAST) === "1" ? FAST_POLL_MS : usual;
}

function commandPoll_(props, body, now) {
  const prior = commandPresence_(now);
  const presence = newCommandPresence_(body, now);
  if (prior && (body.timestamp_ms < prior.state_at_ms ||
      (commandLink_(body, prior) && body.poll_seq <= prior.poll_seq))) fail_("BAD_CONTROL_LINK");
  const cache = CacheService.getScriptCache();
  if (cache.get(CONTROL_EMPTY) === "1") return pollReply_(presence, null, now, pollCadence_(cache, presence, QUICK_POLL_MS));
  const ledger = commandItems_(props);
  let changed = false;
  for (const candidate of ledger.items) {
    const status = commandStatus_(candidate, now);
    if (status !== candidate.status) {
      candidate.status = status;
      changed = true;
    }
  }
  const item = ledger.items.find((candidate) => ["queued", "dispatched"].includes(candidate.status));
  let command = null;
  if (item) {
    if (!prior || !commandLink_(body, prior) || !commandLink_(body, item)) {
      item.status = "cancelled";
      item.reason = "LINK_CHANGED";
    } else if (item.status === "queued") {
      const owner = getState_(props, SESSION_PROPERTY)[item.owner];
      if (!validSession_(owner, now)) {
        item.status = "cancelled";
        item.reason = "SESSION_REVOKED";
      } else if (!isStop_(item) && !sameSetting_(presence.state[item.field], item.expected)) {
        item.status = "rejected";
        item.reason = "STATE_CHANGED";
      } else if (!commandThreshold_(item.field, item.value, presence.state)) {
        item.status = "rejected";
        item.reason = "THRESHOLD_CHANGED";
      } else {
        item.status = "dispatched";
        item.dispatched_at_ms = now;
        item.execution_deadline_ms = Math.min(now + COMMAND_EXECUTE_MS, item.expires_at_ms);
        changed = true;
      }
    }
    // The POST can dispatch successfully while the ContentService response is lost.
    // Re-deliver the same ID on this link only, within the original execution window.
    if (item.status === "dispatched" && now < item.execution_deadline_ms &&
        (isStop_(item) || sameSetting_(presence.state[item.field], item.expected)) &&
        validSession_(getState_(props, SESSION_PROPERTY)[item.owner], now)) {
      command = {
        command_id: item.command_id, boot_id: item.boot_id, connection_id: item.connection_id,
        field: item.field, value: item.value, expected: item.expected, execute_before_ms: item.execution_deadline_ms,
        ack_deadline_ms: item.ack_deadline_ms,
      };
    }
    changed = changed || item.status !== "dispatched";
  }
  if (changed) saveCommands_(props, ledger);
  if (!ledger.items.some((candidate) => ["queued", "dispatched"].includes(candidate.status)))
    cache.put(CONTROL_EMPTY, "1", 60);
  return pollReply_(presence, command, now, pollCadence_(cache, presence, command ? QUICK_POLL_MS : BASE_POLL_MS));
}

function pollReply_(presence, command, now, delay) {
  storePresence_(presence);
  console.info(JSON.stringify({ event: "bench-poll", boot_id: presence.boot_id,
    connection_id: presence.connection_id, poll_seq: presence.poll_seq, server_time_ms: now,
    state_age_ms: now - presence.state_at_ms, dispatched: command ? command.command_id : null,
    execute_before_ms: command ? command.execute_before_ms : null }));
  return { ok: true, server_time_ms: now, poll_seq: presence.poll_seq, command, poll_after_ms: delay,
    bench_control_revision: BENCH_CONTROL_REVISION };
}

function commandAck_(props, body, now) {
  if (!["applied", "rejected"].includes(body.status) || !epoch_(body.executed_at_ms) ||
      !epoch_(body.timestamp_ms) || body.timestamp_ms < body.executed_at_ms || body.timestamp_ms > now + 5000) {
    fail_("BAD_ACK");
  }
  if (body.status === "rejected" ? !DEVICE_REASONS.includes(body.reason) : body.reason !== undefined) fail_("BAD_ACK");
  const ledger = commandItems_(props);
  const item = ledger.items.find((candidate) => candidate.command_id === body.command_id);
  if (!item || !commandLink_(body, item)) fail_("COMMAND_NOT_FOUND");
  const state = commandState_(body.state);
  const fingerprint = digest_(JSON.stringify([body.status, (body.reason == null ? null : body.reason), body.executed_at_ms, body.timestamp_ms, state]));
  if (item.ack) {
    if (item.ack !== fingerprint) fail_("COMMAND_CONFLICT");
    return { ok: true, command_id: item.command_id, status: item.status, bench_control_revision: BENCH_CONTROL_REVISION };
  }
  const presence = commandPresence_(now);
  // An ACK proves a decision already made. A cache lapse alone must not erase it.
  // A replacement live link and an item cancelled by that link still fence the ACK.
  if ((presence && !commandLink_(body, presence)) || commandStatus_(item, now) !== "dispatched" ||
      body.executed_at_ms < Math.max(item.created_at_ms, item.dispatched_at_ms - 5000) ||
      body.executed_at_ms >= item.execution_deadline_ms) fail_("COMMAND_EXPIRED");
  const actual = state[item.field];
  if (body.status === "applied" && !sameSetting_(actual, item.value)) fail_("BAD_ACK");
  item.ack = fingerprint;
  item.status = body.status;
  if (body.status === "rejected") item.reason = body.reason;
  else item.readback = { value: actual, state_at_ms: body.timestamp_ms, executed_at_ms: body.executed_at_ms };
  saveCommands_(props, ledger);
  if (presence && body.timestamp_ms >= presence.state_at_ms) {
    presence.state_at_ms = body.timestamp_ms;
    presence.state = state;
    storePresence_(presence);
  }
  console.info(JSON.stringify({ event: "bench-ack", command_id: item.command_id, connection_id: item.connection_id,
    status: item.status, reason: (item.reason == null ? null : item.reason), server_time_ms: now, executed_at_ms: body.executed_at_ms }));
  return { ok: true, command_id: item.command_id, status: item.status, bench_control_revision: BENCH_CONTROL_REVISION };
}

function commandApi_(props, body) {
  if (body.device_id !== DEVICE_ID || body.command_protocol_version !== 1) fail_("BAD_COMMAND");
  if (body.action === "command-status") {
    // Authorize every status read against the authoritative session property.
    // A whole ledger snapshot is read-only; command processing still owns the lock.
    const now = Date.now();
    const session = requireSession_(props, body.session_token, now);
    const item = commandItems_(props).items.find((candidate) => candidate.command_id === body.command_id);
    return { ok: true, command: item && item.owner === session.key ? commandPublic_(item, now) : null };
  }
  return withLock_(body.action, () => {
    const now = Date.now();
    if (body.action === "command-submit") return commandSubmit_(props, body, now);
    requireDevice_(props, body.device_token);
    commandEnabled_(props);
    return body.action === "device-command-poll" ? commandPoll_(props, body, now) : commandAck_(props, body, now);
  });
}
