const COMMAND_PROPERTY = "EEEM12_COMMANDS_V1";
const BENCH_CONTROL_REVISION = "bench-control-4-latency-3";
const CONTROL_PRESENCE = "eeem12-control-presence-v1";
const LEGACY_CONTROL_EMPTY = "eeem12-no-pending-command-latency-3";
const LEGACY_CONTROL_LEDGER = "eeem12-command-status-ledger-v2";
const CONTROL_EMPTY = "eeem12-no-pending-command-rollback-guard-v1";
const CONTROL_LEDGER = "eeem12-command-status-ledger-rollback-guard-v1";
const CONTROL_CACHE_GUARD = "rollback-guard-v1";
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
const COMMAND_LIMIT = 64;
const COMMAND_ALIAS_BUCKET_MS = 10000;
const COMMAND_ALIAS_BUCKETS = 32;
const COMMAND_ALIAS_BYTES = 7900;
const COMMAND_RETIRED_STOP_LIMIT = 32;
const COMMAND_ROLLBACK_WAIT_MS = 100000; // 90s replay age plus 5s future tolerance and margin.
const COMMAND_GUARD_VERSION = 1;
const COMMAND_DAILY_LIMIT = 270;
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
  return decodeCommandLedger_(getState_(props, COMMAND_PROPERTY));
}

function commandStatusItems_(props) {
  const cache = CacheService.getScriptCache();
  // Historical writers invalidate the old idle key, even when they do not
  // understand the current status cache. Only this version sets our marker.
  const cached = cache.get(LEGACY_CONTROL_EMPTY) === CONTROL_CACHE_GUARD ? cache.get(CONTROL_LEDGER) : null;
  return cached ? decodeCommandLedger_(JSON.parse(cached)) : commandItems_(props);
}

function commandIssued_(id) {
  if (typeof id !== "string" || !/^\d{13}-[0-9a-f]{32}$/.test(id)) fail_("COMMAND_CONFLICT");
  return Number(id.slice(0, 13));
}

function ledgerTime_(value) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) fail_("COMMAND_CONFLICT");
  return value;
}

function decodeCommandLedger_(ledger) {
  if (!object_(ledger)) fail_("COMMAND_CONFLICT");
  if (!Array.isArray(ledger.items)) {
    if (Object.keys(ledger).length) fail_("COMMAND_CONFLICT");
    const empty = { items: [], window_start_ms: 0, count: 0 };
    Object.defineProperty(empty, "uninitialized", { value: true });
    return empty;
  }
  const packed = ledger.format === 2;
  if (ledger.format !== undefined && !packed) fail_("COMMAND_CONFLICT");
  // The unmodified object-format server can preserve unknown format metadata
  // while writing object records. Read a mixed journal without dropping IDs.
  const legacyWrite = ledger.rollback_guard_version === COMMAND_GUARD_VERSION &&
    (!packed || ledger.items.some(item => !Array.isArray(item)));
  if (packed && !Array.isArray(ledger.strings)) fail_("COMMAND_CONFLICT");
  ledger.items = ledger.items.map(item => Array.isArray(item) ? unpackCommand_(item, packed ? ledger : undefined) : item);
  delete ledger.format;
  delete ledger.strings;
  let greatestReplay = 0, greatestStop = 0;
  for (const item of ledger.items) {
    if (!object_(item) || !id_(item.boot_id) || !id_(item.connection_id) ||
        typeof item.owner !== "string" || !/^[0-9a-f]{64}$/.test(item.owner) ||
        !epoch_(item.created_at_ms) || !epoch_(item.expires_at_ms) || !epoch_(item.ack_deadline_ms) ||
        !["queued", "dispatched", "applied", "rejected", "cancelled", "expired", "timed_out"].includes(item.status) ||
        !["system_enabled", "mode_auto", "vfd_manual", "freq_select", "do_min", "do_max"].includes(item.field) ||
        (item.status === "dispatched" && (!epoch_(item.dispatched_at_ms) || !epoch_(item.execution_deadline_ms)))) {
      fail_("COMMAND_CONFLICT");
    }
    const issued = commandIssued_(item.command_id);
    // Active commands can acquire alias IDs until the ACK deadline, with up
    // to 5s of client clock lead. Reserve this entire replay interval.
    greatestReplay = Math.max(greatestReplay, issued, item.ack_deadline_ms + 5000);
    if (isStop_(item)) greatestStop = Math.max(greatestStop, issued, item.created_at_ms);
  }
  const oldFence = ledgerTime_(ledger.last_stop_request_ms);
  const rollbackFence = ledgerTime_(ledger.rollback_replay_ms);
  const savedStop = ledgerTime_(ledger.stop_request_ms);
  const guarded = ledger.rollback_guard_version === COMMAND_GUARD_VERSION;
  // The old object reader only understands last_stop_request_ms. A writer
  // using this schema keeps it as a conservative replay fence, while the
  // current scheduler uses the genuine STOP fence separately.
  ledger.stop_request_ms = Math.max(savedStop, greatestStop,
    !guarded || legacyWrite || oldFence > Math.max(savedStop, rollbackFence) ? oldFence : 0);
  ledger.rollback_replay_ms = Math.max(rollbackFence, greatestReplay, oldFence);
  if (legacyWrite || guarded && greatestReplay > rollbackFence) {
    ledger.rollback_reconcile = true;
    ledger.rollback_unknown_before_ms = Math.max(ledgerTime_(ledger.rollback_unknown_before_ms), rollbackFence);
  }
  ledger.last_stop_request_ms = Math.max(ledger.stop_request_ms, ledger.rollback_replay_ms);
  return ledger;
}

// V1 arrays and original object records remain readable after the migration.
const COMMAND_ITEM_KEYS = ["command_id", "boot_id", "connection_id", "field", "value", "expected", "owner",
  "created_at_ms", "expires_at_ms", "ack_deadline_ms", "status", "dispatched_at_ms", "execution_deadline_ms",
  "ack", "reason", "readback"];

function unpackCommand_(packed, ledger) {
  const item = {};
  COMMAND_ITEM_KEYS.forEach((key, index) => {
    if (packed[index] !== null && packed[index] !== undefined) item[key] = packed[index];
  });
  if (ledger) {
    const issued = commandIssued_(item.command_id);
    for (const key of ["boot_id", "connection_id", "owner"]) {
      if (!Number.isInteger(item[key]) || typeof ledger.strings[item[key]] !== "string") fail_("COMMAND_CONFLICT");
      item[key] = ledger.strings[item[key]];
    }
    for (const key of ["created_at_ms", "expires_at_ms", "ack_deadline_ms", "dispatched_at_ms", "execution_deadline_ms"]) {
      if (item[key] !== undefined) item[key] += issued;
    }
    if (item.readback) item.readback = {
      value: item.readback[0], state_at_ms: issued + item.readback[1], executed_at_ms: issued + item.readback[2],
    };
  }
  return item;
}

function encodedLedger_(ledger) {
  const strings = [];
  const intern = value => {
    let index = strings.indexOf(value);
    if (index < 0) { index = strings.length; strings.push(value); }
    return index;
  };
  const items = ledger.items.map(item => {
    const issued = Number(item.command_id.slice(0, 13));
    const packed = { ...item };
    for (const key of ["boot_id", "connection_id", "owner"]) packed[key] = intern(item[key]);
    for (const key of ["created_at_ms", "expires_at_ms", "ack_deadline_ms", "dispatched_at_ms", "execution_deadline_ms"]) {
      if (item[key] !== undefined) packed[key] -= issued;
    }
    if (item.readback) packed.readback = [item.readback.value, item.readback.state_at_ms - issued, item.readback.executed_at_ms - issued];
    return COMMAND_ITEM_KEYS.map(key => packed[key] === undefined ? null : packed[key]);
  });
  return JSON.stringify({ ...ledger, format: 2, strings, items });
}

// Duplicate IDs are durable replay records, independently bounded by issue-time
// buckets. They refer to the original command and can never be dispatched.
function commandAliasBucket_(props, id, locked = false) {
  if (typeof id !== "string" || !/^\d{13}-[0-9a-f]{32}$/.test(id)) return null;
  const bucket = Math.floor(Number(id.slice(0, 13)) / COMMAND_ALIAS_BUCKET_MS);
  const key = COMMAND_PROPERTY + "_ALIAS_" + bucket % COMMAND_ALIAS_BUCKETS;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(key);
  const saved = cached ? JSON.parse(cached) : getState_(props, key);
  const record = saved.bucket === bucket && Array.isArray(saved.items) ? saved : { bucket, items: [] };
  // Only the locked writer may populate the cache; a status reader must
  // never publish a stale snapshot over a concurrent alias write.
  if (locked && !cached) cache.put(key, JSON.stringify(record), 320);
  return { key, record };
}

function commandAlias_(bucket, id) {
  return bucket && bucket.record.items.find(entry => entry[0] === id);
}

function aliasPublic_(item, aliasId, now) {
  return { ...commandPublic_(item, now), command_id: aliasId, duplicate_of: item.command_id };
}

function commandMatches_(body, item, owner) {
  return item.owner === owner && commandLink_(body, item) && item.field === body.field &&
    item.value === body.value && item.expected === body.expected;
}

function rememberRollbackId_(ledger, id, stop, now) {
  const issued = commandIssued_(id);
  ledger.rollback_replay_ms = Math.max(ledger.rollback_replay_ms || 0, issued);
  if (stop) rememberStopId_(ledger, id, now);
}

function rememberStopId_(ledger, id, now) {
  const issued = commandIssued_(id);
  // The unmodified reader checks this exact list for STOP. The current and
  // previous compact readers also check the retired-stop issue watermark.
  if (issued + COMMAND_WAIT_MS <= now || issued <= (ledger.retired_stop_before_ms || 0)) return;
  const ids = ledger.retired_stop_ids || (ledger.retired_stop_ids = []);
  if (!ids.includes(id)) ids.push(id);
  ids.sort();
  while (ids.length > COMMAND_RETIRED_STOP_LIMIT) {
    const oldest = ids.shift();
    ledger.retired_stop_before_ms = Math.max(ledger.retired_stop_before_ms || 0, commandIssued_(oldest));
  }
}

function reconcileRollbackGuard_(props, ledger, now, force = false) {
  ledger.retired_stop_ids = (ledger.retired_stop_ids || []).filter(id => commandIssued_(id) + COMMAND_WAIT_MS > now);
  for (const item of ledger.items) {
    rememberRollbackId_(ledger, item.command_id, isStop_(item), now);
    ledger.rollback_replay_ms = Math.max(ledger.rollback_replay_ms, item.ack_deadline_ms + 5000);
  }
  if (force || ledger.rollback_guard_version !== COMMAND_GUARD_VERSION || ledger.rollback_reconcile) {
    // On migration or an explicit rollback, include aliases persisted by the
    // prior compact version, even when its canonical record has been retired.
    for (let i = 0; i < COMMAND_ALIAS_BUCKETS; i++) {
      const bucket = getState_(props, COMMAND_PROPERTY + "_ALIAS_" + i);
      for (const alias of bucket.items || []) {
        if (!Array.isArray(alias) || alias.length !== 2) fail_("COMMAND_CONFLICT");
        const issued = commandIssued_(alias[0]);
        if (issued < now - 90000 || issued > now + 5000) continue;
        const original = ledger.items.find(item => item.command_id === alias[1]);
        rememberRollbackId_(ledger, alias[0], !!original && isStop_(original), now);
        // A delayed duplicate may carry an earlier ID than its canonical item.
        rememberRollbackId_(ledger, alias[1], !!original && isStop_(original), now);
        if (original && isStop_(original)) ledger.stop_request_ms = Math.max(ledger.stop_request_ms || 0, issued);
      }
    }
    ledger.rollback_guard_version = COMMAND_GUARD_VERSION;
    delete ledger.rollback_reconcile;
  }
  ledger.last_stop_request_ms = Math.max(ledger.stop_request_ms || 0, ledger.rollback_replay_ms || 0);
}

// Alias storage is separate, but its legacy-readable issue fence is committed
// first. A partial failure can conservatively fence an ID, never resurrect it.
function saveAlias_(props, ledger, bucket, id, original, now) {
  bucket.record.items.push([id, original.command_id]);
  const encoded = JSON.stringify(bucket.record);
  if (encoded.length > COMMAND_ALIAS_BYTES) fail_("COMMAND_LIMIT");
  // A non-STOP alias is already covered by the canonical command's durable
  // replay interval. Avoid a second Properties write per rapid click. STOP
  // aliases still update the actual STOP fence and exact replay list.
  const stop = isStop_(original);
  if (stop || commandIssued_(id) > (ledger.rollback_replay_ms || 0)) {
    rememberRollbackId_(ledger, id, stop, now);
    fitCommandLedger_(ledger, stop, now);
    saveCommands_(props, ledger, now);
  }
  const cache = CacheService.getScriptCache();
  cache.remove(bucket.key);
  props.setProperty(bucket.key, encoded);
  cache.put(bucket.key, encoded, 320);
}

function clearCommandLedgerCaches_() {
  const cache = CacheService.getScriptCache();
  for (const key of [CONTROL_EMPTY, LEGACY_CONTROL_EMPTY, CONTROL_LEDGER, LEGACY_CONTROL_LEDGER]) cache.remove(key);
}

function saveCommands_(props, ledger, now = Date.now()) {
  // The actual ledger and its backward-readable replay fence share one
  // authoritative property write under the script lock.
  reconcileRollbackGuard_(props, ledger, now);
  const encoded = encodedLedger_(ledger);
  if (encoded.length >= 9000) fail_("COMMAND_LIMIT");
  clearCommandLedgerCaches_();
  props.setProperty(COMMAND_PROPERTY, encoded);
  const cache = CacheService.getScriptCache();
  cache.put(CONTROL_LEDGER, encoded, 60);
  cache.put(LEGACY_CONTROL_EMPTY, CONTROL_CACHE_GUARD, 60);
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
  while (ledger.items.length > maxItems || encodedLedger_(ledger).length > maxBytes) {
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
      if (isStop_(removed)) rememberStopId_(ledger, removed.command_id, now);
      else ledger.stop_request_ms = Math.max(ledger.stop_request_ms || 0, issued);
    }
  }
}

function commandSubmit_(props, body, now) {
  const session = requireSession_(props, body.session_token, now);
  commandEnabled_(props);
  const id = typeof body.command_id === "string" && /^(\d{13})-[0-9a-f]{32}$/.exec(body.command_id);
  if (!id || +id[1] < now - 90000 || +id[1] > now + 5000) fail_("BAD_COMMAND_ID");
  const ledger = commandItems_(props);
  if (ledger.rollback_not_before_ms > now) fail_("CONTROL_DISABLED");
  if (ledger.rollback_guard_version !== COMMAND_GUARD_VERSION || ledger.rollback_reconcile) {
    reconcileRollbackGuard_(props, ledger, now);
    fitCommandLedger_(ledger, true, now);
    saveCommands_(props, ledger, now);
  }
  ledger.items = ledger.items.filter((item) => now < item.created_at_ms + COMMAND_KEEP_MS);
  for (const item of ledger.items) item.status = commandStatus_(item, now);
  const existing = ledger.items.find((item) => item.command_id === body.command_id);
  if (existing) {
    if (!commandMatches_(body, existing, session.key)) fail_("COMMAND_CONFLICT");
    return { ok: true, command: commandPublic_(existing, now) };
  }
  const aliasBucket = commandAliasBucket_(props, body.command_id, true);
  const alias = commandAlias_(aliasBucket, body.command_id);
  if (alias) {
    const original = ledger.items.find(item => item.command_id === alias[1]);
    if (!original || !commandMatches_(body, original, session.key)) fail_("COMMAND_CONFLICT");
    return { ok: true, command: aliasPublic_(original, body.command_id, now) };
  }
  commandValue_(body.field, body.value);
  // A BUSY retry may arrive later than the original click. Never extend its window.
  const expiry = Math.min(now + COMMAND_WAIT_MS, +id[1] + COMMAND_WAIT_MS);
  if (now >= expiry) fail_("BAD_COMMAND_ID");
  const presence = commandPresence_(now);
  if (!presence || !commandLink_(body, presence)) fail_("DEVICE_OFFLINE");
  const stop = isStop_(body);
  if (!stop && +id[1] <= (ledger.stop_request_ms || 0)) fail_("STOP_PRIORITY");
  if (!stop && +id[1] <= (ledger.rollback_unknown_before_ms || 0)) fail_("COMMAND_CONFLICT");
  ledger.retired_stop_ids = (ledger.retired_stop_ids || []).filter(retired => commandIssued_(retired) + COMMAND_WAIT_MS > now);
  if (stop && (ledger.retired_stop_ids.includes(body.command_id) || +id[1] <= (ledger.retired_stop_before_ms || 0))) fail_("STOP_PRIORITY");
  if (stop ? typeof body.expected !== "boolean" : !sameSetting_(presence.state[body.field], body.expected))
    fail_("STATE_CHANGED");
  if (!commandThreshold_(body.field, body.value, presence.state)) fail_("BAD_COMMAND");
  const active = ledger.items.filter((item) => ["queued", "dispatched"].includes(item.status));
  const latest = ledger.items.filter(item => item.field === body.field).slice(-1)[0];
  const duplicate = latest && active.includes(latest) && commandMatches_(body, latest, session.key) ? latest : null;
  if (duplicate) {
    // Keep the original execution deadline and never consume a second daily slot.
    if (stop) {
      ledger.stop_request_ms = Math.max(ledger.stop_request_ms || 0, now, +id[1]);
    }
    saveAlias_(props, ledger, aliasBucket, body.command_id, duplicate, now);
    return { ok: true, command: aliasPublic_(duplicate, body.command_id, now) };
  }
  // Delayed submissions must not replace a newer intent, even after its ACK.
  const lastIntent = Math.max((ledger.last_intent_ms || {})[body.field] || 0, latest ? Number(latest.command_id.slice(0, 13)) : 0);
  if (!stop && +id[1] < lastIntent) fail_("STATE_CHANGED");
  const queued = active.find(item => item.status === "queued" && item.field === body.field);
  const replace = queued && queued.owner === session.key && commandLink_(body, queued) &&
    +id[1] >= Number(queued.command_id.slice(0, 13));
  // A second website session cannot interleave settings with another owner's
  // queued or currently executable command. Authenticated STOP remains global.
  const anotherOwner = active.some(item => item.owner !== session.key &&
    (item.status === "queued" || now < item.execution_deadline_ms));
  if (active.some(isStop_) || !stop && (anotherOwner || queued && !replace)) fail_("COMMAND_BUSY");
  if (!ledger.window_start_ms || now >= ledger.window_start_ms + COMMAND_DAY_MS) {
    ledger.window_start_ms = now;
    ledger.count = 0;
  }
  // Normal commands are budgeted; an authenticated STOP is prioritized even
  // when the normal daily allowance or journal capacity has been reached.
  if (!stop && ledger.count >= COMMAND_DAILY_LIMIT) fail_("COMMAND_LIMIT");
  for (const item of active.filter(item => stop || item === queued)) {
    item.status = "cancelled";
    item.reason = stop ? "STOP_PRIORITY" : "SUPERSEDED";
  }
  if (stop) {
    ledger.stop_request_ms = Math.max(ledger.stop_request_ms || 0, now, +id[1]);
  }
  const item = {
    command_id: body.command_id, boot_id: presence.boot_id, connection_id: presence.connection_id,
    field: body.field, value: body.value, expected: body.expected, owner: session.key, created_at_ms: now,
    expires_at_ms: expiry, ack_deadline_ms: expiry + COMMAND_ACK_GRACE_MS,
    status: "queued",
  };
  ledger.items.push(item);
  delete ledger.rollback_prepared_at_ms;
  delete ledger.rollback_not_before_ms;
  delete ledger.rollback_ready_ms;
  rememberRollbackId_(ledger, item.command_id, stop, now);
  ledger.rollback_replay_ms = Math.max(ledger.rollback_replay_ms, item.ack_deadline_ms + 5000);
  if (!ledger.last_intent_ms) ledger.last_intent_ms = {};
  ledger.last_intent_ms[body.field] = Math.max(lastIntent, +id[1]);
  if (!stop) ledger.count++;
  fitCommandLedger_(ledger, stop, now);
  saveCommands_(props, ledger, now);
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
  // An older version sets the original sentinel to "1" or removes it.
  // A version change must invalidate both cached idle and status snapshots.
  const guardedCache = cache.get(LEGACY_CONTROL_EMPTY) === CONTROL_CACHE_GUARD;
  if (guardedCache && cache.get(CONTROL_EMPTY) === "1")
    return pollReply_(presence, null, now, pollCadence_(cache, presence, QUICK_POLL_MS));
  if (!guardedCache) cache.remove(CONTROL_LEDGER);
  const ledger = commandItems_(props);
  if (ledger.rollback_not_before_ms > now) fail_("CONTROL_DISABLED");
  let changed = !ledger.uninitialized && (ledger.rollback_guard_version !== COMMAND_GUARD_VERSION || !!ledger.rollback_reconcile);
  if (changed) reconcileRollbackGuard_(props, ledger, now);
  for (const candidate of ledger.items) {
    const status = commandStatus_(candidate, now);
    if (status !== candidate.status) {
      candidate.status = status;
      changed = true;
    }
  }
  // Validate queued intents independently. An outstanding ACK must not prevent
  // the next intent from being delivered once the execution lease has ended.
  const active = ledger.items.filter(item => ["queued", "dispatched"].includes(item.status));
  const sessions = active.length ? getState_(props, SESSION_PROPERTY) : {};
  for (const item of active) {
    if (!prior || !commandLink_(body, prior) || !commandLink_(body, item)) {
      item.status = "cancelled";
      item.reason = "LINK_CHANGED";
    } else if (item.status === "queued" && !validSession_(sessions[item.owner], now)) {
      item.status = "cancelled";
      item.reason = "SESSION_REVOKED";
    }
    changed = changed || item.status === "cancelled";
  }
  let item = active.find(candidate => candidate.status === "dispatched" && now < candidate.execution_deadline_ms);
  if (!item) {
    const queued = active.filter(candidate => candidate.status === "queued");
    queued.sort((a, b) => Number(isStop_(b)) - Number(isStop_(a)));
    for (const candidate of queued) {
      if (!isStop_(candidate) && !sameSetting_(presence.state[candidate.field], candidate.expected)) {
        candidate.status = "rejected";
        candidate.reason = "STATE_CHANGED";
      } else if (!commandThreshold_(candidate.field, candidate.value, presence.state)) {
        candidate.status = "rejected";
        candidate.reason = "THRESHOLD_CHANGED";
      } else {
        candidate.status = "dispatched";
        candidate.dispatched_at_ms = now;
        candidate.execution_deadline_ms = Math.min(now + COMMAND_EXECUTE_MS, candidate.expires_at_ms);
        item = candidate;
      }
      changed = true;
      if (item) break;
    }
  }
  let command = null;
  if (item && (isStop_(item) || sameSetting_(presence.state[item.field], item.expected)) &&
      validSession_(sessions[item.owner], now)) {
    command = {
      command_id: item.command_id, boot_id: item.boot_id, connection_id: item.connection_id,
      field: item.field, value: item.value, expected: item.expected, execute_before_ms: item.execution_deadline_ms,
      ack_deadline_ms: item.ack_deadline_ms,
    };
  }
  if (changed) saveCommands_(props, ledger, now);
  if (!ledger.items.some((candidate) => ["queued", "dispatched"].includes(candidate.status))) {
    cache.put(CONTROL_EMPTY, "1", 60);
    cache.put(LEGACY_CONTROL_EMPTY, CONTROL_CACHE_GUARD, 60);
  }
  return pollReply_(presence, command, now, command ? FAST_POLL_MS : pollCadence_(cache, presence, BASE_POLL_MS));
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
  if (ledger.rollback_not_before_ms > now) fail_("COMMAND_EXPIRED");
  if (ledger.rollback_guard_version !== COMMAND_GUARD_VERSION || ledger.rollback_reconcile) {
    reconcileRollbackGuard_(props, ledger, now);
    fitCommandLedger_(ledger, true, now);
    saveCommands_(props, ledger, now);
  }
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
  saveCommands_(props, ledger, now);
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
    const ledger = commandStatusItems_(props);
    const item = ledger.items.find(candidate => candidate.command_id === body.command_id);
    if (item) return { ok: true, command: item.owner === session.key ? commandPublic_(item, now) : null };
    const alias = commandAlias_(commandAliasBucket_(props, body.command_id), body.command_id);
    const original = alias && ledger.items.find(candidate => candidate.command_id === alias[1]);
    return { ok: true, command: original && original.owner === session.key ? aliasPublic_(original, body.command_id, now) : null };
  }
  return withLock_(body.action, () => {
    const now = Date.now();
    if (body.action === "command-submit") return commandSubmit_(props, body, now);
    requireDevice_(props, body.device_token);
    commandEnabled_(props);
    return body.action === "device-command-poll" ? commandPoll_(props, body, now) : commandAck_(props, body, now);
  });
}


// Run only during an authorized, locally stopped, command-disabled maintenance
// window. The old deployed object reader does not check the new guard fields;
// keep COMMAND_CONTROL_ENABLED=false across both steps and the version change.
function prepareCommandRollbackEEEM11() {
  const props = PropertiesService.getScriptProperties();
  return withLock_("command-rollback-prepare", () => {
    const now = Date.now();
    if (props.getProperty("COMMAND_CONTROL_ENABLED") === "true") fail_("CONTROL_ENABLED");
    const ledger = commandItems_(props);
    let cancelled = 0;
    for (const item of ledger.items) {
      item.status = commandStatus_(item, now);
      if (["queued", "dispatched"].includes(item.status)) {
        item.status = "cancelled";
        item.reason = "ROLLBACK";
        cancelled++;
      }
    }
    if (!ledger.rollback_prepared_at_ms || ledger.rollback_ready_ms || cancelled ||
        ledger.items.some(item => item.created_at_ms > ledger.rollback_prepared_at_ms)) {
      ledger.rollback_prepared_at_ms = now;
      ledger.rollback_not_before_ms = now + COMMAND_ROLLBACK_WAIT_MS;
      delete ledger.rollback_ready_ms;
    }
    ledger.stop_request_ms = Math.max(ledger.stop_request_ms || 0, ledger.rollback_prepared_at_ms + 5000);
    reconcileRollbackGuard_(props, ledger, now, true);
    fitCommandLedger_(ledger, true, now);
    saveCommands_(props, ledger, now);
    const cache = CacheService.getScriptCache();
    cache.remove(CONTROL_PRESENCE);
    cache.remove(CONTROL_FAST);
    return { ok: true, cancelled, rollback_not_before_ms: ledger.rollback_not_before_ms };
  });
}

function completeCommandRollbackEEEM11() {
  const props = PropertiesService.getScriptProperties();
  return withLock_("command-rollback-complete", () => {
    const now = Date.now();
    if (props.getProperty("COMMAND_CONTROL_ENABLED") === "true") fail_("CONTROL_ENABLED");
    const ledger = commandItems_(props);
    if (!ledger.rollback_prepared_at_ms || !ledger.rollback_not_before_ms ||
        now < ledger.rollback_not_before_ms) fail_("ROLLBACK_WAIT");
    for (const item of ledger.items) {
      item.status = commandStatus_(item, now);
      if (["queued", "dispatched"].includes(item.status) || item.created_at_ms > ledger.rollback_prepared_at_ms ||
          commandIssued_(item.command_id) + 90000 >= now) fail_("ROLLBACK_WAIT");
    }
    reconcileRollbackGuard_(props, ledger, now, true);
    ledger.items = ledger.items.filter(item => now < item.created_at_ms + COMMAND_KEEP_MS);
    // Convert to the exact object representation read by the historical V1
    // server. Retain counters/fences and as much terminal history as fits.
    // Every omitted ID is beyond its replay/admission window by this point.
    ledger.rollback_ready_ms = now;
    while (ledger.items.length > 24 || JSON.stringify(ledger).length > COMMAND_NORMAL_BYTES) {
      const item = ledger.items[0];
      if (!item || now - commandIssued_(item.command_id) <= 90000) fail_("ROLLBACK_WAIT");
      ledger.items.shift();
    }
    clearCommandLedgerCaches_();
    const cache = CacheService.getScriptCache();
    cache.remove(CONTROL_PRESENCE);
    cache.remove(CONTROL_FAST);
    props.setProperty(COMMAND_PROPERTY, JSON.stringify(ledger));
    return { ok: true, format: "legacy-objects", retained: ledger.items.length,
      rollback_not_before_ms: ledger.rollback_not_before_ms, daily_count: ledger.count };
  });
}
