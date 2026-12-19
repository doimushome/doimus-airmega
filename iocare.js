// SPDX-License-Identifier: Apache-2.0
//
// Ported from homebridge-airmega (Apache-2.0) — https://github.com/apexskier/homebridge-airmega
// Modified for Doimus: The IOCare client was rewritten against the vendor's documented REST endpoints, using node-html-parser in place of cheerio, and the function-id, mode and air-volume mappings were re-derived from observed device responses.
//
// Full attribution and the upstream licence text: see NOTICE.


const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

function sessionPath() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-airmega-session.json");
}

function loadSession() {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionPath(), "utf8"));
    if (raw && typeof raw.accessToken === "string" && raw.accessToken) return raw;
  } catch (_) {
    return null;
  }
  return null;
}

function saveSession(session) {
  const file = sessionPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function codeHash(authCode) {
  return crypto.createHash("sha256").update(authCode).digest("hex");
}

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 10_3_1 like Mac OS X) AppleWebKit/603.1.30 (KHTML, like Gecko) Version/10.0 Mobile/14E304 Safari/602.1 app",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

class IOCareClient {
  constructor(username, password, log) {
    const cfg = username && typeof username === "object" ? username : null;
    this.username = cfg ? cfg.username || null : username;
    this.password = cfg ? cfg.password || null : password;
    this.authCode = cfg ? cfg.authCode || null : null;
    this.log = cfg ? cfg.log || {} : log;
    this.fetchImpl = (cfg && cfg.fetchImpl) || fetch;
    this._canPersist = !cfg || cfg.persistSession !== false;
    this.accessToken = null;
    this.refreshToken = null;
    const session = cfg && cfg.session !== undefined ? cfg.session : loadSession();
    if (session) {
      const matches =
        this.authCode
          ? session.codeHash === codeHash(this.authCode)
          : this.username && session.username === this.username;
      if (matches) {
        this.accessToken = session.accessToken;
        this.refreshToken = session.refreshToken || null;
      } else if (this.authCode && session.accessToken) {
        // A browser re-sign-in produces a new one-time code, so its hash no
        // longer matches the cached session. Keep it as a fallback: a rejected
        // or mistimed code must not take down a hub that is already signed in.
        this._fallbackSession = session;
      }
    }
  }

  _persistSession() {
    if (!this.accessToken || !this._canPersist) return;
    try {
      saveSession({
        username: this.username || null,
        codeHash: this.authCode ? codeHash(this.authCode) : null,
        accessToken: this.accessToken,
        refreshToken: this.refreshToken || null,
        savedAt: new Date().toISOString(),
      });
    } catch (err) {
      this.log.warn?.("could not cache IOCare session: " + (err.message || err));
    }
  }

  async _exchangeAuthCode(authCode) {
    try {
      const response = await this.fetchImpl(
        "https://iocareapi.iot.coway.com/api/v1/com/token",
        {
          method: "POST",
          body: JSON.stringify({
            authCode,
            redirectUrl: "https://iocare-redirect.iot.coway.com/redirect_bridge.html",
          }),
          headers: { "content-type": "application/json" },
        },
      );
      if (!response.ok) {
        let reason = "";
        try {
          const body = await response.json();
          reason = body.message || body.error || "";
        } catch (_) {
          reason = await response.text().catch(() => "");
        }
        throw new Error(
          `IOCARE sign-in code rejected (${response.status}${reason ? ": " + reason : ""}) — sign in again.`,
        );
      }
      const tokenData = await response.json();
      this.accessToken = tokenData?.data?.accessToken || null;
      this.refreshToken = tokenData?.data?.refreshToken || null;
      if (!this.accessToken) throw new Error("IOCARE sign-in returned no access token — sign in again.");
      this._persistSession();
    } catch (err) {
      const cached = this._fallbackSession;
      if (!cached || !cached.accessToken) throw err;
      this.log.warn?.(
        "Coway sign-in code rejected; keeping the session already cached on this hub: " +
          (err.message || err),
      );
      this.accessToken = cached.accessToken;
      this.refreshToken = cached.refreshToken || null;
    }
  }

  async authorize() {
    if (this.accessToken) return;
    if (this.authCode) return this._exchangeAuthCode(this.authCode);
    // Lazy: node-html-parser is only needed for the login handshake, so it is
    // required on first use rather than at module load. This keeps it off the
    // plugin's require-only footprint (it is a large parser).
    const { parse: htmlParse } = require("node-html-parser");

    const openIDURL = new URL(
      "https://id.coway.com/auth/realms/cw-account/protocol/openid-connect/auth"
    );
    openIDURL.searchParams.append("auth_type", "0");
    openIDURL.searchParams.append("response_type", "code");
    openIDURL.searchParams.append("client_id", "cwid-prd-iocare-20240327");
    openIDURL.searchParams.append("ui_locales", "en-US");
    openIDURL.searchParams.append("dvc_cntry_id", "US");
    openIDURL.searchParams.append(
      "redirect_uri",
      "https://iocare-redirect.iot.coway.com/redirect_bridge.html"
    );

    const openIDInitResponse = await this.fetchImpl(openIDURL.toString(), {
      headers: DEFAULT_HEADERS,
    });

    const body = await openIDInitResponse.text();
    const htmlRoot = htmlParse(body);
    const loginForm = htmlRoot.querySelector("#kc-form-login");
    if (!loginForm) {
      throw new Error("missing login form");
    }

    const loginUrl = loginForm.getAttribute("action");
    if (!loginUrl) {
      throw new Error("missing login url");
    }

    const loginMethod = loginForm.getAttribute("method") || "POST";
    const openIDCookies = openIDInitResponse.headers
      .getSetCookie()
      .map((cookieStr) => cookieStr.split(";")[0])
      .join("; ");

    const loginRequestBody = new URLSearchParams();
    loginRequestBody.append("clientName", "IOCARE");
    loginRequestBody.append("termAgreementStatus", "");
    loginRequestBody.append("idp", "");
    loginRequestBody.append("username", this.username);
    loginRequestBody.append("password", this.password);
    loginRequestBody.append("rememberMe", "on");

    this.accessToken = "";
    let loginResponse = await this.fetchImpl(loginUrl, {
      method: loginMethod,
      body: loginRequestBody.toString(),
      redirect: "manual",
      headers: {
        ...DEFAULT_HEADERS,
        Cookie: openIDCookies || "",
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    if (loginResponse.status === 200) {
      const responseBody = await loginResponse.text();
      const responseRoot = htmlParse(responseBody);
      const passwordChangeForm = responseRoot.querySelector("#kc-password-change-form");
      if (passwordChangeForm) {
        this.log.info("password change form found, skipping it");
        const changePasswordURL = passwordChangeForm.getAttribute("action");
        if (!changePasswordURL) {
          throw new Error("missing change password url");
        }

        const changePasswordBody = new URLSearchParams();
        changePasswordBody.append("cmd", "change_after_30days");

        this.accessToken = "";
        loginResponse = await this.fetchImpl(changePasswordURL, {
          method: "POST",
          body: changePasswordBody.toString(),
          redirect: "manual",
          headers: {
            ...DEFAULT_HEADERS,
            Cookie: openIDCookies || "",
            "Content-Type": "application/x-www-form-urlencoded",
          },
        });
      }
    }

    if (loginResponse.status !== 302) {
      throw new Error(`authenticate didn't redirect, status: ${loginResponse.status}`);
    }

    const rawLocation = loginResponse.headers.get("location");
    if (!rawLocation) {
      throw new Error("missing location header after login");
    }

    const location = new URL(rawLocation);
    const authCode = location.searchParams.get("code");
    if (!authCode) {
      throw new Error("missing auth code in redirect");
    }

    const redirectUrl = location.href.split("?")[0];
    const tokenResponse = await this.rawFetch(
      "https://iocareapi.iot.coway.com/api/v1/com/token",
      {
        method: "POST",
        body: JSON.stringify({
          authCode,
          redirectUrl,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    const tokenData = await tokenResponse.json();
    this.accessToken = tokenData.data.accessToken;
    this.refreshToken = tokenData.data.refreshToken;
    this._persistSession();
  }

  async reauthorize() {
    const cannotReplay = () => {
      if (this.authCode && !this.password) {
        throw new Error("IOCARE session expired — sign in with Coway again.");
      }
      return this.authorize();
    };
    if (!this.refreshToken) {
      return cannotReplay();
    }

    try {
      const tokenResponse = await this.fetchImpl(
        "https://iocareapi.iot.coway.com/api/v1/com/refresh-token",
        {
          method: "POST",
          body: JSON.stringify({ refreshToken: this.refreshToken }),
          headers: {
            "content-type": "application/json",
          },
        }
      );

      if (tokenResponse.status !== 200) {
        this.log.debug("refresh token failed, re-authenticating");
        return cannotReplay();
      }

      const tokenData = await tokenResponse.json();
      this.accessToken = tokenData.data.accessToken;
      this.refreshToken = tokenData.data.refreshToken;
      this._persistSession();
    } catch {
      return cannotReplay();
    }
  }

  async rawFetch(input, init) {
    const response = await this.fetchImpl(input, {
      ...init,
      headers: {
        ...init?.headers,
        ...(this.accessToken ? { Authorization: "Bearer " + this.accessToken } : {}),
      },
    });
    return response;
  }

  async authenticatedFetch(input, init) {
    let response = await this.rawFetch(input, init);

    if (response.status === 401) {
      this.accessToken = "";
      this.log.info("auth token expired, re-authenticating");
      await this.reauthorize();
      response = await this.rawFetch(input, init);
    }

    if (response.status === 400) {
      const body = await response.json().catch(() => ({}));
      if (body.message && body.message.startsWith("Unauthenticated")) {
        this.log.info("unauthenticated, re-authenticating");
        await this.reauthorize();
        response = await this.rawFetch(input, init);
      }
    }

    if (!response.ok) {
      throw new Error(`API error: ${response.status} ${await response.text()}`);
    }

    return response;
  }

  async discoverDevices() {
    const response = await this.authenticatedFetch(
      "https://iocareapi.iot.coway.com/api/v1/com/user-devices?pageIndex=0&pageSize=100"
    );
    const { data } = await response.json();
    return data.deviceInfos;
  }

  async getDeviceStatus(deviceInfo) {
    const url = new URL(
      `https://iocareapi.iot.coway.com/api/v1/air/devices/${deviceInfo.barcode}/home`
    );
    url.searchParams.append("barcode", deviceInfo.barcode);
    url.searchParams.append("dvcBrandCd", deviceInfo.dvcBrandCd);
    url.searchParams.append("mqttDevice", "true");
    url.searchParams.append("orderNo", "undefined");
    url.searchParams.append("membershipYn", "N");

    const response = await this.authenticatedFetch(url);
    return response.json();
  }

  async comDevice(deviceInfo) {
    const url = new URL(
      `https://iocareapi.iot.coway.com/api/v1/com/devices/${deviceInfo.barcode}/control`
    );
    url.searchParams.append("devId", deviceInfo.barcode);
    url.searchParams.append("mqttDevice", "true");
    url.searchParams.append("dvcBrandCd", deviceInfo.dvcBrandCd);
    url.searchParams.append("dvcTypeCd", deviceInfo.dvcTypeCd);
    url.searchParams.append("prodName", deviceInfo.prodName);

    const response = await this.authenticatedFetch(url);
    return response.json();
  }

  async controlDevice(body) {
    const response = await this.authenticatedFetch(
      "https://iocareapi.iot.coway.com/api/v1/com/control-device",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body,
      }
    );
    return response.json();
  }
}

module.exports = { IOCareClient };