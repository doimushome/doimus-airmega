"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert");

const session = require("../session");

function withTempSessionDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airmega-session-"));
  session.__setSessionPath(path.join(dir, "doimus-airmega-session.json"));
  session.__setDeviceIdPath(path.join(dir, "doimus-airmega-device-id"));
  try {
    return fn(dir);
  } finally {
    session.__setSessionPath(null);
    session.__setDeviceIdPath(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("tokens round-trip through the session file with mode 0600", () => {
  withTempSessionDir(() => {
    assert.strictEqual(session.load(), null);

    const tokens = {
      access_token: "access-1",
      refresh_token: "refresh-1",
      token_type: "Bearer",
      expires_at: 1234,
      refresh_expires_at: 5678,
    };
    assert.strictEqual(session.save(tokens), true);

    const loaded = session.load();
    assert.strictEqual(loaded.access_token, "access-1");
    assert.strictEqual(loaded.refresh_token, "refresh-1");
    assert.strictEqual(loaded.expires_at, 1234);
    assert.strictEqual(loaded.refresh_expires_at, 5678);
    assert.strictEqual(fs.statSync(session.sessionFilePath()).mode & 0o777, 0o600);

    assert.strictEqual(session.clear(), true);
    assert.strictEqual(session.load(), null);
  });
});

test("an old-format session file or a session without a refresh token reads as signed out", () => {
  withTempSessionDir((dir) => {
    const file = path.join(dir, "doimus-airmega-session.json");
    fs.writeFileSync(file, JSON.stringify({ accessToken: "old-access", refreshToken: "old-refresh" }));
    assert.strictEqual(session.load(), null);

    fs.writeFileSync(file, JSON.stringify({ access_token: "a" }));
    assert.strictEqual(session.load(), null);

    assert.strictEqual(session.save({ access_token: "no-refresh" }), false);
  });
});

test("the device id is generated once and persisted for later sign-ins", () => {
  withTempSessionDir(() => {
    assert.strictEqual(session.loadDeviceId(), null);
    const first = session.ensureDeviceId();
    assert.match(first, /^doimus-airmega-/);
    assert.strictEqual(session.ensureDeviceId(), first);
    assert.strictEqual(session.loadDeviceId(), first);
    assert.strictEqual(fs.statSync(session.deviceIdFilePath()).mode & 0o777, 0o600);
  });
});
