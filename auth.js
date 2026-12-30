"use strict";

// Coway ID OAuth 2.0 Device Authorization Grant (RFC 8628) and token refresh.
//
// The user approves the plugin on Coway's own page, so the plugin never sees a
// password. Endpoint URLs come from Coway's OpenID discovery document; the
// public client id is issued by Coway for this integration and is read from the
// plugin config or DOIMUS_AIRMEGA_CLIENT_ID — it is never hard-coded here.

const { version } = require("./package.json");

const DISCOVERY_URL = "https://id.coway.com/r2/authorization/.well-known/openid-configuration";
const SCOPE = "openid offline_access device";
const DEVICE_NAME = "Doimus Airmega";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CODE_LIFETIME_S = 600;
const DEFAULT_ACCESS_LIFETIME_S = 3600;
const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_POLL_INTERVAL_MS = 5000;

let discoveryCache = null;

class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

// `code` values the rest of the plugin reacts to: the session is gone and the
// user has to sign in again. A network failure is deliberately NOT one of
// them — it must not throw away a working refresh token.
const AUTH_CODES = [
  "not_signed_in",
  "invalid_grant",
  "unauthorized",
  "client_not_configured",
  "sign_in_failed",
];

function isAuthError(error) {
  if (!error) return false;
  if (error.name === "AuthError") return true;
  return typeof error.code === "string" && AUTH_CODES.includes(error.code);
}

function userAgent() {
  return `doimus-airmega/${version}`;
}

function clientId(explicit) {
  const id = String(explicit || process.env.DOIMUS_AIRMEGA_CLIENT_ID || "").trim();
  if (!id) {
    throw new AuthError(
      "client_not_configured",
      'Coway sign-in is not configured for this installation — set the Coway client id in the plugin settings (or DOIMUS_AIRMEGA_CLIENT_ID) and try again.',
    );
  }
  return id;
}

function form(params) {
  return new URLSearchParams(params).toString();
}

function headers() {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": userAgent(),
  };
}

function signalFor(timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  return AbortSignal.timeout(ms);
}

function describe(body, status) {
  if (body && (body.error_description || body.error)) {
    return String(body.error_description || body.error);
  }
  return `HTTP ${status}`;
}

async function readJson(res) {
  return res.json().catch(() => null);
}

function assertCowayHost(url, label) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (_) {
    throw new AuthError("sign_in_failed", `Coway sign-in discovery returned an invalid ${label}.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !(host === "coway.com" || host.endsWith(".coway.com"))) {
    throw new AuthError("sign_in_failed", `Coway sign-in discovery returned a non-Coway ${label}.`);
  }
  return parsed.toString();
}

function idTokenSubject(idToken) {
  try {
    const part = String(idToken || "").split(".")[1];
    if (!part) return "";
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return typeof payload.sub === "string" ? payload.sub : "";
  } catch (_) {
    return "";
  }
}

// Exchange the response body for the session token record we persist. Always
// an absolute expiry: a missing lifetime must not read as "valid forever".
function normalizeTokens(body, nowMs) {
  const nowSec = Math.floor((Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000);
  const expiresIn = Number(body.expires_in);
  const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_ACCESS_LIFETIME_S;
  const refreshExpiresIn = Number(body.refresh_expires_in);
  return {
    access_token: String(body.access_token || ""),
    refresh_token: String(body.refresh_token || ""),
    token_type: String(body.token_type || "bearer"),
    scope: String(body.scope || ""),
    expires_at: nowSec + lifetime,
    refresh_expires_at:
      Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0 ? nowSec + refreshExpiresIn : 0,
    // The guide names the id_token's sub claim as the stable account identifier.
    account_id: idTokenSubject(body.id_token),
  };
}

// Read Coway's OpenID discovery document (cached for a day). The device-flow
// endpoints are read from it rather than hard-coded, as Coway's guide asks.
async function discover(http, options = {}) {
  if (!options.force && discoveryCache && Date.now() - discoveryCache.fetchedAt < DISCOVERY_TTL_MS) {
    return discoveryCache.endpoints;
  }
  const res = await http(DISCOVERY_URL, {
    headers: { Accept: "application/json", "User-Agent": userAgent() },
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (!res.ok || !body || typeof body !== "object") {
    throw new AuthError("sign_in_failed", `Coway sign-in discovery failed (HTTP ${res.status}).`);
  }
  const grants = body.grant_types_supported;
  if (!Array.isArray(grants) || !grants.includes(DEVICE_GRANT)) {
    throw new AuthError("sign_in_failed", "Coway sign-in does not offer device authorization right now.");
  }
  const deviceAuthorization = assertCowayHost(body.device_authorization_endpoint, "device authorization endpoint");
  const token = assertCowayHost(body.token_endpoint, "token endpoint");
  const endpoints = {
    deviceAuthorization,
    token,
    revocation: body.revocation_endpoint ? assertCowayHost(body.revocation_endpoint, "revocation endpoint") : "",
  };
  discoveryCache = { fetchedAt: Date.now(), endpoints };
  return endpoints;
}

// POST the device_authorization endpoint — start a sign-in: the user opens
// `verificationUri` in a browser, approves the code, and the hub polls for the
// token.
async function deviceAuthorize(http, options = {}) {
  const cid = clientId(options.clientId);
  const endpoints = await discover(http, options);
  const params = {
    client_id: cid,
    scope: SCOPE,
    device_name: options.deviceName || DEVICE_NAME,
  };
  if (options.deviceId) params.device_id = String(options.deviceId);
  const res = await http(endpoints.deviceAuthorization, {
    method: "POST",
    headers: headers(),
    body: form(params),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (!res.ok || !body || !body.device_code || !body.user_code) {
    throw new AuthError("sign_in_failed", `Coway did not start a sign-in: ${describe(body, res.status)}`);
  }
  const intervalSeconds = Number(body.interval) > 0 ? Number(body.interval) : 5;
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : DEFAULT_CODE_LIFETIME_S;
  return {
    deviceCode: String(body.device_code),
    userCode: String(body.user_code),
    verificationUri: String(body.verification_uri || ""),
    verificationUriComplete: String(body.verification_uri_complete || body.verification_uri || ""),
    intervalMs: Math.max(MIN_POLL_INTERVAL_MS, intervalSeconds * 1000),
    expiresAtMs: Date.now() + expiresIn * 1000,
    tokenEndpoint: endpoints.token,
  };
}

// POST the token endpoint with the device code. Resolves `{ status: "pending" }`
// while the user has not approved, `{ status: "slow_down" }` when Coway asks
// for a longer interval, `{ status: "ok", tokens }` once approved, and throws
// an AuthError for a flow that ended (access_denied, expired_token).
async function pollDeviceToken(http, flow, options = {}) {
  if (!flow || !flow.deviceCode) {
    throw new AuthError("sign_in_failed", "No Coway sign-in is in progress.");
  }
  const cid = clientId(options.clientId);
  const endpoint = flow.tokenEndpoint || (await discover(http, options)).token;
  const res = await http(endpoint, {
    method: "POST",
    headers: headers(),
    body: form({
      client_id: cid,
      device_code: flow.deviceCode,
      grant_type: DEVICE_GRANT,
    }),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (res.ok && body && body.access_token) {
    return { status: "ok", tokens: normalizeTokens(body, options.nowMs) };
  }
  const error = body && body.error;
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") return { status: "slow_down" };
  throw new AuthError("sign_in_failed", `Coway sign-in did not finish: ${describe(body, res.status)}`);
}

// POST the token endpoint with the refresh token. Coway may rotate the refresh
// token on a refresh, so the caller must persist what comes back. A rejected
// refresh token is terminal; a server/network failure is transient and must
// keep the stored refresh token.
async function refreshTokens(http, refreshToken, options = {}) {
  if (!refreshToken) {
    throw new AuthError(
      "not_signed_in",
      'Not signed in to Coway — open the plugin settings and tap "Sign in with Coway".',
    );
  }
  const cid = clientId(options.clientId);
  const endpoint = options.tokenEndpoint || (await discover(http, options)).token;
  const res = await http(endpoint, {
    method: "POST",
    headers: headers(),
    body: form({
      client_id: cid,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (res.ok && body && body.access_token) {
    const tokens = normalizeTokens(body, options.nowMs);
    // Always store whatever refresh_token the response contains; if one is
    // not returned, keep the one we just used rather than emptying the session.
    if (!tokens.refresh_token) tokens.refresh_token = refreshToken;
    return tokens;
  }
  if (res.status === 400 || res.status === 401 || (body && body.error === "invalid_grant")) {
    throw new AuthError(
      "invalid_grant",
      `Coway no longer accepts the stored sign-in (${describe(body, res.status)}). Open the plugin settings and tap "Sign in with Coway" again.`,
    );
  }
  throw new Error(`Coway token refresh failed: ${describe(body, res.status)}`);
}

// Test seam: forget the cached discovery document.
function __resetDiscovery() {
  discoveryCache = null;
}

module.exports = {
  DISCOVERY_URL,
  SCOPE,
  DEVICE_NAME,
  AuthError,
  isAuthError,
  userAgent,
  clientId,
  discover,
  deviceAuthorize,
  pollDeviceToken,
  refreshTokens,
  normalizeTokens,
  __resetDiscovery,
};
