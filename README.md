# doimus-airmega

Coway Airmega air purifiers via the Coway IoCare+ cloud API.

## Requirements

- The purifier must be registered in the Coway **IoCare+** app (the newer app).
  Coway does not carry a purifier over from the legacy IoCare app automatically;
  add it to IoCare+ under the same Coway account.
- The hub needs internet access: the purifiers expose no local API.
- A Coway-issued public client ID for this integration is required. Set it in
  the plugin's advanced **Coway ID client ID** setting (or the
  `DOIMUS_AIRMEGA_CLIENT_ID` environment variable); it is not stored in this
  repository.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-airmega", "source": "github", "native": true`
2. Open the plugin config and tap **Sign in with Coway**.
3. The hub shows an address (for example `https://id.coway.com/r2/authorization/activate?user_code=...`). Open it on a phone or computer, sign in with your Coway account and approve **"Doimus Airmega"**.
4. The sign-in sheet finishes on its own once Coway confirms: the hub keeps the session and discovers the purifiers in your account.
5. Save the plugin settings — the app runs the connection test and reports how many purifiers it found.

The optional **Coway account e-mail** checks that the Coway account you approved is that one (Coway's page confirms whichever account is already signed in to coway.com).

The session lives in `doimus-airmega-session.json` under the hub data directory (`DOIMUS_DATA`, default `~/.doimus`), mode `0600`, and is renewed automatically. Coway's production token lifetimes are 1 hour for the access token and a year for the refresh token (it expires after 30 days unused and rotates roughly every 14 days, so the hub always stores the latest one).

## Config

| Field | Description |
|---|---|
| Sign in with Coway | Device-authorization sign-in: approve the code on Coway's page; no password is stored. |
| Coway account e-mail | Optional. When filled, the account that approved must match it. |
| Poll interval | Seconds between status refreshes (default 60; values below 60 are raised to 60). |
| Coway ID client ID | Advanced. Public client ID issued by Coway for this integration; set only when testing with a development client ID (`DOIMUS_AIRMEGA_CLIENT_ID` also works). |

## Devices

| Device | Capabilities |
|---|---|
| Air Purifier | `on`, `active`, `mode`, `rotation_speed` |
| AQI Sensor | `aqi_present`, `pm25`, `pm10`, `pre_filter_life`, `max2_filter_life` |

Mapping notes:

- `on` comes from power register `0001`; `mode` from `0002` (`0` Manual, `1` Smart, `2` Sleep, `5` Rapid, `6` Smart Eco); `rotation_speed` from the air-volume register `0003` steps.
- `aqi_present` comes from the purifier's air-quality grade (`000E` / `002F`, 1–4) or a PM reading at or above 12 µg/m³.
- `pm25` / `pm10` come from `/sensor` (`0001` / `0002`) only on models that report real concentrations (Airmega 250S and IconS); relative-reading models expose the grade only.
- Filter life comes from `/supplies`; a Pre-Filter in `INITIAL` state (IoCare+ shows "Use Start Date Registration Required") is left blank rather than shown as 0%, and sensor-derived remaining percentages are used only when no supplies row exists.

## Notes on the protocol

- **Sign-in:** Coway ID OAuth 2.0 Device Authorization Grant (RFC 8628). Endpoint URLs come from `https://id.coway.com/r2/authorization/.well-known/openid-configuration`: `device_authorization` → the user approves the code → `token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`; refresh with `grant_type=refresh_token` (the returned refresh token is always stored). An unapproved code expires after 10 minutes; polling follows Coway's `interval` and `slow_down` responses.
- **API:** `https://iocare.iotsvc.coway.com/api/v1` — `/com/my-info`, `/com/places`, `/com/places/{placeId}/devices`, `/com/devices/{serial}/connection`, `…/status`, `…/sensor`, `/com/places/{placeId}/devices/{serial}/supplies`, and `…/control-status` for writes. Requests send `region: NUS` and `User-Agent: doimus-airmega/<version>`.
- **Rate limits:** Coway allows at most one read per purifier per minute; the poll default is 60 seconds and a `429` pauses updates for an hour. Filter supplies are cached for 30 minutes.
- **Commands:** power, mode and fan speed are written as Coway control attributes (`0001`, `0002`, `0003`).
- **Sign-in expiry:** if the refresh token is rejected, the session is cleared and the plugin asks you to sign in again.

## License

Released under the [Apache License 2.0](LICENSE.md).
Based on [homebridge-airmega](https://github.com/apexskier/homebridge-airmega) by Cameron Little (Apache-2.0).
The Doimus name and logo are trademarks and are not licensed under this license.
