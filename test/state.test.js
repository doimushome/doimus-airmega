"use strict";

const test = require("node:test");
const assert = require("node:assert");
const plugin = require("../index");

test("fan speed maps to the vendor's five air-volume steps", () => {
  assert.strictEqual(plugin.__rotationSpeedToVolume(0), "0");
  assert.strictEqual(plugin.__rotationSpeedToVolume(25), "1");
  assert.strictEqual(plugin.__rotationSpeedToVolume(26), "2");
  assert.strictEqual(plugin.__rotationSpeedToVolume(75), "3");
  assert.strictEqual(plugin.__rotationSpeedToVolume(100), "5");
  assert.strictEqual(plugin.__volumeToRotationSpeed("3"), 75);
  assert.strictEqual(plugin.__volumeToRotationSpeed("0"), 0);
});

test("fan state comes from the IoCare+ status attribute registers", () => {
  assert.deepStrictEqual(
    plugin.__buildFanState({ "0001": 1, "0002": 2, "0003": 0 }),
    { on: true, active: true, mode: "2", rotation_speed: 0 },
  );
  assert.deepStrictEqual(
    plugin.__buildFanState({ "0001": 0, "0002": 0, "0003": 2 }),
    { on: false, active: false, mode: "0", rotation_speed: 50 },
  );
  assert.deepStrictEqual(plugin.__buildFanState({}), {
    on: false,
    active: false,
    mode: "0",
    rotation_speed: 0,
  });
});

test("filter life is read from IoCare+ supplies with a sensor-derived fallback", () => {
  // The 250S Pre-Filter is INITIAL: the IoCare+ app says "Use Start Date
  // Registration Required", so we must not show its 0% as "replace now".
  assert.deepStrictEqual(
    plugin.__buildFilterState(
      [
        { supplyNm: "Pre-Filter", preFilterYn: "Y", filterRemainStatus: "INITIAL", filterRemain: 0 },
        { supplyNm: "Max2 Filter", filterRemainStatus: "REPLACE_IMMEDIATELY", filterRemain: 0 },
      ],
      { "0011": 34, "0012": 100 },
    ),
    { pre_filter_life: null, max2_filter_life: 0 },
  );
  assert.deepStrictEqual(
    plugin.__buildFilterState(
      [
        { supplyNm: "Pre-Filter", preFilterYn: "Y", filterRemainStatus: "NORMAL", filterRemain: 42 },
        { supplyNm: "Max2 Filter", filterRemainStatus: "NORMAL", filterRemain: "57" },
      ],
      {},
    ),
    { pre_filter_life: 42, max2_filter_life: 57 },
  );
  assert.deepStrictEqual(
    plugin.__buildFilterState(undefined, { "0011": 34, "0012": 100 }),
    { pre_filter_life: 66, max2_filter_life: 0 },
  );
  assert.deepStrictEqual(plugin.__buildFilterState(undefined), {
    pre_filter_life: null,
    max2_filter_life: null,
  });
});

test("AQI maps model-capable PM readings and the vendor grade without inventing values", () => {
  assert.deepStrictEqual(
    plugin.__buildAqiState({ "000E": 1, "002F": 1 }, { "0001": 1, "0002": 3 }, "AP-1720G"),
    { aqi_present: true, pm25: 1, pm10: 3 },
  );
  // Relative-reading models expose no PM rows; the grade still counts.
  assert.deepStrictEqual(
    plugin.__buildAqiState({ "000E": 2 }, { "0001": 31, "0002": 12 }, "AP-2015E"),
    { aqi_present: true, pm25: null, pm10: null },
  );
  // Unknown model: no PM rows and no grade → nothing claims air quality.
  assert.deepStrictEqual(
    plugin.__buildAqiState({}, { "0001": 31, "0002": 12 }, "AP-9999"),
    { aqi_present: false, pm25: null, pm10: null },
  );
  // 250S with PM ≥ 12 but no grade still reports air quality present.
  assert.deepStrictEqual(
    plugin.__buildAqiState({}, { "0001": 31 }, "AP-1719A"),
    { aqi_present: true, pm25: 31, pm10: null },
  );
  assert.deepStrictEqual(plugin.__buildAqiState(undefined, undefined, "AP-1720G"), {
    aqi_present: false,
    pm25: null,
    pm10: null,
  });
});
