// SPDX-License-Identifier: Apache-2.0
//
// Ported from homebridge-airmega (Apache-2.0) — https://github.com/apexskier/homebridge-airmega
// Copyright Cameron Little (apexskier)
// Modified for Doimus: the HomeKit accessory layer was replaced by the native plugin API;
// the IOCare client and the function-id, mode and air-volume mappings live in iocare.js.
//
// Full attribution and the upstream licence text: see NOTICE.

const { IOCareClient } = require("./iocare");

const FunctionId = {
  Power: "0001",
  Mode: "0002",
  AirVolume: "0003",
  Light: "0007",
};

const Power = { On: "1", Off: "0" };
const Mode = {
  Manual: "0",
  Smart: "1",
  Sleep: "2",
  Rapid: "5",
  SmartEco: "6",
};
const AirVolume = {
  Off: "0",
  One: "1",
  Two: "2",
  Three: "3",
  Rapid: "5",
};

const SPEED_MAP = [
  { max: 25, volume: AirVolume.One },
  { max: 50, volume: AirVolume.Two },
  { max: 75, volume: AirVolume.Three },
  { max: 100, volume: AirVolume.Rapid },
];

function makeClient(cfg, log) {
  return new IOCareClient({
    username: cfg.username,
    password: cfg.password,
    authCode: cfg.authCode,
    log: {
      info: (m) => log("info", m),
      warn: (m) => log("warn", m),
      error: (m) => log("error", m),
      debug: (m) => log("debug", m),
    },
  });
}

function hasCredentials(cfg) {
  return Boolean(cfg.authCode || (cfg.username && cfg.password));
}

function rotationSpeedToVolume(speed) {
  if (speed <= 0) return AirVolume.Off;
  for (const step of SPEED_MAP) {
    if (speed <= step.max) return step.volume;
  }
  return AirVolume.Rapid;
}

function volumeToRotationSpeed(volume) {
  const step = SPEED_MAP.find((s) => s.volume === volume);
  return step ? step.max : 0;
}

function readNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

function buildFanState(prodStatus) {
  return {
    on: prodStatus.power === Power.On,
    active: prodStatus.power === Power.On,
    mode: prodStatus.mode || Mode.Manual,
    rotation_speed: volumeToRotationSpeed(prodStatus.airVolume),
  };
}

function buildAqiState(iaq) {
  const status = iaq || {};
  const pm25 = readNumber(status.dustpm25);
  const pm10 = readNumber(status.dustpm10);
  const vendorAqi = readNumber(status.inairquality);
  const vendorGradeValid = vendorAqi !== null && vendorAqi >= 1 && vendorAqi <= 4;
  const pm = pm25 ?? pm10;
  return {
    aqi_present: vendorGradeValid || (pm !== null && pm >= 12),
    pm25,
    pm10,
  };
}

function buildFilterState(filterList) {
  if (!Array.isArray(filterList)) return {};
  const pre = filterList.find((f) => f.sort === 1 || /pre/i.test(f.filterName || ""));
  const max2 = filterList.find((f) => f.sort === 2 || /max2/i.test(f.filterName || ""));
  return {
    pre_filter_life: readNumber(pre?.filterPer),
    max2_filter_life: readNumber(max2?.filterPer),
  };
}

class DeviceController {
  constructor(api, client, deviceInfo, log) {
    this.api = api;
    this.client = client;
    this.deviceInfo = deviceInfo;
    this.log = log;
    this.data = null;
    this.pollTimer = null;
    this.deviceId = deviceInfo.barcode;
    this.aqiDeviceId = `${deviceInfo.barcode}_aqi`;
  }

  async start(pollInterval) {
    await this.updateStatus();
    this.pollTimer = setInterval(
      () => this.updateStatus().catch(err => this.log("error", "Polling failed: " + err.message)),
      pollInterval * 1000,
    );
    // Don't let the poll keep the event loop alive; stop() clears it.
    this.pollTimer.unref();
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  async handleCommand(key, value) {
    if (key === "on" || key === "active") {
      await this.sendCommands([
        { funcId: FunctionId.Power, cmdVal: value ? Power.On : Power.Off },
      ]);
    } else if (key === "mode") {
      await this.sendCommands([
        { funcId: FunctionId.Mode, cmdVal: String(value) },
      ]);
    } else if (key === "rotation_speed") {
      const volume = rotationSpeedToVolume(value);
      await this.sendCommands([
        { funcId: FunctionId.AirVolume, cmdVal: volume },
        { funcId: FunctionId.Mode, cmdVal: Mode.Manual },
      ]);
    }
  }

  async sendCommands(commands) {
    try {
    if (!commands.find((c) => c.funcId === FunctionId.Light)) {
      const comDV = await this.client.comDevice(this.deviceInfo);
      commands.push({
        funcId: FunctionId.Light,
        cmdVal: comDV.data.controlStatus[FunctionId.Light],
      });
    }
    const body = JSON.stringify({
      devId: this.deviceInfo.barcode,
      funcList: commands,
      dvcTypeCd: this.deviceInfo.dvcTypeCd,
      isMultiControl: false,
    });
    this.log("debug", "controlling device: " + body);
    await this.client.controlDevice(body);
    await this.updateStatus();
    } catch (err) {
      this.log("error", "control device error: " + (err.message || err));
      throw err;
    }
  }

  async updateStatus() {
    const { data } = await this.client.getDeviceStatus(this.deviceInfo);
    this.data = data;
    this.pushState();
  }

  pushState() {
    if (!this.data) return;
    const { prodStatus, IAQ } = this.data;

    this._pushIfChanged("fan", this.deviceId, buildFanState(prodStatus), "_lastFanState");
    this._pushIfChanged("aqi", this.aqiDeviceId, buildAqiState(IAQ), "_lastAqiState");
    this._pushIfChanged("filter", this.aqiDeviceId, buildFilterState(this.data.filterList), "_lastFilterState");
  }

  _pushIfChanged(key, deviceId, state, lastKey) {
    if (!this[lastKey] || Object.keys(state).some(k => state[k] !== this[lastKey][k])) {
      this.api.updateDeviceState(deviceId, state);
      this[lastKey] = { ...state };
    }
  }
}

module.exports = {
  async start(config, api) {
    this.api = api;
    this.log = (level, msg) => api.log(level, `[Airmega] ${msg}`);
    this.controllers = new Map();
    this.pollInterval = config.pollInterval || 30;

    // Setup-time connection test: signs in with the config the plugin holds and
    // counts the account's purifiers. A wrong password is reported here with the
    // vendor's own words instead of surfacing later as "no devices".
    api.onAction(async (action) => {
      if (action !== "testConfig") return undefined;
      const cfg = api.getConfig();
      if (!hasCredentials(cfg)) {
        return { ok: false, message: "Sign in with Coway above, or enter your IOCare email and password first." };
      }
      try {
        const client = makeClient(cfg, this.log);
        await client.authorize();
        const devices = await client.discoverDevices();
        const count = Array.isArray(devices) ? devices.length : 0;
        return {
          ok: true,
          message: `Signed in — ${count} device${count === 1 ? "" : "s"}`,
        };
      } catch (err) {
        return { ok: false, message: err.message || String(err) };
      }
    });

    if (!hasCredentials(config)) {
      this.log("error", "Missing Coway sign-in: use the browser sign-in or enter email and password");
      return;
    }

    this.client = makeClient(config, this.log);

    await this.init();
  },

  async init() {
    try {
      await this.client.authorize();
      const devices = await this.client.discoverDevices();

      for (const device of devices) {
        const deviceId = device.barcode;
        const aqiDeviceId = `${device.barcode}_aqi`;

        this.api.registerDevice({
          id: deviceId,
          name: device.dvcNick || `Airmega ${device.barcode}`,
          type: "air_purifier",
          capabilities: ["on", "active", "mode", "rotation_speed"],
          state: {
            on: false,
            active: false,
            mode: Mode.Manual,
            rotation_speed: 0,
          },
          metadata: {
            ui: {
              sections: [
                {
                  title: "Air purifier",
                  rows: [
                    { type: "toggle", key: "on", label: "On/Off" },
                    {
                      type: "segment",
                      key: "mode",
                      label: "Mode",
                      options: [
                        { value: Mode.Manual, label: "Manual" },
                        { value: Mode.Smart, label: "Smart" },
                        { value: Mode.Sleep, label: "Sleep" },
                        { value: Mode.Rapid, label: "Rapid" },
                        { value: Mode.SmartEco, label: "Smart Eco" },
                      ],
                    },
                    {
                      type: "slider",
                      key: "rotation_speed",
                      label: "Fan speed",
                      min: 0,
                      max: 100,
                      step: 25,
                      unit: "%",
                    },
                  ],
                },
              ],
            },
          },
        });

        this.api.registerDevice({
          id: aqiDeviceId,
          name: `${device.dvcNick || "Airmega"} AQI`,
          type: "air_quality",
          capabilities: ["aqi_present", "pm25", "pm10", "pre_filter_life", "max2_filter_life"],
          state: {
            aqi_present: false,
            pm25: null,
            pm10: null,
            pre_filter_life: null,
            max2_filter_life: null,
          },
          metadata: {
            activity: {
              pm25: { label: "PM2.5", threshold: 5 },
              pm10: { label: "PM10", threshold: 5 },
              pre_filter_life: { label: "Pre-filter life", threshold: 1 },
              max2_filter_life: { label: "Max2 filter life", threshold: 1 },
            },
            ui: {
              sections: [
                {
                  title: "Air quality",
                  rows: [
                    { type: "value", key: "pm25", label: "PM2.5", unit: "µg/m³" },
                    { type: "value", key: "pm10", label: "PM10", unit: "µg/m³" },
                  ],
                },
                {
                  title: "Filters",
                  rows: [
                    { type: "value", key: "pre_filter_life", label: "Pre-filter", format: "percent" },
                    { type: "value", key: "max2_filter_life", label: "Max2 filter", format: "percent" },
                  ],
                },
              ],
            },
          },
        });

        const controller = new DeviceController(
          this.api,
          this.client,
          device,
          this.log,
        );
        this.controllers.set(deviceId, controller);
        await controller.start(this.pollInterval);
      }

      this.api.onCommand((deviceId, key, value) => {
        const controller = this.controllers.get(deviceId);
        if (controller) {
          controller.handleCommand(key, value).catch((err) => {
            this.log("error", `command error for ${deviceId}: ` + (err.message || err));
          });
        }
      });
    } catch (err) {
      this.log("error", "init error: " + (err.message || err));
    }
  },

  async setConfig(cfg) {
    this.stop();
    await this.start(cfg, this.api);
  },

  stop() {
    for (const controller of this.controllers.values()) {
      controller.stop();
    }
    this.controllers.clear();
    this.client = null;
  },

  __buildFanState: buildFanState,
  __buildAqiState: buildAqiState,
  __buildFilterState: buildFilterState,
  __rotationSpeedToVolume: rotationSpeedToVolume,
  __volumeToRotationSpeed: volumeToRotationSpeed,
};
