"use strict";

// Where the Coway sign-in session lives.
//
// The session holds the OAuth tokens Coway's device-authorization flow hands
// back — never a password. It is written under the hub's data directory
// (DOIMUS_DATA, defaulting to ~/.doimus), mode 0600, through a temporary file
// renamed into place so a crash mid-write cannot leave a half-written session.
// The stable device_id sent when starting a sign-in is persisted separately so
// re-linking keeps the same device identity.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FILE_NAME = "doimus-airmega-session.json";
const DEVICE_ID_FILE = "doimus-airmega-device-id";

let overridePath = null;
let overrideDeviceIdPath = null;

function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

function sessionFilePath() {
  if (overridePath) return overridePath;
  if (process.env.DOIMUS_AIRMEGA_SESSION_FILE) return process.env.DOIMUS_AIRMEGA_SESSION_FILE;
  return path.join(dataDir(), FILE_NAME);
}

function deviceIdFilePath() {
  if (overrideDeviceIdPath) return overrideDeviceIdPath;
  if (process.env.DOIMUS_AIRMEGA_DEVICE_ID_FILE) return process.env.DOIMUS_AIRMEGA_DEVICE_ID_FILE;
  return path.join(dataDir(), DEVICE_ID_FILE);
}

// Test seams: pin the files to paths of the test's choosing. Never called by
// the hub.
function __setSessionPath(file) {
  overridePath = file || null;
}

function __setDeviceIdPath(file) {
  overrideDeviceIdPath = file || null;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFilePath(), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.refresh_token !== "string" || !raw.refresh_token) return null;
    return raw;
  } catch (_) {
    // No session yet, or a file that is not ours: both read as "not signed in".
    return null;
  }
}

// Returns true when the session reached the disk. The caller decides what to
// log; a failed write must never fail the plugin (the tokens stay in memory).
function save(tokens) {
  if (!tokens || !tokens.refresh_token) return false;
  const file = sessionFilePath();
  const tmp = `${file}.${process.pid}.tmp`;
  const record = {
    access_token: String(tokens.access_token || ""),
    refresh_token: String(tokens.refresh_token),
    token_type: String(tokens.token_type || "bearer"),
    scope: String(tokens.scope || ""),
    expires_at: Number.isFinite(Number(tokens.expires_at)) ? Number(tokens.expires_at) : 0,
    refresh_expires_at: Number.isFinite(Number(tokens.refresh_expires_at)) ? Number(tokens.refresh_expires_at) : 0,
    account_id: String(tokens.account_id || ""),
    saved_at: Math.floor(Date.now() / 1000),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_ignored) {
      // Best effort: the temp file is cleaned up on the next write anyway.
    }
    return false;
  }
}

function clear() {
  try {
    fs.rmSync(sessionFilePath(), { force: true });
    return true;
  } catch (_) {
    return false;
  }
}

function loadDeviceId() {
  try {
    const id = fs.readFileSync(deviceIdFilePath(), "utf8").trim();
    return id || null;
  } catch (_) {
    return null;
  }
}

function saveDeviceId(id) {
  if (!id) return false;
  const file = deviceIdFilePath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${id}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_ignored) {
      // ignore
    }
    return false;
  }
}

// Returns the persisted device_id, generating one on first use. The same id is
// presented to Coway on every sign-in for this installation.
function ensureDeviceId() {
  const existing = loadDeviceId();
  if (existing) return existing;
  const id = `doimus-airmega-${crypto.randomUUID()}`;
  saveDeviceId(id);
  return id;
}

module.exports = {
  FILE_NAME,
  DEVICE_ID_FILE,
  sessionFilePath,
  deviceIdFilePath,
  load,
  save,
  clear,
  loadDeviceId,
  saveDeviceId,
  ensureDeviceId,
  __setSessionPath,
  __setDeviceIdPath,
};
