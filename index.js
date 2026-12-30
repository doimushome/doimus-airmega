// SPDX-License-Identifier: Apache-2.0
//
// Originally ported from homebridge-airmega (Apache-2.0) —
// https://github.com/apexskier/homebridge-airmega. Modified for Doimus: the
// HomeKit accessory layer was replaced by the native plugin API; sign-in is
// Coway's OAuth device-authorization flow and the client talks to the IoCare+
// API (see ./auth.js and ./iocare.js).
//
// Full attribution and the upstream licence text: see NOTICE.

"use strict";

const auth = require("./auth");
const { IocareClient, RateLimitedError, RATE_LIMIT_BACKOFF_MS } = require("./iocare");
const session = require("./session");
const { httpFetch } = require("./http");

const Power = { On: "1", Off: "0" };
const Mode = {
  Manual: "0",
  Smart: "1",
  Sleep: "2",
  Rapid: "5",
  SmartEco: "6",
};
const AirVolume = {
  Off: "0",
  One: "1",
  Two: "2",
  Three: "3",
  Rapid: "5",
};

const SPEED_MAP = [
  { max: 25, volume: AirVolume.One },
  { max: 50, volume: AirVolume.Two },
  { max: 75, volume: AirVolume.Three },
  { max: 100, volume: AirVolume.Rapid },
];

// Control registers in Coway's status payload (hex-string attribute keys).
const Attr = {
  Power: "0001",
  Mode: "0002",
  FanSpeed: "0003",
  Light: "0007",
  Timer: "0008",
  Pm10Grade: "000E",
  Pm25Grade: "002F",
};

// Sensor attributes live in a separate namespace from the control registers.
const SensorAttr = {
  Pm25: "0001",
  Pm10: "0002",
  Pm25Idx: "PM25_IDX",
  Pm10Idx: "PM10_IDX",
  PreFilterUsedPct: "0011",
  Max2FilterUsedPct: "0012",
};

// Models whose particulate sensor reports real concentrations (µg/m³). Other
// models only report relative values, so the IoCare+ app shows the air-quality
// grade alone; we do the same and expose no PM rows for them.
const PM_CAPABILITIES = {
  "AP-2015E": { pm25: false, pm10: false }, // Airmega 400S
  "AP-1515G": { pm25: false, pm10: false }, // Airmega 300S
  "AP-1512HHS": { pm25: false, pm10: false }, // Airmega MightyS
  "AP-1519P": { pm25: false, pm10: false }, // Airmega MightyS (Bluetooth)
  "AP-1719A": { pm25: true, pm10: true }, // Airmega 250S
  "AP-1720G": { pm25: true, pm10: true }, // Airmega 250S variant
  "AP-1722B": { pm25: true, pm10: false }, // Airmega IconS
};
const PM_CAPABILITIES_UNKNOWN = { pm25: false, pm10: false };

const RESTART_DELAY_MS = 500;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MIN_POLL_SECONDS = 60;

let active = null;
let savedApi = null;
let disposeAction = null;
let disposeCommand = null;
let logSink = null;
let transportFactory = (options) => new IocareClient(options);
let httpImpl = httpFetch;
let restartTimer = null;

const signIn = { pending: null, timer: null, error: null };

function log(level, message) {
  if (!logSink) return;
  try {
    logSink(level, `[Airmega] ${message}`);
  } catch (_) {
    // A dead hub connection must not crash the plugin.
  }
}

function clientIdOf(config) {
  const cfg = config && typeof config === "object" ? config : {};
  return String(cfg.clientId || process.env.DOIMUS_AIRMEGA_CLIENT_ID || "").trim();
}

function makeClient(config, sessionOverride) {
  const cid = clientIdOf(config);
  return transportFactory({
    http: httpImpl,
    session: sessionOverride || session,
    clientId: () => cid,
    log: {
      info: (m) => log("info", m),
      warn: (m) => log("warn", m),
      error: (m) => log("error", m),
      debug: (m) => log("debug", m),
    },
    now: () => Date.now(),
  });
}

function rotationSpeedToVolume(speed) {
  if (speed <= 0) return AirVolume.Off;
  for (const step of SPEED_MAP) {
    if (speed <= step.max) return step.volume;
  }
  return AirVolume.Rapid;
}

function volumeToRotationSpeed(volume) {
  const step = SPEED_MAP.find((s) => s.volume === String(volume));
  return step ? step.max : 0;
}

function readNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

function normalizeMode(value) {
  const s = String(value ?? "").trim();
  return Object.values(Mode).includes(s) ? s : Mode.Manual;
}

function normalizeAirVolume(value) {
  const s = String(value ?? "").trim();
  return Object.values(AirVolume).includes(s) ? s : AirVolume.Off;
}

function buildFanState(attributes) {
  const attrs = attributes || {};
  const on = String(attrs[Attr.Power]) === Power.On;
  return {
    on,
    active: on,
    mode: normalizeMode(attrs[Attr.Mode]),
    rotation_speed: volumeToRotationSpeed(normalizeAirVolume(attrs[Attr.FanSpeed])),
  };
}

function gradeFromStatus(attributes) {
  const attrs = attributes || {};
  for (const key of [Attr.Pm10Grade, Attr.Pm25Grade]) {
    const grade = readNumber(attrs[key]);
    if (grade !== null && grade >= 1 && grade <= 4) return grade;
  }
  return null;
}

function pmCapabilities(productModel) {
  return PM_CAPABILITIES[productModel] || PM_CAPABILITIES_UNKNOWN;
}

function buildAqiState(statusAttributes, sensorAttributes, productModel) {
  const status = statusAttributes || {};
  const sensor = sensorAttributes || {};
  const caps = pmCapabilities(productModel);
  const pm25 = caps.pm25 ? readNumber(sensor[SensorAttr.Pm25]) ?? readNumber(sensor[SensorAttr.Pm25Idx]) : null;
  const pm10 = caps.pm10 ? readNumber(sensor[SensorAttr.Pm10]) ?? readNumber(sensor[SensorAttr.Pm10Idx]) : null;
  const vendorGradeValid = gradeFromStatus(status) !== null;
  const pm = pm25 ?? pm10;
  return {
    aqi_present: vendorGradeValid || (pm !== null && pm >= 12),
    pm25,
    pm10,
  };
}

function filterLife(entry, usedPct) {
  if (entry) {
    // "INITIAL" is the IoCare+ app's "Use Start Date Registration Required":
    // the filter lifecycle has not been registered, so showing 0% would read
    // as "replace now".
    if (filterUnsetStatus(entry)) return null;
    const remain = readNumber(entry.filterRemain);
    if (remain !== null) return Math.max(0, Math.min(100, remain));
  }
  const used = readNumber(usedPct);
  if (used === null) return null;
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

function findFilterEntries(suppliesList) {
  const list = Array.isArray(suppliesList) ? suppliesList : [];
  const pre = list.find((s) => s && (s.preFilterYn === "Y" || /pre/i.test(String(s.supplyNm || ""))));
  const max2 =
    list.find((s) => s && /max2/i.test(String(s.supplyNm || ""))) ||
    list.find((s) => s && s !== pre) ||
    null;
  return { pre, max2 };
}

function filterUnsetStatus(entry) {
  if (!entry) return false;
  const status = String(entry.filterRemainStatus || "").trim().toUpperCase();
  return status === "INITIAL" || status === "UNKNOWN";
}

function buildFilterState(suppliesList, sensorAttributes) {
  const sensor = sensorAttributes || {};
  const { pre, max2 } = findFilterEntries(suppliesList);
  return {
    pre_filter_life: filterLife(pre, sensor[SensorAttr.PreFilterUsedPct]),
    max2_filter_life: filterLife(max2, sensor[SensorAttr.Max2FilterUsedPct]),
  };
}

function pruneNulls(patch) {
  const out = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function fanRegistration(device) {
  return {
    id: device.deviceId,
    name: device.name,
    type: "air_purifier",
    capabilities: ["on", "active", "mode", "rotation_speed"],
    state: {
      on: false,
      active: false,
      mode: Mode.Manual,
      rotation_speed: 0,
    },
    metadata: {
      ui: {
        sections: [
          {
            title: "Air purifier",
            rows: [
              { type: "toggle", key: "on", label: "On/Off" },
              {
                type: "segment",
                key: "mode",
                label: "Mode",
                options: [
                  { value: Mode.Manual, label: "Manual" },
                  { value: Mode.Smart, label: "Smart" },
                  { value: Mode.Sleep, label: "Sleep" },
                  { value: Mode.Rapid, label: "Rapid" },
                  { value: Mode.SmartEco, label: "Smart Eco" },
                ],
              },
              {
                type: "slider",
                key: "rotation_speed",
                label: "Fan speed",
                min: 0,
                max: 100,
                step: 25,
                unit: "%",
              },
            ],
          },
        ],
      },
    },
  };
}

function aqiRegistration(device) {
  return {
    id: `${device.deviceId}_aqi`,
    name: `${device.name} AQI`,
    type: "air_quality",
    capabilities: ["aqi_present", "pm25", "pm10", "pre_filter_life", "max2_filter_life"],
    state: {
      aqi_present: false,
      pm25: null,
      pm10: null,
      pre_filter_life: null,
      max2_filter_life: null,
    },
    metadata: {
      activity: {
        pm25: { label: "PM2.5", threshold: 5 },
        pm10: { label: "PM10", threshold: 5 },
        pre_filter_life: { label: "Pre-filter life", threshold: 1 },
        max2_filter_life: { label: "Max2 filter life", threshold: 1 },
      },
      ui: {
        sections: [
          {
            title: "Air quality",
            rows: [
              { type: "value", key: "pm25", label: "PM2.5", unit: "µg/m³" },
              { type: "value", key: "pm10", label: "PM10", unit: "µg/m³" },
            ],
          },
          {
            title: "Filters",
            rows: [
              { type: "value", key: "pre_filter_life", label: "Pre-filter", format: "percent" },
              { type: "value", key: "max2_filter_life", label: "Max2 filter", format: "percent" },
            ],
          },
        ],
      },
    },
  };
}

function registerDevices(state) {
  for (const device of state.devices) {
    state.api.registerDevice(fanRegistration(device));
    state.api.registerDevice(aqiRegistration(device));
  }
}

const REMOVED = Symbol("removed");

function updateDeviceIfChanged(state, deviceId, patch, removeKeys = []) {
  const cleaned = pruneNulls(patch);
  const last = state.lastStates.get(deviceId) || {};
  const changed = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (value !== last[key]) changed[key] = value;
  }
  const toRemove = removeKeys.filter((key) => last[key] !== REMOVED);
  if (!Object.keys(changed).length && !toRemove.length) return;
  const payload = { ...changed };
  if (toRemove.length) payload._remove_state = toRemove;
  state.api.updateDeviceState(deviceId, payload);
  const next = { ...last, ...changed };
  for (const key of toRemove) next[key] = REMOVED;
  state.lastStates.set(deviceId, next);
}

function pushSnapshot(state, device, snapshot) {
  updateDeviceIfChanged(state, device.deviceId, buildFanState(snapshot.status));
  const aqi = buildAqiState(snapshot.status, snapshot.sensor, device.productModel);
  const filters = buildFilterState(snapshot.supplies, snapshot.sensor);
  const { pre, max2 } = findFilterEntries(snapshot.supplies);
  const removals = [];
  if (filters.pre_filter_life === null && filterUnsetStatus(pre)) removals.push("pre_filter_life");
  if (filters.max2_filter_life === null && filterUnsetStatus(max2)) removals.push("max2_filter_life");
  updateDeviceIfChanged(state, `${device.deviceId}_aqi`, { ...aqi, ...filters }, removals);
}

async function pollDevice(state, device) {
  const snapshot = await state.client.readDevice(device);
  if (snapshot.online === false) {
    if (!state.offline.has(device.deviceId)) {
      state.offline.add(device.deviceId);
      log("info", `${device.name} is offline`);
    }
    return;
  }
  if (state.offline.delete(device.deviceId)) {
    log("info", `${device.name} is back online`);
  }
  pushSnapshot(state, device, snapshot);
}

function isFatalPollError(err) {
  return auth.isAuthError(err) || (err && err.name === "RateLimitedError");
}

function pollBaseMs(cfg) {
  const seconds = Number(cfg && cfg.pollInterval);
  const effective = Number.isFinite(seconds) && seconds > 0 ? seconds : MIN_POLL_SECONDS;
  return Math.max(MIN_POLL_SECONDS, effective) * 1000;
}

function schedule(state, delayMs) {
  if (!state || state.stopped) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    refresh(state).catch((err) => log("warn", `unexpected Coway poll failure: ${err.message || err}`));
  }, delayMs);
  state.timer.unref();
}

async function discover(state) {
  const { devices } = await state.client.listPurifiers();
  state.devices = devices;
  registerDevices(state);
  state.deviceCount = devices.length;
  log("info", `Discovered ${devices.length} Airmega purifier${devices.length === 1 ? "" : "s"}`);
}

async function refresh(state) {
  if (!state || state.stopped || state.inflight) return;
  state.inflight = true;
  let nextDelay = state.baseMs;
  let scheduleNext = true;

  try {
    if (!state.client) state.client = makeClient(state.config);
    if (!state.devices.length) await discover(state);
    for (const device of state.devices) {
      if (state.stopped) return;
      try {
        await pollDevice(state, device);
      } catch (err) {
        if (isFatalPollError(err)) throw err;
        log("warn", `Coway poll failed for ${device.name}: ${err.message || err}`);
      }
    }
    state.backoff = state.baseMs;
    nextDelay = state.baseMs;
  } catch (err) {
    if (auth.isAuthError(err)) {
      scheduleNext = false;
      signIn.error = err.message;
      log("error", err.message);
    } else if (err && err.name === "RateLimitedError") {
      state.backoff = state.baseMs;
      nextDelay = RATE_LIMIT_BACKOFF_MS;
      log("warn", "Coway is rate-limiting this account; pausing updates for 60 minutes.");
    } else {
      state.backoff = Math.min(Math.max(state.backoff * 2, state.baseMs), MAX_BACKOFF_MS);
      nextDelay = state.backoff;
      log("warn", `Coway poll failed: ${err.message || err}`);
    }
  } finally {
    state.inflight = false;
    if (scheduleNext && !state.stopped) schedule(state, nextDelay);
  }
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

async function handleCommand(deviceId, key, value) {
  const state = active;
  if (!state || !state.client) return;
  const device = state.devices.find((d) => d.deviceId === deviceId);
  if (!device) return;

  let attributes = null;
  if (key === "on" || key === "active") {
    attributes = { [Attr.Power]: truthyOn(value) ? Power.On : Power.Off };
  } else if (key === "mode") {
    const mode = String(value);
    if (!Object.values(Mode).includes(mode)) return;
    attributes = { [Attr.Mode]: mode };
  } else if (key === "rotation_speed") {
    const speed = Number(value);
    if (!Number.isFinite(speed)) return;
    attributes = { [Attr.FanSpeed]: rotationSpeedToVolume(speed) };
  }
  if (!attributes) return;

  await state.client.sendCommand(device, attributes);
  log("debug", `command sent to ${device.name}: ${JSON.stringify(attributes)}`);
}

// ── Device-flow sign-in actions ─────────────────────────────────────────────

function clearSignInTimer() {
  if (signIn.timer) clearTimeout(signIn.timer);
  signIn.timer = null;
}

function scheduleSignInPoll(delayMs) {
  clearSignInTimer();
  signIn.timer = setTimeout(() => {
    signIn.timer = null;
    pollSignIn().catch((err) => log("warn", `Coway sign-in check failed: ${err.message}`));
  }, delayMs);
  signIn.timer.unref();
}

function signInMessage(pending) {
  const code = pending.userCode ? ` and check the code ${pending.userCode}` : "";
  return `Open ${pending.url} in a browser, sign in to Coway${code}. This sheet finishes on its own once Coway confirms.`;
}

async function pollSignIn() {
  const pending = signIn.pending;
  if (!pending) return;
  if (Date.now() >= pending.expiresAt) {
    clearSignInTimer();
    signIn.pending = null;
    signIn.error = "The Coway sign-in code expired. Tap Sign in with Coway again.";
    return;
  }

  let result;
  try {
    result = await auth.pollDeviceToken(httpImpl, pending, { clientId: pending.clientId });
  } catch (err) {
    if (auth.isAuthError(err)) {
      clearSignInTimer();
      signIn.pending = null;
      signIn.error = err.message;
      return;
    }
    // A network blip must not abandon a flow the user is halfway through: keep
    // polling until the code expires.
    log("warn", `Coway sign-in check failed (${err.message}); retrying`);
    scheduleSignInPoll(pending.intervalMs);
    return;
  }

  if (result.status === "pending") {
    scheduleSignInPoll(pending.intervalMs);
    return;
  }
  if (result.status === "slow_down") {
    pending.intervalMs += 5000;
    scheduleSignInPoll(pending.intervalMs);
    return;
  }

  clearSignInTimer();
  const tokens = result.tokens;
  if (pending.email) {
    try {
      const check = makeClient(
        { clientId: pending.clientId },
        { load: () => tokens, save: () => true, clear: () => {} },
      );
      const member = await check.getMemberInfo();
      const actual = String((member && member.email) || "").toLowerCase();
      if (actual && actual !== pending.email.toLowerCase()) {
        signIn.pending = null;
        signIn.error = `Coway authorized a different account than ${pending.email}. Sign out of coway.com (or use a private window) and tap Sign in with Coway again.`;
        return;
      }
    } catch (err) {
      signIn.pending = null;
      signIn.error = `Coway sign-in could not be verified: ${err.message}`;
      return;
    }
  }

  if (!session.save(tokens)) {
    log("warn", "the Coway session could not be written to the data directory — the sign-in will not survive a restart.");
  }
  signIn.pending = null;
  signIn.error = null;
  log("info", "Signed in to Coway");
  scheduleRestart();
}

function scheduleRestart() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    const api = savedApi;
    if (!api) return;
    const cfg = (active && active.config) || (api.getConfig && api.getConfig()) || {};
    try {
      stop();
      start(cfg, api);
    } catch (err) {
      log("error", `Coway could not restart after sign-in: ${err.message || err}`);
    }
  }, RESTART_DELAY_MS);
  restartTimer.unref();
}

function airmegaStatus() {
  if (signIn.pending) return { state: "waiting", qr: signIn.pending.url };
  if (session.load()) return { state: "linked", deviceCount: active ? active.deviceCount : 0 };
  if (signIn.error) return { state: "error", error: signIn.error };
  return { state: "waiting" };
}

async function airmegaLogin(params) {
  const email = String((params && (params.email || params.username)) || "").trim();

  if (signIn.pending && Date.now() < signIn.pending.expiresAt) {
    return { ok: true, message: signInMessage(signIn.pending) };
  }

  clearSignInTimer();
  signIn.pending = null;
  signIn.error = null;

  const cfg = (active && active.config) || (savedApi && savedApi.getConfig && savedApi.getConfig()) || {};
  const clientId = clientIdOf(cfg);
  let flow;
  try {
    flow = await auth.deviceAuthorize(httpImpl, {
      clientId,
      deviceId: session.ensureDeviceId(),
    });
  } catch (err) {
    signIn.error = err.message;
    return { ok: false, message: `Coway sign-in could not start: ${err.message}` };
  }

  const url = flow.verificationUriComplete || flow.verificationUri;
  if (!url) {
    signIn.error = "Coway did not return a sign-in address.";
    return { ok: false, message: `Coway sign-in could not start: ${signIn.error}` };
  }

  signIn.pending = {
    deviceCode: flow.deviceCode,
    userCode: flow.userCode,
    url,
    tokenEndpoint: flow.tokenEndpoint,
    clientId,
    email,
    intervalMs: flow.intervalMs,
    expiresAt: flow.expiresAtMs,
  };
  scheduleSignInPoll(flow.intervalMs);
  log("info", `Sign-in requested — open ${url}`);
  return { ok: true, message: signInMessage(signIn.pending) };
}

async function testConfig(api) {
  const config = api.getConfig() || {};
  if (!session.load()) {
    return {
      ok: false,
      message: 'Not signed in to Coway yet — tap "Sign in with Coway" above and approve the code on Coway\'s page.',
    };
  }
  let client;
  try {
    client = makeClient(config);
  } catch (err) {
    return { ok: false, message: `Coway could not be reached: ${err.message}` };
  }
  try {
    const { devices, member } = await client.listPurifiers();
    const who = member && member.email ? ` as ${member.email}` : "";
    const count = devices.length;
    return {
      ok: true,
      message: `Signed in to Coway${who} — ${count} purifier${count === 1 ? "" : "s"} found.`,
    };
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  savedApi = api;
  logSink = (level, msg) => api.log(level, msg);
  disposeAction = api.onAction(async (action, params = {}) => {
    if (action === "airmega.status") return airmegaStatus();
    if (action === "airmega.login") return airmegaLogin(params || {});
    if (action === "testConfig") return testConfig(api);
    throw new Error(`unknown action: ${action}`);
  });
  disposeCommand = api.onCommand((deviceId, key, value) => {
    handleCommand(deviceId, key, value).catch((err) => {
      log("error", `command error: ${err.message || err}`);
    });
  });

  const cfg = config && typeof config === "object" ? config : api.getConfig() || {};
  active = {
    api,
    config: cfg,
    client: null,
    devices: [],
    deviceCount: 0,
    timer: null,
    baseMs: pollBaseMs(cfg),
    backoff: pollBaseMs(cfg),
    inflight: false,
    stopped: true,
    lastStates: new Map(),
    offline: new Set(),
  };

  if (!session.load()) {
    log("warn", 'Not signed in to Coway yet — open the plugin settings and tap "Sign in with Coway".');
    return;
  }

  active.stopped = false;
  schedule(active, 0);
}

function setConfig(config) {
  const api = savedApi || (active && active.api);
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active.timer = null;
    active = null;
  }
  if (disposeAction) {
    disposeAction();
    disposeAction = null;
  }
  if (disposeCommand) {
    disposeCommand();
    disposeCommand = null;
  }
  savedApi = null;
  // A sign-in waiting for the browser is deliberately left alone: the user may
  // be in the middle of it while the hub saves the config. It times itself out
  // (Coway's code lives ten minutes) and its timer is unref'd.
}

// ── Test seams ───────────────────────────────────────────────────────────────

function __setTransport(factory) {
  transportFactory = factory || ((options) => new IocareClient(options));
}

function __setHttp(fn) {
  httpImpl = fn || httpFetch;
}

function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

function __pollSignIn() {
  return pollSignIn();
}

function __resetSignIn() {
  clearSignInTimer();
  signIn.pending = null;
  signIn.error = null;
}

module.exports = {
  start,
  setConfig,
  stop,
  __setHttp,
  __setTransport,
  __pollOnce,
  __pollSignIn,
  __resetSignIn,
  __buildFanState: buildFanState,
  __buildAqiState: buildAqiState,
  __buildFilterState: buildFilterState,
  __rotationSpeedToVolume: rotationSpeedToVolume,
  __volumeToRotationSpeed: volumeToRotationSpeed,
};
