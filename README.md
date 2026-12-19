# doimus-airmega

Coway Airmega air purifiers via the IOCare cloud API.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-airmega", "source": "github", "native": true`
2. Open the plugin config and tap **Sign in with Coway**. Sign in in the browser — including any two-step check or forced password change — then **save immediately**: the sign-in code is single-use. Doimus captures the code and exchanges it for tokens; your password is never stored.
3. Alternatively, enter your IOCare email and password in the config fields. This remains the fallback if the browser sign-in cannot be used.

The resulting session is cached in the hub data directory (`doimus-airmega-session.json`, mode `0600`), so restarting the hub does not consume another sign-in code. If the session expires after a code-only sign-in, sign in again.

## Config

| Field | Type | Description |
|---|---|---|
| `signIn` | UI action | Browser sign-in button; fills `authCode` |
| `authCode` | string | One-time code from browser sign-in (hidden; filled automatically) |
| `username` | string | IOCare account email — only for manual sign-in |
| `password` | string | IOCare account password — only for manual sign-in |
| `pollInterval` | int | Poll interval in seconds (default: 30) |

## Devices

| Device | Capabilities |
|---|---|
| Air Purifier | `on`, `active`, `mode`, `rotation_speed` |
| AQI Sensor | `aqi_present`, `pm25`, `pm10` |

The plugin talks to the legacy Coway IOCare cloud. Purifiers registered **only** in the newer **IoCare+** app are not visible to this API; register them in IOCare too or they will not be discovered. The units expose no local API, so the hub needs internet access for this plugin.

## License

Released under the [Apache License 2.0](LICENSE.md).
Based on [homebridge-airmega](https://github.com/apexskier/homebridge-airmega) by Cameron Little (Apache-2.0).
The Doimus name and logo are trademarks and are not licensed under this license.