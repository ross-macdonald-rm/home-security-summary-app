# Backup, restore, upgrades and moving to another machine

The agent is made of parts that share only its folder (settings, database, key). They can run together, as they do now, or apart.

| Part | Command | Needs |
|---|---|---|
| Collection | `run collector` | Ring sign-in, internet |
| Analysis, alerts, reports, upkeep | `run analytics` | The database. Ring sign-in only to fetch recordings you allowed |
| Dashboard | `serve` | The database |
| Experimental detector | `vision`, `bench` | macOS, ffmpeg, Apple's command line tools |

`run` without a name does collection, analysis and the dashboard in one process. That uses the least memory, so split it only for a reason. Locks prevent the same part from running twice.

All commands below are run in the project folder. The storage folder is `~/Library/Application Support/ring-mcp/agent` on a Mac and `~/.local/state/ring-mcp/agent` on Linux.

## Back up

The agent keeps the last seven daily copies in `backups/`. `npm run agent -- backup` makes one now, and every copy is checked before it counts. These copies are on the same disk, so also keep one elsewhere.

**A backup is no use without its key.** Images, notes, descriptions and reports in it are encrypted. The key is in the Keychain (service `ring-mcp-agent`, account `database-key`). Keep a copy of it in your password manager, not beside the backup.

## Restore

1. `npm run agent -- uninstall`
2. Move `agent.db`, `agent.db-wal` and `agent.db-shm` out of the storage folder.
3. Copy the backup there as `agent.db`.
4. `npm run agent -- install`
5. `npm run agent -- verify`

## Upgrades of the database

The database upgrades itself when a new version first opens it. Just before that, it saves `backups/before-upgrade-from-vN.db`, which daily clean-up leaves alone. An older version of the program refuses a newer database. To go back, restore that copy and the older program together. Delete these copies when you are happy with the upgrade: they fall outside the normal retention periods.

## Move to a Mac mini or a Linux mini PC

Run the agent on one machine at a time. Two would each send alerts, and their databases would drift apart.

1. On the new machine, install Node 24 and ffmpeg, copy the project folder without `node_modules` and `dist`, then run `npm ci` and `npm run build`.
2. On the old machine, run `npm run agent -- backup`, then `npm run agent -- uninstall`.
3. Copy the newest backup to the new storage folder as `agent.db`, and copy `config.json`. Make the folder readable only by you (`chmod 700`), and the files too (`chmod 600`).
4. Move the key (below).
5. Sign in to Ring again on the new machine with `npm run auth`. Do not copy the Ring token: a fresh sign-in gives this machine its own access, which you can withdraw in the Ring app under Control Center.
6. On a Mac, run `npm run agent -- install`. On Linux, use the service file below.
7. Check with `status` and `verify`. Then sign out on the old machine with `npm run auth:logout`, and delete its storage folder.

Passwords for e-mail, Telegram, Pushover or an AI provider are not in the backup. Enter them again with `npm run agent -- secret`.

### The database key

On the old Mac, *Keychain Access* shows it: search for `ring-mcp-agent`, open `database-key`, and choose *Show password*. Carry it over in your password manager.

- **To a Mac:** add a password item in Keychain Access with the same service and account names.
- **To Linux:** there is no Keychain, so secrets are files readable only by you. Set `RING_MCP_TOKEN_STORE=file`, and save the key as `secrets/database-key` in the storage folder with `chmod 600`. Use an encrypted disk, because a file gives less protection than the Keychain.

If the key is lost, events, scores and statistics can still be read, but not images, notes, descriptions and reports.

### Linux service

[`deploy/ring-agent.service`](../deploy/ring-agent.service) is a starting point for systemd. **It has not been tested on Linux.** The collector, analysis and dashboard contain nothing specific to a Mac, but these differ:

- Mac notifications do not exist. Set up another channel first: see [Notifications](AGENT.md#notifications).
- The built-in detector does not exist. Another one would have to replace `native/detector.swift`; everything after it (tracking, frame choice, zones, benchmark) stays the same.
- The dashboard still answers only on the machine itself. From another computer, use an SSH tunnel: `ssh -L 8377:127.0.0.1:8377 your-server`.
