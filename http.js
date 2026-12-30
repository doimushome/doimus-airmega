"use strict";

// A small fetch-compatible client over node:http/https.
//
// Global fetch is undici: its parser and connection pool cost noticeably more
// RSS per plugin process than node:http, and every Doimus plugin gets its own
// process on a small hub. This implements the subset these plugins use:
// method, headers, string/URLSearchParams body, signal (AbortSignal timeout).
// A response exposes ok, status, json() and text().

const http = require("node:http");
const https = require("node:https");

function abortError() {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve(Buffer.concat(chunks)));
    res.on("error", reject);
  });
}

function toResponse(res) {
  const body = collect(res);
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    json: () => body.then((buf) => JSON.parse(buf.toString("utf8"))),
    text: () => body.then((buf) => buf.toString("utf8")),
  };
}

function httpFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const mod = target.protocol === "https:" ? https : http;

    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) {
      if (value !== undefined && value !== null) headers[key] = value;
    }

    let body = init.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !Buffer.isBuffer(body)) {
      body = body.toString();
    }
    const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
    if (body !== undefined && body !== null && !hasLength) {
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    const req = mod.request(target, { method: init.method || "GET", headers }, (res) => {
      resolve(toResponse(res));
    });

    req.on("error", reject);

    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(abortError());
        return;
      }
      const onAbort = () => req.destroy(abortError());
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal.removeEventListener("abort", onAbort));
    }

    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

module.exports = { httpFetch };
