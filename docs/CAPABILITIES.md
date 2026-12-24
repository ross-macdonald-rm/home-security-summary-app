# Capability matrix

**Important context:** Ring (Amazon) publishes **no official public API** for cameras and doorbells. Its official integrations (Alexa, IFTTT and partner programmes) don't expose snapshots, events or recordings to third-party code. Every capability below relies on **`ring-client-api` v15.0.1**, an unofficial, community-maintained TypeScript library (github.com/dgreif/ring). It uses the same private endpoints as the Ring mobile app, and Ring can change those without notice.

Legend: ✅ Supported · 🟡 Partially supported or conditional · ❌ Not supported or deliberately not implemented

## Required tools

| Tool | Status | Backed by (ring-client-api) | Conditions and limitations |
|---|---|---|---|
| `list_locations` | ✅ | `RingApi.getLocations()` | Addresses are hidden unless `RING_MCP_EXPOSE_LOCATION_ADDRESS=true`. |
| `list_cameras` | ✅ | `Location.cameras` | Covers doorbells, Stick Up, Floodlight, Spotlight, Indoor and Pan-Tilt cameras. Chimes, intercoms and alarm sensors aren't listed. |
| `get_camera_status` | ✅ | `RingCamera` getters, `camera.data.health`, `camera.getHealth()` | Fields vary by model. Overall health is *derived by this server*: low battery is ≤20%, plus poor or very poor signal or packet loss. |
| `get_camera_snapshot` | 🟡 | `camera.getSnapshot()` | Battery cameras may serve an image up to ~10 min old (`avoidSnapshotBatteryDrain`). Unavailable when the camera is offline or **motion detection is off**. Ring doesn't report the exact capture time. |
| `get_all_camera_snapshots` | 🟡 | `getSnapshot()` in parallel (concurrency 3) | Same conditions as above, per camera. Failures are reported per camera. |
| `get_live_view` | 🟡 | `camera.streamVideo()` (WebRTC) with **ffmpeg** | MCP can't carry a video stream, so the server records a short clip (≤30 s, default cap 10 s) to a private local file and returns frames. Needs ffmpeg. Wakes battery cameras, appears in Ring history as a live view, and can turn on the speaker on Ring Edge cameras. |
| `get_recent_events` | ✅ | `camera.getEvents()` / `location.getCameraEvents()` | Event metadata is available without a subscription. Event-history retention depends on your Ring plan. |
| `get_event_history` | ✅ | As above, with cursor pagination | Ring has no server-side date filter, so the server pages backwards, at most 10 pages × 50 events per camera or location. Results are flagged `truncated` if more exist. The maximum range is 90 days. |
| `get_event_recording` | 🟡 | `camera.getRecordingUrl()` and an HTTPS download | **Requires a Ring Protect / Ring Home subscription.** Recordings may still be processing for a minute or two after the event. They disappear after your plan's retention period. Frame extraction needs ffmpeg. The signed URL is never returned or logged. |
| `get_motion_events` | ✅ | Events with `kind=motion` | — |
| `get_security_summary` | ✅ | Combination of the above | Contains metadata and counts only, with no AI interpretation. |
| `get_camera_settings` | ✅ | `camera.data.settings`, `camera.getDeviceSettings()` | **Read-only.** Owner details, network names, identifiers and URLs are stripped. |

## Background agent tools

Read-only, and registered only once the [agent](AGENT.md) has data: `get_intelligence_report`, `get_unusual_events`, `get_activity_patterns`.

## Filters

| Filter | Status | Notes |
|---|---|---|
| Camera name or id | ✅ | Case-insensitive. A partial name works if it's unique; ambiguous names return the matching options. |
| Location | ✅ | Name or id. |
| Event type | ✅ | `motion`, `doorbell`/`ding`, `live_view`/`on_demand`, `alarm`, … |
| Date/time range | ✅ | Defaults to Europe/London with DST. Accepts ISO-8601, `HH:mm`, relative (`2h`) and keywords. |
| Person / vehicle / package / animal | 🟡 | Uses **Ring's own** computer-vision tags (`cv_properties`). These need a plan with Smart Alerts, aren't present on every event or device, and the string values aren't documented by Ring. Events without a tag never match. |

## AI analysis

| Capability | Status | Notes |
|---|---|---|
| Multimodal analysis of snapshots and frames | ✅ | Images are returned as MCP `image` content. Every image carries an untrusted-content notice. |
| "Were there people or vehicles?" | 🟡 | Answered from (1) Ring tags, which are confirmed metadata but are Ring's automated guess, and (2) the AI's look at frames, which is interpretation and uncertain. The server instructions require the two to be labelled separately. |
| Facial recognition or biometric identification | ❌ | Deliberately not implemented, and the server instructions forbid it. |
| Continuous monitoring and push alerts | ❌ | The server only talks to Ring when a tool is called. MCP tools are request/response. |

## Control functions (deliberately not implemented)

| Function | Status | Policy |
|---|---|---|
| Lights, siren, chime volume, settings changes, two-way audio | ❌ | The library supports these, but they aren't exposed. A future version could only add them through `authorizeControlAction()`: operator opt-in (`RING_MCP_ALLOW_CONTROL=true`) **and** a per-action human confirmation through MCP elicitation. |
| Disable cameras, motion detection, recording or live view; snooze motion; edit motion zones | ❌ | **Permanently forbidden** (`FORBIDDEN_OPERATIONS`), whatever the configuration. |
| Arm or disarm Ring Alarm, change location modes | ❌ | Permanently forbidden. |
| Delete recordings or events | ❌ | Permanently forbidden. |

## Transports and platforms

| Item | Status | Notes |
|---|---|---|
| STDIO (Claude Desktop, Claude Code, other MCP clients) | ✅ | Default. |
| Streamable HTTP | 🟡 | Off by default. Stateless JSON responses. Requires a bearer token, TLS (or a loopback TLS proxy), and IP, Host and Origin allow-lists. No OAuth 2.1 authorisation server. Clients that support only OAuth for remote servers will need a proxy that adds the bearer header. |
| macOS Keychain token storage | ✅ | Default on macOS. |
| Real-account validation (Dec 2026) | ✅ | All 12 tools ran against a real account with battery and plugged-in cameras, including a live view and a recording download. |
| Linux / Docker | 🟡 | 0600 secret file storage. Not build-tested in the development environment (Docker wasn't available there). |
| Node.js | ✅ | `^22.19 \|\| ^24 \|\| ^26`, which ring-client-api v15 requires. Node 23 is **not** supported. |
