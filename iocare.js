// SPDX-License-Identifier: Apache-2.0
//
// Originally ported from homebridge-airmega (Apache-2.0) —
// https://github.com/apexskier/homebridge-airmega. Modified for Doimus: the
// client now talks to Coway's IoCare+ API (iocare.iotsvc.coway.com) with a
// Coway ID device-flow bearer token, using node:http in place of undici fetch.
//
// Full attribution and the upstream licence text: see NOTICE.

"use strict";

// Coway IoCare+ API client.
//
// Every request goes through one pipeline: token freshness, a one-shot 401
// refresh-and-retry, Coway's rate-limit response and its JSON error envelopes.

const auth = require("./auth");

const API_BASE = "https://iocare.iotsvc.coway.com/api/v1";
const REGION = "NUS";
const ACCEPT_LANGUAGE = "en-US,en;q=0.9";
const REQUEST_TIMEOUT_MS = 30000;
const REFRESH_LEAD_MS = 5 * 60 * 1000;
const SUPPLIES_TTL_MS = 30 * 60 * 1000;
const MIN_401_REFRESH_GAP_MS = 10 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;
const PURIFIER_CATEGORY = "청정기";

class RateLimitedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RateLimitedError";
    this.code = "rate_limited";
  }
}

async function readJson(res) {
  if (typeof res.json === "function") {
    return res.json().catch(() => null);
  }
  return null;
}

function describeBody(body, status) {
  if (body && typeof body.message === "string" && body.message) {
    return `${body.message} (HTTP ${status})`;
  }
  return `HTTP ${status}`;
}

function unwrapEnvelopeError(body) {
  if (!body || typeof body !== "object" || !body.error) return null;
  const err = body.error;
  return typeof err === "string" ? err : err.message || String(err);
}

function isUnauthenticatedMessage(message) {
  return /Unauthenticated|Token is expired|invalid token/i.test(String(message || ""));
}

class IocareClient {
  constructor(options = {}) {
    this.http = options.http;
    this.session = options.session;
    this.clientIdValue = options.clientId;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.log = options.log || {};
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.timezone = options.timezone || (tz ? tz : "UTC");
    this.tokens = null;
    this.lastRefreshAt = 0;
    this.refreshInFlight = null;
    this.suppliesCache = new Map();
    this.rateLimitedUntil = 0;
  }

  _clientId() {
    const value = typeof this.clientIdValue === "function" ? this.clientIdValue() : this.clientIdValue;
    return auth.clientId(value);
  }

  isRateLimited() {
    return this.now() < this.rateLimitedUntil;
  }

  authHeaders(accessToken) {
    return {
      region: REGION,
      "content-type": "application/json",
      accept: "*/*",
      authorization: `Bearer ${accessToken}`,
      "accept-language": ACCEPT_LANGUAGE,
      "user-agent": auth.userAgent(),
    };
  }

  buildUrl(path, params) {
    const url = new URL(API_BASE + path);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  loadTokens() {
    if (!this.tokens) this.tokens = this.session.load();
    return this.tokens;
  }

  async ensureFreshToken() {
    const tokens = this.loadTokens();
    if (!tokens) {
      throw new auth.AuthError(
        "not_signed_in",
        'Not signed in to Coway — open the plugin settings and tap "Sign in with Coway".',
      );
    }
    const expiresAtMs = Number(tokens.expires_at || 0) * 1000;
    if (!tokens.access_token || expiresAtMs - this.now() <= REFRESH_LEAD_MS) {
      await this.forceRefresh();
    }
  }

  // One in-flight refresh shared by concurrent callers: the poll can read
  // status and sensor while a command triggers its own request; without this
  // two refreshes would carry the same refresh token and could store a token
  // pair Coway already invalidated.
  forceRefresh() {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.doRefresh().finally(() => {
        this.refreshInFlight = null;
      });
    }
    return this.refreshInFlight;
  }

  async doRefresh() {
    const stored = this.session.load() || this.tokens;
    if (!stored || !stored.refresh_token) {
      throw new auth.AuthError(
        "not_signed_in",
        'Not signed in to Coway — open the plugin settings and tap "Sign in with Coway".',
      );
    }
    try {
      const tokens = await auth.refreshTokens(this.http, stored.refresh_token, {
        clientId: this._clientId(),
        nowMs: this.now(),
      });
      if (!this.session.save(tokens)) {
        this.log.warn?.(
          "the Coway session could not be written to the data directory — the sign-in will not survive a restart.",
        );
      }
      this.tokens = tokens;
      this.lastRefreshAt = this.now();
      return tokens;
    } catch (err) {
      if (err && err.name === "AuthError" && (err.code === "invalid_grant" || err.code === "not_signed_in")) {
        this.session.clear();
        this.tokens = null;
      }
      throw err;
    }
  }

  async recoverFrom401(usedToken) {
    if (this.tokens && this.tokens.access_token !== usedToken) return true;
    if (!this.refreshInFlight && this.now() - this.lastRefreshAt < MIN_401_REFRESH_GAP_MS) return false;
    await this.forceRefresh();
    return true;
  }

  async request(method, path, options = {}) {
    await this.ensureFreshToken();
    const context = options.context || path;
    const url = this.buildUrl(path, options.params);
    const usedToken = this.tokens.access_token;

    const send = () =>
      this.http(url, {
        method,
        headers: this.authHeaders(this.tokens.access_token),
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

    let res = await send();
    if (res.status === 401 && (await this.recoverFrom401(usedToken))) {
      res = await send();
    }
    const body = await readJson(res);

    if (res.status === 429) {
      this.rateLimitedUntil = this.now() + RATE_LIMIT_BACKOFF_MS;
      throw new RateLimitedError(
        `Coway is rate-limiting this account (${context}); pausing status updates for ${RATE_LIMIT_BACKOFF_MS / 60000} minutes.`,
      );
    }
    if (res.status === 401) {
      throw new auth.AuthError(
        "unauthorized",
        `Coway rejected this sign-in (${context}, HTTP 401). Open the plugin settings and tap "Sign in with Coway" again.`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      if (res.status >= 500) {
        throw new Error(`Coway server error (${context}): ${describeBody(body, res.status)}`);
      }
      throw new Error(`Coway API error (${context}): ${describeBody(body, res.status)}`);
    }

    const envelopeError = unwrapEnvelopeError(body);
    if (envelopeError) {
      if (isUnauthenticatedMessage(envelopeError)) {
        throw new auth.AuthError(
          "unauthorized",
          `Coway rejected this sign-in (${context}): ${envelopeError}. Open the plugin settings and tap "Sign in with Coway" again.`,
        );
      }
      throw new Error(`Coway error (${context}): ${envelopeError}`);
    }
    return body;
  }

  async getMemberInfo() {
    const body = await this.request("GET", "/com/my-info", { context: "account info" });
    return (body && body.data && body.data.memberInfo) || null;
  }

  async listPlaces(countryCode) {
    const body = await this.request("GET", "/com/places", {
      params: {
        countryCode,
        langCd: "en",
        pageIndex: "1",
        pageSize: "20",
        timezoneId: this.timezone,
      },
      context: "places",
    });
    const places = body && body.data && body.data.content;
    if (!Array.isArray(places)) {
      throw new Error("Coway places response has no content list.");
    }
    return places;
  }

  async listPlaceDevices(placeId) {
    const body = await this.request("GET", `/com/places/${encodeURIComponent(placeId)}/devices`, {
      params: { pageIndex: "0", pageSize: "100" },
      context: "devices",
    });
    const rows = body && body.data && body.data.content;
    if (!Array.isArray(rows)) {
      throw new Error("Coway devices response has no content list.");
    }
    return rows;
  }

  async listPurifiers() {
    const member = await this.getMemberInfo();
    const countryCode = member && member.countryCode;
    if (!countryCode) {
      throw new Error("Coway account info has no country code.");
    }
    const places = await this.listPlaces(countryCode);
    const devices = [];
    for (const place of places) {
      const rows = await this.listPlaceDevices(place.placeId);
      for (const row of rows) {
        if (row.categoryName !== PURIFIER_CATEGORY) continue;
        if (!row.deviceSerial) continue;
        devices.push({
          deviceId: String(row.deviceSerial),
          name: String(row.dvcNick || `Airmega ${row.deviceSerial}`),
          modelCode: String(row.modelCode || ""),
          productModel: String(row.productModel || ""),
          placeId: row.placeId !== undefined ? row.placeId : place.placeId,
        });
      }
    }
    return { devices, member };
  }

  async getConnection(device) {
    const body = await this.request("GET", `/com/devices/${encodeURIComponent(device.deviceId)}/connection`, {
      context: "connection",
    });
    const value = body && body.data && body.data.isConnection;
    return typeof value === "boolean" ? value : undefined;
  }

  async getStatus(device) {
    const body = await this.request("GET", `/com/devices/${encodeURIComponent(device.deviceId)}/status`, {
      context: "status",
    });
    const attributes = body && body.data && body.data.statusInfo && body.data.statusInfo.attributes;
    if (!attributes || typeof attributes !== "object" || Object.keys(attributes).length === 0) {
      throw new Error("Coway status response has no statusInfo attributes.");
    }
    return attributes;
  }

  async getSensor(device) {
    const body = await this.request("GET", `/com/devices/${encodeURIComponent(device.deviceId)}/sensor`, {
      context: "sensor",
    });
    const attributes = body && body.data && body.data.sensorInfo && body.data.sensorInfo.attributes;
    return attributes && typeof attributes === "object" ? attributes : {};
  }

  async getSupplies(device) {
    const cached = this.suppliesCache.get(device.deviceId);
    if (cached && this.now() - cached.fetchedAt < SUPPLIES_TTL_MS) {
      return cached.entries;
    }
    const body = await this.request(
      "GET",
      `/com/places/${encodeURIComponent(device.placeId)}/devices/${encodeURIComponent(device.deviceId)}/supplies`,
      {
        params: { membershipYn: "N", membershipType: "", langCd: "en" },
        context: "filter life",
      },
    );
    const list = body && body.data && body.data.suppliesList;
    const entries = Array.isArray(list) ? list : [];
    this.suppliesCache.set(device.deviceId, { fetchedAt: this.now(), entries });
    return entries;
  }

  // One poll of a purifier: connection first (an offline purifier has no
  // current state), then status (required), sensor and filter supplies
  // (best-effort; their failures must not discard the status we did read).
  async readDevice(device) {
    const connected = await this.getConnection(device);
    if (connected === false) {
      return { online: false, status: null, sensor: {}, supplies: [] };
    }
    const status = await this.getStatus(device);

    let sensor = {};
    try {
      sensor = await this.getSensor(device);
    } catch (err) {
      if ((err && err.name === "RateLimitedError") || auth.isAuthError(err)) throw err;
      this.log.debug?.(`Coway sensor read skipped: ${err.message || err}`);
    }

    let supplies = [];
    try {
      supplies = await this.getSupplies(device);
    } catch (err) {
      if ((err && err.name === "RateLimitedError") || auth.isAuthError(err)) throw err;
      this.log.debug?.(`Coway filter read skipped: ${err.message || err}`);
    }

    return { online: connected !== false, status, sensor, supplies };
  }

  async sendCommand(device, attributes) {
    const body = await this.request(
      "POST",
      `/com/places/${encodeURIComponent(device.placeId)}/devices/${encodeURIComponent(device.deviceId)}/control-status`,
      {
        body: { attributes, isMultiControl: false, refreshFlag: false },
        context: "control",
      },
    );
    if (body && body.header && body.header.error_code) {
      throw new Error(`Coway command failed: ${body.header.error_text || body.header.error_code}`);
    }
    return body;
  }
}

module.exports = {
  API_BASE,
  RATE_LIMIT_BACKOFF_MS,
  SUPPLIES_TTL_MS,
  RateLimitedError,
  IocareClient,
};
