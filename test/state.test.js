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

test("fan state comes from the vendor's power, mode and air-volume registers", () => {
  assert.deepStrictEqual(
    plugin.__buildFanState({ power: "1", mode: "2", airVolume: "3" }),
    { on: true, active: true, mode: "2", rotation_speed: 75 },
  );
  assert.deepStrictEqual(
    plugin.__buildFanState({ power: "0", mode: "0", airVolume: "0" }),
    { on: false, active: false, mode: "0", rotation_speed: 0 },
  );
});

test("filter life is read from the live vendor filter list", () => {
  assert.deepStrictEqual(
    plugin.__buildFilterState([
      { sort: 1, filterPer: 9, filterName: "pre" },
      { sort: 2, filterPer: 5, filterName: "max2" },
    ]),
    { pre_filter_life: 9, max2_filter_life: 5 },
  );
  assert.deepStrictEqual(plugin.__buildFilterState(undefined), {});
});

test("AQI uses the vendor grade, with a PM fallback and no invented values", () => {
  assert.deepStrictEqual(
    plugin.__buildAqiState({ inairquality: "2", dustpm25: "31", dustpm10: "12" }),
    { aqi_present: true, pm25: 31, pm10: 12 },
  );
  assert.deepStrictEqual(
    plugin.__buildAqiState({ inairquality: "", dustpm25: "12", dustpm10: "8" }),
    { aqi_present: true, pm25: 12, pm10: 8 },
  );
  assert.deepStrictEqual(plugin.__buildAqiState({}), {
    aqi_present: false,
    pm25: null,
    pm10: null,
  });
  assert.deepStrictEqual(plugin.__buildAqiState(undefined), {
    aqi_present: false,
    pm25: null,
    pm10: null,
  });
});
