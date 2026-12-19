"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { IOCareClient } = require("../iocare");

const silentLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

test("auth code is exchanged for tokens without a password login", async () => {
  const calls = [];
  const client = new IOCareClient({
    authCode: "one-time-code",
    log: silentLog,
    session: null,
    persistSession: false,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        data: { accessToken: "access-1", refreshToken: "refresh-1" },
      });
    },
  });

  await client.authorize();

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, "https://iocareapi.iot.coway.com/api/v1/com/token");
  assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
    authCode: "one-time-code",
    redirectUrl: "https://iocare-redirect.iot.coway.com/redirect_bridge.html",
  });
  assert.strictEqual(client.accessToken, "access-1");
  assert.strictEqual(client.refreshToken, "refresh-1");
});

test("a consumed code fails loudly instead of falling back to a password", async () => {
  const client = new IOCareClient({
    authCode: "used-code",
    username: "user@example.com",
    password: "secret",
    log: silentLog,
    session: null,
    persistSession: false,
    fetchImpl: async () =>
      jsonResponse({ message: "invalid authorization code" }, 400),
  });

  await assert.rejects(() => client.authorize(), /sign in again/i);
  assert.strictEqual(client.accessToken, null);
});

test("a rejected re-sign-in code keeps the working cached session", async () => {
  const warnings = [];
  const client = new IOCareClient({
    authCode: "fresh-code",
    log: { ...silentLog, warn: (m) => warnings.push(m) },
    session: {
      codeHash: crypto.createHash("sha256").update("older-code").digest("hex"),
      accessToken: "cached-access",
      refreshToken: "cached-refresh",
    },
    persistSession: false,
    fetchImpl: async () => jsonResponse({ message: "invalid authorization code" }, 400),
  });

  await client.authorize();

  assert.strictEqual(client.accessToken, "cached-access");
  assert.strictEqual(client.refreshToken, "cached-refresh");
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /sign-in code rejected.*session already cached/i);
});

test("a cached session for the same code skips the exchange", async () => {
  let called = false;
  const codeHash = crypto.createHash("sha256").update("one-time-code").digest("hex");
  const client = new IOCareClient({
    authCode: "one-time-code",
    log: silentLog,
    session: { accessToken: "cached-access", refreshToken: "cached-refresh", codeHash },
    persistSession: false,
    fetchImpl: async () => {
      called = true;
      throw new Error("should not fetch");
    },
  });

  await client.authorize();

  assert.strictEqual(called, false);
  assert.strictEqual(client.accessToken, "cached-access");
  assert.strictEqual(client.refreshToken, "cached-refresh");
});

test("expired code-only session asks the user to sign in again", async () => {
  const client = new IOCareClient({
    authCode: "one-time-code",
    log: silentLog,
    session: null,
    persistSession: false,
    fetchImpl: async () => {
      throw new Error("should not fetch");
    },
  });

  await assert.rejects(() => client.reauthorize(), /session expired.*sign in with Coway again/i);
});
