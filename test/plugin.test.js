"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert");

const plugin = require("../index");
const auth = require("../auth");
const session = require("../session");
const { makeAuthHttp, formOf } = require("./helpers");

function makeApi(config) {
  const handlers = { action: null };
  const devices = [];
  const updates = [];
  const logs = [];
  const api = {
    onAction(fn) {
      handlers.action = fn;
      return () => {
        if (handlers.action === fn) handlers.action = null;
      };
    },
    onCommand() {
      return () => {};
    },
    registerDevice(device) {
      devices.push(device);
    },
    updateDeviceState(id, patch) {
      updates.push({ id, patch });
    },
    getConfig() {
      return config;
    },
    log(level, message) {
      logs.push({ level, message });
    },
  };
  return {
    api,
    action(name, params) {
      return handlers.action(name, params);
    },
    devices,
    updates,
    logs,
  };
}

function withTempSession(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airmega-plugin-"));
  session.__setSessionPath(path.join(dir, "doimus-airmega-session.json"));
  session.__setDeviceIdPath(path.join(dir, "doimus-airmega-device-id"));
  return Promise.resolve(fn(dir)).finally(() => {
    plugin.__resetSignIn();
    plugin.stop();
    plugin.__setHttp(null);
    plugin.__setTransport(null);
    session.__setSessionPath(null);
    session.__setDeviceIdPath(null);
    auth.__resetDiscovery();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("without a session the plugin waits for sign-in and the login action returns Coway's link", () =>
  withTempSession(async () => {
    auth.__resetDiscovery();
    const http = makeAuthHttp();
    plugin.__setHttp(http);
    const harness = makeApi({ clientId: "test-client" });

    plugin.start({ clientId: "test-client" }, harness.api);

    assert.ok(harness.logs.some((l) => l.level === "warn" && /Not signed in/.test(l.message)));
    assert.deepStrictEqual(await harness.action("airmega.status", {}), { state: "waiting" });

    const testResult = await harness.action("testConfig", {});
    assert.strictEqual(testResult.ok, false);
    assert.match(testResult.message, /Not signed in/);

    const login = await harness.action("airmega.login", {});
    assert.strictEqual(login.ok, true);
    assert.match(login.message, /^Open https:\/\/id\.coway\.com\//);

    const status = await harness.action("airmega.status", {});
    assert.strictEqual(status.state, "waiting");
    assert.strictEqual(status.qr, "https://id.coway.com/r2/authorization/activate?user_code=ABCD-EFGH");

    const deviceRequest = http.requests.find((r) => r.url === "https://id.coway.com/r2/authorization/oidc/device_authorization");
    assert.ok(deviceRequest);
    const body = formOf(deviceRequest.body);
    assert.strictEqual(body.client_id, "test-client");
    assert.strictEqual(body.device_name, "Doimus Airmega");
  }));

test("approving the sign-in stores the session and reports the account as linked", () =>
  withTempSession(async () => {
    auth.__resetDiscovery();
    const http = makeAuthHttp({
      token: () => ({
        body: {
          access_token: "access-x",
          refresh_token: "refresh-x",
          token_type: "Bearer",
          expires_in: 3600,
        },
      }),
    });
    plugin.__setHttp(http);
    const harness = makeApi({ clientId: "test-client" });
    plugin.start({ clientId: "test-client" }, harness.api);

    const login = await harness.action("airmega.login", {});
    assert.strictEqual(login.ok, true);
    await plugin.__pollSignIn();

    assert.ok(session.load(), "session saved after the device was approved");
    assert.strictEqual(session.load().refresh_token, "refresh-x");
    assert.deepStrictEqual(await harness.action("airmega.status", {}), {
      state: "linked",
      deviceCount: 0,
    });
  }));
