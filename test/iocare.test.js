"use strict";

// The Coway device-authorization flow and the IoCare+ API client, exercised
// against a fake HTTP function. The request bodies asserted here are the ones
// Coway's device flow expects: the public client id, the device-code grant and
// the refresh-token grant.

const test = require("node:test");
const assert = require("node:assert");

const auth = require("../auth");
const { IocareClient, RateLimitedError } = require("../iocare");
const { DEVICE_AUTH_URL, TOKEN_URL, API_ORIGIN, makeAuthHttp, apiHttp, formOf, sessionStub } = require("./helpers");

const CLIENT_ID = "test-client";
const NOW_MS = Date.UTC(2027, 0, 1);
const NOW_SEC = Math.floor(NOW_MS / 1000);

const DEVICE = {
  deviceId: "SERIAL1",
  name: "Airmega 250S",
  modelCode: "02FL8",
  productModel: "AP-1720G",
  placeId: 414094,
};

function liveSession(overrides = {}) {
  return sessionStub({
    access_token: "access-1",
    refresh_token: "refresh-1",
    token_type: "bearer",
    expires_at: NOW_SEC + 3600,
    ...overrides,
  });
}

function makeClient(http, session, options = {}) {
  return new IocareClient({
    http,
    session,
    clientId: options.clientId === undefined ? CLIENT_ID : options.clientId,
    now: options.now || (() => NOW_MS),
    timezone: "UTC",
    log: { debug() {}, warn() {}, info() {}, error() {} },
  });
}

function apiRoutes(overrides = {}) {
  const base = {
    "/com/my-info": {
      body: { code: "S1000", data: { memberInfo: { countryCode: "IT", email: "owner@example.com" } } },
    },
    "/com/places": {
      body: { code: "S1000", data: { content: [{ placeId: 414094, placeName: "Home" }] } },
    },
    "/com/places/414094/devices": {
      body: {
        code: "S1000",
        data: {
          content: [
            {
              placeId: 414094,
              dvcNick: "Airmega 250S",
              deviceSerial: "SERIAL1",
              categoryName: "청정기",
              modelCode: "02FL8",
              productModel: "AP-1720G",
            },
            {
              placeId: 414094,
              dvcNick: "Not a purifier",
              deviceSerial: "OTHER1",
              categoryName: "something else",
            },
          ],
        },
      },
    },
    "/com/devices/SERIAL1/connection": { body: { code: "S1000", data: { isConnection: true } } },
    "/com/devices/SERIAL1/status": {
      body: {
        code: "S1000",
        data: { statusInfo: { attributes: { "0001": 1, "0002": 2, "0003": 0, "000E": 1, "002F": 1 } } },
      },
    },
    "/com/devices/SERIAL1/sensor": {
      body: { code: "S1000", data: { sensorInfo: { attributes: { "0001": 1, "0002": 3, "0011": 34, "0012": 100 } } } },
    },
    "/com/places/414094/devices/SERIAL1/supplies": {
      body: {
        code: "S1000",
        data: {
          suppliesList: [
            { supplyNm: "Pre-Filter", preFilterYn: "Y", filterRemainStatus: "INITIAL", filterRemain: 0 },
            { supplyNm: "Max2 Filter", preFilterYn: "N", filterRemainStatus: "REPLACE_IMMEDIATELY", filterRemain: 0 },
          ],
        },
      },
    },
  };
  return { ...base, ...overrides };
}

// ── auth: device authorization flow ─────────────────────────────────────────

test("deviceAuthorize posts the client id and device identity and returns the user-facing flow", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp();
  const flow = await auth.deviceAuthorize(http, { clientId: CLIENT_ID, deviceId: "device-42" });

  assert.strictEqual(http.requests.length, 2);
  assert.strictEqual(http.requests[0].url, auth.DISCOVERY_URL);
  assert.strictEqual(http.requests[0].method, "GET");
  const request = http.requests[1];
  assert.strictEqual(request.url, DEVICE_AUTH_URL);
  assert.strictEqual(request.method, "POST");
  assert.strictEqual(request.headers["Content-Type"], "application/x-www-form-urlencoded");
  const body = formOf(request.body);
  assert.strictEqual(body.client_id, CLIENT_ID);
  assert.strictEqual(body.scope, "openid offline_access device");
  assert.strictEqual(body.device_name, "Doimus Airmega");
  assert.strictEqual(body.device_id, "device-42");
  assert.strictEqual(body.client_secret, undefined, "device flow has no client secret");

  assert.strictEqual(flow.deviceCode, "device-code-1");
  assert.strictEqual(flow.userCode, "ABCD-EFGH");
  assert.strictEqual(flow.verificationUriComplete, "https://id.coway.com/r2/authorization/activate?user_code=ABCD-EFGH");
  assert.strictEqual(flow.tokenEndpoint, TOKEN_URL);
  assert.strictEqual(flow.intervalMs, 5000);
  assert.ok(flow.expiresAtMs > Date.now());
});

test("deviceAuthorize explains a failure instead of returning an unusable flow", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    deviceAuth: () => ({ status: 400, body: { error: "invalid_request", error_description: "client not found." } }),
  });
  await assert.rejects(() => auth.deviceAuthorize(http, { clientId: CLIENT_ID }), /client not found/);
});

test("pollDeviceToken keeps waiting while Coway reports authorization_pending", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    token: () => ({ status: 400, body: { error: "authorization_pending" } }),
  });
  const result = await auth.pollDeviceToken(
    http,
    { deviceCode: "device-code-1", tokenEndpoint: TOKEN_URL },
    { clientId: CLIENT_ID },
  );
  assert.deepStrictEqual(result, { status: "pending" });

  const body = formOf(http.requests[0].body);
  assert.strictEqual(body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  assert.strictEqual(body.device_code, "device-code-1");
  assert.strictEqual(body.client_id, CLIENT_ID);
});

test("pollDeviceToken reports slow_down so the caller can back off", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({ token: () => ({ status: 400, body: { error: "slow_down" } }) });
  assert.deepStrictEqual(
    await auth.pollDeviceToken(
      http,
      { deviceCode: "device-code-1", tokenEndpoint: TOKEN_URL },
      { clientId: CLIENT_ID },
    ),
    { status: "slow_down" },
  );
});

test("pollDeviceToken returns the tokens with an absolute expiry once the user approves", async () => {
  auth.__resetDiscovery();
  const idToken = `x.${Buffer.from(JSON.stringify({ sub: "account-1" })).toString("base64url")}.y`;
  const http = makeAuthHttp({
    token: () => ({
      body: {
        access_token: "access-2",
        refresh_token: "refresh-2",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_expires_in: 604800,
        id_token: idToken,
      },
    }),
  });
  const result = await auth.pollDeviceToken(
    http,
    { deviceCode: "device-code-1", tokenEndpoint: TOKEN_URL },
    { clientId: CLIENT_ID, nowMs: NOW_MS },
  );
  assert.strictEqual(result.status, "ok");
  assert.strictEqual(result.tokens.access_token, "access-2");
  assert.strictEqual(result.tokens.refresh_token, "refresh-2");
  assert.strictEqual(result.tokens.expires_at, NOW_SEC + 3600);
  assert.strictEqual(result.tokens.refresh_expires_at, NOW_SEC + 604800);
  assert.strictEqual(result.tokens.account_id, "account-1");
});

test("discovery without the device-code grant stops sign-in", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    discovery: () => ({
      body: {
        device_authorization_endpoint: "https://id.coway.com/r2/authorization/oidc/device_authorization",
        token_endpoint: TOKEN_URL,
        grant_types_supported: ["authorization_code", "refresh_token"],
      },
    }),
  });
  await assert.rejects(
    () => auth.deviceAuthorize(http, { clientId: CLIENT_ID }),
    (err) => auth.isAuthError(err) && /device authorization/.test(err.message),
  );
});

test("pollDeviceToken turns a finished flow into an AuthError with Coway's own words", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    token: () => ({ status: 400, body: { error: "access_denied", error_description: "The user denied the request" } }),
  });
  await assert.rejects(
    () =>
      auth.pollDeviceToken(
        http,
        { deviceCode: "device-code-1", tokenEndpoint: TOKEN_URL },
        { clientId: CLIENT_ID },
      ),
    (err) => err.name === "AuthError" && /denied/.test(err.message),
  );
});

test("a token response without a lifetime must not read as valid forever", () => {
  const tokens = auth.normalizeTokens({ access_token: "a", refresh_token: "r" }, NOW_MS);
  assert.strictEqual(tokens.expires_at, NOW_SEC + 3600);
});

test("refreshTokens posts the refresh grant and returns the rotated tokens", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    token: () => ({
      body: {
        access_token: "access-3",
        refresh_token: "refresh-3",
        token_type: "Bearer",
        expires_in: 3600,
      },
    }),
  });
  const tokens = await auth.refreshTokens(http, "refresh-2", { clientId: CLIENT_ID, nowMs: NOW_MS });
  const request = http.requests.find((r) => r.url === TOKEN_URL);
  assert.strictEqual(request.method, "POST");
  const body = formOf(request.body);
  assert.strictEqual(body.grant_type, "refresh_token");
  assert.strictEqual(body.refresh_token, "refresh-2");
  assert.strictEqual(body.client_id, CLIENT_ID);
  assert.strictEqual(tokens.access_token, "access-3");
  assert.strictEqual(tokens.refresh_token, "refresh-3");
});

test("a refresh response without a refresh_token keeps the stored one", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp({
    token: () => ({ body: { access_token: "access-4", expires_in: 3600, token_type: "Bearer" } }),
  });
  const tokens = await auth.refreshTokens(http, "refresh-4", { clientId: CLIENT_ID, nowMs: NOW_MS });
  assert.strictEqual(tokens.access_token, "access-4");
  assert.strictEqual(tokens.refresh_token, "refresh-4");
});

test("a rejected refresh token is terminal, a server error is not", async () => {
  auth.__resetDiscovery();
  const rejected = makeAuthHttp({
    token: () => ({ status: 400, body: { error: "invalid_grant", error_description: "invalid refresh_token" } }),
  });
  await assert.rejects(
    () => auth.refreshTokens(rejected, "stale-refresh", { clientId: CLIENT_ID }),
    (err) => auth.isAuthError(err) && err.code === "invalid_grant" && /invalid refresh_token/.test(err.message),
  );

  const unavailable = makeAuthHttp({ token: () => ({ status: 503, body: {} }) });
  await assert.rejects(
    () => auth.refreshTokens(unavailable, "refresh-2", { clientId: CLIENT_ID }),
    (err) => !auth.isAuthError(err) && /HTTP 503/.test(err.message),
  );
});

test("refreshing without a stored refresh token says to sign in rather than calling Coway", async () => {
  auth.__resetDiscovery();
  const http = makeAuthHttp();
  await assert.rejects(
    () => auth.refreshTokens(http, "", { clientId: CLIENT_ID }),
    (err) => auth.isAuthError(err) && err.code === "not_signed_in",
  );
  assert.strictEqual(http.requests.length, 0);
});

test("a missing client id is reported instead of calling Coway", async () => {
  const previous = process.env.DOIMUS_AIRMEGA_CLIENT_ID;
  delete process.env.DOIMUS_AIRMEGA_CLIENT_ID;
  try {
    auth.__resetDiscovery();
    const http = makeAuthHttp();
    await assert.rejects(
      () => auth.deviceAuthorize(http, {}),
      (err) => auth.isAuthError(err) && err.code === "client_not_configured",
    );
    assert.strictEqual(http.requests.length, 0);
  } finally {
    if (previous !== undefined) process.env.DOIMUS_AIRMEGA_CLIENT_ID = previous;
  }
});

// ── IoCare+ API client ──────────────────────────────────────────────────────

test("listPurifiers reads account, places and devices and keeps only purifiers", async () => {
  const session = liveSession();
  const http = apiHttp(apiRoutes());
  const client = makeClient(http, session);

  const { devices, member } = await client.listPurifiers();

  assert.deepStrictEqual(devices, [DEVICE]);
  assert.strictEqual(member.email, "owner@example.com");
  const paths = http.requests.map((r) => new URL(r.url).pathname);
  assert.ok(paths.includes("/api/v1/com/my-info"));
  assert.ok(paths.includes("/api/v1/com/places"));
  assert.ok(paths.includes("/api/v1/com/places/414094/devices"));
  const placesReq = http.requests.find((r) => new URL(r.url).pathname === "/api/v1/com/places");
  assert.strictEqual(new URL(placesReq.url).searchParams.get("countryCode"), "IT");
  assert.strictEqual(new URL(placesReq.url).searchParams.get("timezoneId"), "UTC");

  const apiReq = http.requests[0];
  assert.strictEqual(apiReq.headers.authorization, "Bearer access-1");
  assert.strictEqual(apiReq.headers.region, "NUS");
  assert.match(apiReq.headers["user-agent"], /^doimus-airmega\//);
});

test("readDevice reads connection, status, sensor and supplies, and caches supplies", async () => {
  const session = liveSession();
  const http = apiHttp(apiRoutes());
  const client = makeClient(http, session);

  const snapshot = await client.readDevice(DEVICE);
  assert.strictEqual(snapshot.online, true);
  assert.strictEqual(snapshot.status["0001"], 1);
  assert.strictEqual(snapshot.status["0002"], 2);
  assert.strictEqual(snapshot.sensor["0001"], 1);
  assert.strictEqual(snapshot.supplies[0].supplyNm, "Pre-Filter");

  const suppliesRequests = () =>
    http.requests.filter((r) => new URL(r.url).pathname.endsWith("/supplies")).length;
  assert.strictEqual(suppliesRequests(), 1);

  const second = await client.readDevice(DEVICE);
  assert.strictEqual(second.online, true);
  assert.strictEqual(suppliesRequests(), 1, "supplies are cached for 30 minutes");
});

test("readDevice skips state reads for an offline purifier", async () => {
  const session = liveSession();
  const routes = apiRoutes({
    "/com/devices/SERIAL1/connection": { body: { code: "S1000", data: { isConnection: false } } },
  });
  const http = apiHttp(routes);
  const client = makeClient(http, session);

  const snapshot = await client.readDevice(DEVICE);
  assert.deepStrictEqual(snapshot, { online: false, status: null, sensor: {}, supplies: [] });
  assert.strictEqual(http.requests.length, 1);
});

test("an access token near expiry is refreshed before the API call and persisted", async () => {
  auth.__resetDiscovery();
  const session = liveSession({ expires_at: NOW_SEC + 60 });
  const http = apiHttp(apiRoutes());
  const client = makeClient(http, session);

  const member = await client.getMemberInfo();
  assert.strictEqual(member.countryCode, "IT");
  assert.strictEqual(session.saved.length, 1);
  assert.strictEqual(session.saved[0].access_token, "access-2");
  const tokenReq = http.requests.find((r) => r.url === TOKEN_URL);
  assert.ok(tokenReq);
  assert.strictEqual(formOf(tokenReq.body).grant_type, "refresh_token");
  const apiReq = http.requests[http.requests.length - 1];
  assert.strictEqual(apiReq.headers.authorization, "Bearer access-2");
});

test("a 401 triggers one token refresh and retry", async () => {
  auth.__resetDiscovery();
  const session = liveSession();
  let rejectedCalls = 0;
  const http = apiHttp({
    "/com/my-info": (req) => {
      if (req.headers.authorization === "Bearer access-1") {
        rejectedCalls++;
        return { status: 401, body: { code: "F1016", message: "Unauthenticated (Token is expired)" } };
      }
      return { body: { code: "S1000", data: { memberInfo: { countryCode: "IT" } } } };
    },
  });
  const client = makeClient(http, session);

  const member = await client.getMemberInfo();
  assert.strictEqual(member.countryCode, "IT");
  assert.strictEqual(rejectedCalls, 1);
  assert.strictEqual(session.saved.length, 1);
  const apiRequests = http.requests.filter((r) => r.url.startsWith(API_ORIGIN));
  assert.strictEqual(apiRequests.length, 2);
  assert.strictEqual(apiRequests[1].headers.authorization, "Bearer access-2");
});

test("a 401 that survives the refresh is reported as a rejected sign-in", async () => {
  auth.__resetDiscovery();
  const session = liveSession();
  const http = apiHttp({
    "/com/my-info": { status: 401, body: { code: "F1016", message: "Unauthenticated (Token is expired)" } },
  });
  const client = makeClient(http, session);
  await assert.rejects(
    () => client.getMemberInfo(),
    (err) => auth.isAuthError(err) && err.code === "unauthorized",
  );
});

test("a 429 rate limit is surfaced and pauses the client", async () => {
  const session = liveSession();
  const http = apiHttp({
    "/com/my-info": { status: 429, body: { code: "F1004", message: "Too Many Requests" } },
  });
  const client = makeClient(http, session);
  await assert.rejects(() => client.getMemberInfo(), (err) => err instanceof RateLimitedError);
  assert.strictEqual(client.isRateLimited(), true);
});

test("a rejected refresh token clears the stored session", async () => {
  auth.__resetDiscovery();
  const session = liveSession({ expires_at: NOW_SEC + 60 });
  const http = apiHttp(apiRoutes(), {
    token: () => ({ status: 400, body: { error: "invalid_grant", error_description: "invalid refresh_token" } }),
  });
  const client = makeClient(http, session);
  await assert.rejects(
    () => client.getMemberInfo(),
    (err) => auth.isAuthError(err) && err.code === "invalid_grant",
  );
  assert.strictEqual(session.cleared, true);
  assert.strictEqual(session.current, null);
});

test("sendCommand posts the attribute map to the device's control endpoint", async () => {
  const session = liveSession();
  const http = apiHttp({
    "/com/places/414094/devices/SERIAL1/control-status": { body: { code: "S1000", data: {} } },
  });
  const client = makeClient(http, session);
  await client.sendCommand(DEVICE, { "0001": "1" });
  const request = http.requests[0];
  assert.strictEqual(request.method, "POST");
  assert.strictEqual(new URL(request.url).pathname, "/api/v1/com/places/414094/devices/SERIAL1/control-status");
  assert.deepStrictEqual(JSON.parse(request.body), {
    attributes: { "0001": "1" },
    isMultiControl: false,
    refreshFlag: false,
  });
});

test("an error response becomes a readable error instead of fake state", async () => {
  const session = liveSession();
  const http = apiHttp({
    "/com/devices/SERIAL1/status": { status: 500, body: { code: "E5000", message: "boom" } },
  });
  const client = makeClient(http, session);
  await assert.rejects(() => client.getStatus(DEVICE), /Coway server error.*boom/);
});
