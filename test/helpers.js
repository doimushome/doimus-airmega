"use strict";

const DISCOVERY_URL = "https://id.coway.com/r2/authorization/.well-known/openid-configuration";
const DEVICE_AUTH_URL = "https://id.coway.com/r2/authorization/oidc/device_authorization";
const TOKEN_URL = "https://id.coway.com/r2/authorization/oidc/token";
const API_ORIGIN = "https://iocare.iotsvc.coway.com";

const discoveryDocument = {
  issuer: "https://id.coway.com",
  device_authorization_endpoint: DEVICE_AUTH_URL,
  token_endpoint: TOKEN_URL,
  revocation_endpoint: "https://id.coway.com/r2/authorization/oidc/token/revoke",
  grant_types_supported: [
    "authorization_code",
    "refresh_token",
    "urn:ietf:params:oauth:grant-type:device_code",
  ],
};

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (body === undefined ? null : body),
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  };
}

function makeHttp(handler) {
  const requests = [];
  const http = async (url, init = {}) => {
    const req = {
      url: String(url),
      method: (init.method || "GET").toUpperCase(),
      headers: init.headers || {},
      body: init.body,
    };
    requests.push(req);
    const reply = await handler(req, requests.length);
    if (reply instanceof Error) throw reply;
    if (!reply) return makeResponse(404, { code: "E404", message: "not found" });
    return makeResponse(reply.status === undefined ? 200 : reply.status, reply.body);
  };
  http.requests = requests;
  return http;
}

function makeAuthHttp(overrides = {}) {
  return makeHttp((req) => {
    if (req.url === DISCOVERY_URL) {
      return overrides.discovery ? overrides.discovery(req) : { body: discoveryDocument };
    }
    if (req.url === DEVICE_AUTH_URL) {
      return overrides.deviceAuth
        ? overrides.deviceAuth(req)
        : {
            body: {
              device_code: "device-code-1",
              user_code: "ABCD-EFGH",
              verification_uri: "https://id.coway.com/r2/authorization/activate",
              verification_uri_complete:
                "https://id.coway.com/r2/authorization/activate?user_code=ABCD-EFGH",
              expires_in: 600,
              interval: 5,
            },
          };
    }
    if (req.url === TOKEN_URL) {
      return overrides.token ? overrides.token(req) : { body: {} };
    }
    if (overrides.other) return overrides.other(req);
    return { status: 404, body: {} };
  });
}

function formOf(body) {
  return Object.fromEntries(new URLSearchParams(String(body || "")).entries());
}

// A fake Coway API + sign-in HTTP function: discovery and token run on
// id.coway.com, everything else is routed by path under the IoCare+ API host.
function apiHttp(routes, overrides = {}) {
  return makeHttp((req) => {
    if (req.url === DISCOVERY_URL) {
      return overrides.discovery ? overrides.discovery(req) : { body: discoveryDocument };
    }
    if (req.url === TOKEN_URL) {
      if (overrides.token) return overrides.token(req);
      return {
        body: {
          access_token: "access-2",
          refresh_token: "refresh-2",
          token_type: "bearer",
          expires_in: 3600,
          refresh_expires_in: 604800,
        },
      };
    }
    const url = new URL(req.url);
    if (url.origin === API_ORIGIN) {
      const path = url.pathname.replace("/api/v1", "");
      const route = routes[path];
      if (route !== undefined) {
        return typeof route === "function" ? route(req, url) : route;
      }
    }
    return { status: 404, body: { code: "E404", message: "unhandled" } };
  });
}

function sessionStub(tokens) {
  let current = tokens;
  const stub = {
    load: () => current,
    save: (next) => {
      current = next;
      stub.saved.push(next);
      return true;
    },
    clear: () => {
      current = null;
      stub.cleared = true;
      return true;
    },
    saved: [],
    cleared: false,
    get current() {
      return current;
    },
  };
  return stub;
}

module.exports = {
  DISCOVERY_URL,
  DEVICE_AUTH_URL,
  TOKEN_URL,
  API_ORIGIN,
  discoveryDocument,
  makeHttp,
  makeAuthHttp,
  apiHttp,
  formOf,
  sessionStub,
};
