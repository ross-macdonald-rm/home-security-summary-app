# Troubleshooting

Logs go to **stderr** and are redacted. Where to find them:
- **Claude Desktop:** `~/Library/Logs/Claude/mcp-server-ring.log`
- **Claude Code:** run `claude --debug`, or `/mcp` to see the server's status
- **Manually:** `RING_MCP_LOG_LEVEL=debug node dist/src/index.js` (press Ctrl-C to exit)

## Install and start-up

| Symptom | Cause | Fix |
|---|---|---|
| `brew install` takes hours, compiling OpenSSL, Node or ffmpeg | Homebrew 7 has no prebuilt packages for macOS 14. | Let it finish, or use the nodejs.org installer and the prebuilt ffmpeg in the SETUP.md. |
| `npm install` resolves `ring-client-api@9.x` or similar | Your Node version is outside `^22.19 \|\| ^24 \|\| ^26` (e.g. Node 23), so npm picks an old release. | Install Node 24 (SETUP.md → Installing Node 24) and use `~/.local/opt/node24/bin/node`. Delete `node_modules` and reinstall. |
| `brew install node@24` fails with `no template named 'atomic' in namespace 'std'` | V8 doesn't compile with Homebrew's compiler on macOS 14 (no prebuilt package there). | Use the official nodejs.org build (SETUP.md → Installing Node 24). |
| `EBADENGINE` warnings | Same as above. | Same as above. |
| Claude shows "Server disconnected" immediately | Wrong `node` path or `index.js` path in the config, or you didn't build. | Use absolute paths and run `npm run build`. Test with `node dist/src/index.js` in a terminal: it should wait silently. |
| `Invalid configuration: …` in the log | Bad environment value (e.g. timezone). | Fix the named variable. See `.env.example`. |

## Authentication

| Symptom | Cause | Fix |
|---|---|---|
| Tools say **"Ring account not connected"** | No refresh token stored. | Run `npm run auth` in a terminal. |
| Tools say **"authentication failed or the session has expired"** | The token was revoked (Control Center), the password changed, or Ring invalidated it. | Run `npm run auth` again, then restart Claude. |
| "You have requested too many 2fa codes" | Ring allows 10 codes per 10 minutes. | Wait 10 minutes. |
| No 2FA prompt appears, then a failure | Wrong password, or the account needs verifying in the Ring app first. | Sign in to the Ring app, then retry. |
| `npm run auth` says "must be run interactively" | It was run from a script or by the AI. | Run it yourself in Terminal. This is deliberate. |
| `Unable to read from macOS Keychain` | Keychain locked, or access denied. | Unlock your login keychain. Check `security find-generic-password -s ring-mcp -a refresh-token` (prints nothing sensitive without `-w`). |
| Check the token without revealing it | — | `npm run auth:status -- --verify` |
| Remove access | — | `npm run auth:logout`, **and** in the Ring app go to Control Center → Authorised Client Devices → remove "ring-mcp". |

## Snapshots, live view and recordings

| Symptom | Cause | Fix |
|---|---|---|
| "has motion detection turned off; Ring does not provide snapshots" | Ring blocks snapshots in that state. | Expected behaviour. The server won't change your settings. |
| Snapshot looks a few minutes old | Battery camera with `avoidSnapshotBatteryDrain`. | Expected. Set `RING_MCP_AVOID_BATTERY_DRAIN=false` to force fresh snapshots, at the cost of battery. |
| "Live view needs ffmpeg" | ffmpeg isn't installed. npm blocks `ffmpeg-for-homebridge`'s download script by design. | Follow SETUP.md → Installing ffmpeg. On macOS 14, `brew install ffmpeg` compiles from source for hours. |
| Live view times out or "produced no video" | Camera asleep, weak Wi-Fi, or WebRTC blocked by a firewall. | Retry, check the signal with `get_camera_status`, and allow outbound UDP. |
| "Ring did not return a recording" | No Ring Protect / Ring Home plan, recording still processing, past retention, or deleted. | Check your plan. Wait 1–2 minutes after the event. |
| "Recording is larger than the … MB limit" | Long clip. | Raise `RING_MCP_MAX_RECORDING_MB`. |
| Frames missing: "ffmpeg not found" | As above. | Install ffmpeg. |

## Events

| Symptom | Cause | Fix |
|---|---|---|
| `truncated: true` | More events than the page cap (10 × 50 per camera or location). | Narrow the time range or camera selection. |
| Person or vehicle filter returns nothing | Ring didn't tag those events (needs Smart Alerts; not supported on all devices). | Remove the `detection` filter and have the AI review frames, labelled as interpretation. |
| Times look an hour off | Input given without an offset is read as Europe/London. | Add an explicit offset (`…Z` or `+01:00`) or set `RING_MCP_TIMEZONE`. |
| "Rate limit reached" | Built-in protection. | Wait for the retry-after time, or raise `RING_MCP_RATE_LIMIT_PER_MIN` / `RING_MCP_MEDIA_RATE_LIMIT_PER_MIN`. |

## HTTP transport

| Symptom | Cause | Fix |
|---|---|---|
| "requires TLS" at start-up | No cert and key, and no loopback-proxy opt-in. | Provide `RING_MCP_HTTP_TLS_CERT`/`KEY`, or run behind Tailscale Serve or Caddy with `RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK=true` on `127.0.0.1`. |
| 401 | Missing or incorrect `Authorization: Bearer …` header. | `npm run http-token` to rotate, then reconfigure the client. |
| 403 | Client IP not allowed, unexpected Host header, or a browser Origin. | Adjust `RING_MCP_HTTP_ALLOWED_IPS` / `_HOSTS` / `_ORIGINS`. |
| 429 | 10 failed auth attempts from that IP in 15 minutes. | Wait 15 minutes and fix the token. |
| 405 on GET | Stateless mode supports only POST. | Use a Streamable HTTP client. |

## Mock mode

Set `RING_MCP_MOCK=1` to get fixture cameras and events with no Ring account. This is useful for checking that a client is wired up correctly.
