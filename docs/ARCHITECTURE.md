# Architecture and research notes

## 1. Feasibility research (December 2026)

| Option | Finding | Verdict |
|---|---|---|
| Official Ring developer API | Ring doesn't offer a public API for cameras, events or media. The official integrations (Alexa skills, IFTTT, the Works with Ring partner programme) can't fetch snapshots, history or recordings for a personal assistant. | Not usable |
| **`ring-client-api` (dgreif/ring)** | TypeScript, MIT licence, actively maintained: **v15.0.1, published 17 Dec 2026**. It's the basis of `homebridge-ring`, which has a large user base. It implements Ring's OAuth with 2FA, refresh-token rotation events, locations, cameras, health, snapshots, event history with pagination, recording URLs, and WebRTC live streaming through ffmpeg. Requires Node `^22.19 \|\| ^24 \|\| ^26`. | **Selected** |
| `python-ring-doorbell` (Home Assistant) | Mature, but Python. The brief requires TypeScript and the official MCP TypeScript SDK. | Rejected |
| Home Assistant as a proxy | Adds a big dependency, and its Ring integration exposes fewer history and recording features. | Rejected |
| Scraping ring.com | Fragile and unnecessary. | Rejected |

Every gateway method was mapped to a function signature checked in the installed `ring-client-api@15.0.1` type definitions (`lib/*.d.ts`). No endpoints were hand-written. The single direct HTTP request is the download of the signed recording URL that the library returns.

## 2. Component layout

```
src/
  index.ts              entry: console hijack → config → gateway → STDIO or HTTP
  config.ts             zod-validated env config (secure defaults)
  logger.ts             stderr-only, redacting logger
  server.ts             McpServer factory and safety instructions
  auth/
    auth-cli.ts         interactive sign-in / status / logout / http-token (TTY only)
    token-store.ts      Keychain (security -i via stdin) and 0600 file stores, bootstrap import
  ring/
    gateway.ts          READ-ONLY RingGateway interface and sanitised domain types
    real-gateway.ts     ring-client-api implementation (timeouts, auth-error mapping, rotation persistence)
    mock-gateway.ts     fixtures for tests and demo mode
    health.ts           derived health rules
  tools/
    context.ts          resolution (camera/location), event collection and pagination, formatting, provenance
    register.ts         the 12 MCP tools: zod input schemas, annotations, rate-limit guard
  security/policy.ts    forbidden / approval-gated control operations (elicitation)
  transports/http.ts    hardened Streamable HTTP (stateless)
  util/                 time (luxon, Europe/London), rate-limit, async, sanitize, media (ffmpeg)
scripts/smoke.ts        read-only validation against a real account through a real MCP client
test/                   unit and integration tests (mock gateway, in-memory MCP, real STDIO process, HTTP)
```

### Background agent (`src/agent`)

A separate process run by launchd. It reuses the Ring gateway, token store, media and redaction code.

`collector` (events, health) → `db` (SQLite) → `classify` → `incidents` (duplicates, grouping) → `baseline` + `score` → `patterns` → `notify` / `reports` / `dashboard`. `agent.ts` runs these as tasks, one at a time, each with its own back-off. `ai/` is reached only for high-scoring events with consent. The collector and the analysis tasks hand over through the database, so `run collector` and `run analytics` can be separate processes. `coverage` works out when each camera was working; `analytics` + `stats` build every comparison on it. `validation` measures the scoring without touching it. `vision/` is a separate on-demand process: ffmpeg → `native/detector.swift` → `track` (one recording only) → `observations`, and `bench` compares methods. `tools/intelligence.ts` reads the same database read-only for Claude.

### Request flow

1. The MCP client calls a tool, and the SDK validates the arguments against its zod schema.
2. `guarded()` takes tokens from the general and media rate-limit buckets.
3. Camera and location names are resolved against `listCameras()` / `listLocations()`.
4. Gateway calls run with timeouts. Auth failures become a `RingAuthError`, and further calls short-circuit.
5. Responses are JSON text with a `provenance` block. Images are MCP `image` content, always preceded by `IMAGE_NOTICE`.
6. Errors become `isError: true` with a safe, actionable message.

### Token lifecycle

1. `npm run auth` (human, TTY): `RingRestClient` performs password grant, then 2FA. The library's encoded refresh-token bundle (token plus hardware id) is stored in the Keychain.
2. Server start: token loaded from the Keychain, `RingApi({ refreshToken, controlCenterDisplayName: 'ring-mcp' })`.
3. Ring rotates tokens. `onRefreshTokenUpdated` fires and the new token is persisted to the Keychain immediately, in order, and registered with the log redactor.
4. Revocation or expiry: auth errors are translated into a "run `npm run auth`" message.

## 3. Significant limitations

1. **Unofficial API.** Ring can change or block it at any time, and it may not be permitted by Ring's terms.
2. **Recordings need a paid Ring plan.** Without one, events exist but have no video.
3. **Live view is a short recorded clip plus frames,** not a continuous stream, because MCP has no video content type. It needs ffmpeg.
4. **Snapshots on battery cameras can be up to 10 minutes old,** and aren't available when motion detection is off.
5. **Ring's person and vehicle tags** depend on the plan and device, and their values aren't documented.
6. **The HTTP transport uses a single bearer token,** not OAuth 2.1 with per-user scopes.
7. **No push or real-time alerts:** everything is pull-based.
