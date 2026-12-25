# The background agent

A background service for your Mac that collects Ring events, learns what is normal for your home, and tells you when something departs from it. It runs without Claude. It uses the same Ring sign-in as the MCP server, and like the server it cannot change anything in your Ring account.

**It measures how unusual activity is. It does not judge whether anyone is up to something.** It has no facial recognition and never compares people or vehicles to decide whether they are the same.

## Start

You need Node 24 ([Setup](SETUP.md#installing-node-24)), a Ring sign-in (`npm run auth`), and a build (`npm run build`).

```bash
npm run agent -- install
```

It starts now and at every login. It first loads the event history Ring still holds (up to 90 days; often only about 30), which takes several minutes, and then builds up to 90 days itself. Then open the dashboard:

```bash
npm run agent -- dashboard
```

To stop it and remove the login item, keeping its data:

```bash
npm run agent -- uninstall
```

After changing the code, or moving the project folder, run `npm run build` and `install` again.

> **Your Mac has to be awake.** While it sleeps the agent is paused and cannot alert you. On waking it collects everything it missed and writes any report that was due. For alerts through the night, keep the Mac plugged in and turn on "Prevent automatic sleeping on power adapter when the display is off" in System Settings → Battery → Options, with the lid open.

## What it does

| Job | When |
|---|---|
| Collect events | Every 2 minutes, and about 20 seconds after Ring signals activity |
| Check camera health | Every 15 minutes |
| Look for patterns | Every 15 minutes |
| Daily report | 07:00, for the 24 hours before |
| Weekly and monthly reports | Monday 07:10; the 1st at 07:20 |
| Delete old data, back up, verify the audit log | Daily |

### Categories

Categories come from Ring's own automatic tags, unless you correct one, or image analysis is on and sees something clearer. Ring leaves some events untagged; these are "unknown activity" with low confidence. Repeated untagged motion on one camera is marked "environmental trigger" by a rule. Each event shows where its category came from.

### The score

Each event gets 0–100, built from these parts. The dashboard shows the main reasons for each unusual event.

| Part | Weight | Question |
|---|---|---|
| Rarity | 25 | How often has this category been seen on this camera near this time? |
| Time of day | 20 | Is it overnight, or an hour that is usually quiet? |
| Observed behaviour | 15 | Did image analysis describe something, such as a person touching a parked car? |
| Frequency | 10 | More events in the past hour than usual? |
| Duration | 10 | Did activity last longer than usual? |
| Location | 10 | How much does this camera matter? |
| Other cameras | 10 | Was there activity on several outdoor cameras together? |
| Repetition | 10 | Similar activity on recent nights? |

No event can be extreme in every way, so the weights are scaled up by about a seventh and the total stops at 100. The total is then reduced for animals, weather, indoor and street-facing cameras, and uncertain categories. Until a camera has 14 days of history, scores stop at 60. From 45 an event is listed for review; from 65 you get a notification. Change these limits with `config scoring.reviewThreshold` and `config notifications.minScore`.

### The dashboard

`npm run agent -- dashboard` opens it. It is one page, meant to be read each morning, and it changes nothing.

| Part | What it shows |
|---|---|
| Worth checking | Events scoring 45 or more, the most unusual first, each with a picture if there is one, and the reason. Unusual means rare for that camera and time. It doesn't mean suspicious, and nothing looks at what is in the picture |
| Your cameras | Battery, whether it is online, what you need to do, time offline in the past 24 hours, and drops that keep coming back |
| Notable pictures | Up to four frames from each notable event |
| What happened last night | Every event of the night: time, camera, what Ring reported, and why any of them is unusual. Events within two minutes of the one before share a line, which opens to show each one |
| Compared with the past 2 weeks | Last night against the 14 nights before, in total, by camera and by what Ring reported. It also says when a camera had events on at least two more nights this week than in any of the three weeks before |

**Camera health** comes from Ring's own device status, checked every 15 minutes. The page asks you to charge a battery at 30% or less, and at once at 20% or less. It mentions downtime of five minutes or more. Weak Wi-Fi is shown as a known limitation with nothing to do, as long as the camera is online, was offline for no more than a quarter of the past day, and doesn't keep dropping off. Otherwise the page says what went wrong and asks you to check the camera. It stops asking after 24 hours without a drop. If a camera dropped off three or more times in the past week, and not only in the past day, it says so, because one day alone can hide a fault that keeps coming back. Checks stop while the Mac sleeps, and Ring does not report earlier drops afterwards, so the page says when much of the day was not checked.

**The night** runs from 22:00 to 06:00, London time unless you [change the time zone](SETUP.md#time-zones). The page shows the latest night that has finished. Change the hours with `config overnight.startHour` and `config overnight.endHour`.

**The usual range** runs from the 10th to the 90th percentile of the earlier nights, so with 14 nights it leaves out the quietest and the busiest. Anything outside it is called more or fewer than usual. This is a description, not a statistical test: with small numbers, one extra visit can make the difference. It needs at least seven nights.

**Nights that are left out.** A night counts only if the cameras were working for at least 75% of it. A camera counts as working if a check found it online, or if it recorded something or was online on both sides, no more than a day apart. If a camera was offline, the page says so instead of calling it quiet.

### Patterns

Each one separates what was observed from a possible reading of it, and lists other explanations. Evidence is *strong*, *moderate* or *weak* by three tests: five or more events, three or more weeks of history, and a clear difference from usual.

Repeated overnight activity, prolonged presence, activity across cameras, recurring vehicle activity at similar times, people near parked vehicles, surges, unusually quiet cameras, short bursts, cameras that react together more often than chance, levels that shift and stay there, unusual activity on consecutive days, changed routines, and outages. Vehicle interaction needs image analysis, because Ring's metadata does not contain it.

## Permissions you control

Everything below is **off** until you turn it on. Permissions are recorded in the audit log.

**Keeping pictures.** The agent fetches the recording of an event, keeps up to four still frames and deletes the video at once. On a Mac it looks through the whole recording first (one or two seconds each) and picks the moments with the most movement, or with a person or animal if macOS's built-in detector finds one. That detector often misses people at night, so not finding one means little. If nothing stands out, or the detector can't run, the frames are evenly spaced. It does this for every event between midnight and 6am, and for any other event scoring 45 or more. Frames are encrypted and deleted after 7 days. Only outdoor cameras are used unless you add one, for example with `config "cameras.Hallway.imagery" true`, and at most 100 recordings a day.

If a recording can't be fetched or read, the agent tries again after 5, 15 and 30 minutes, and a last time after 2 hours. Each failure is written to `agent.log` with the reason: `pictures.failed` when it will try again, `pictures.gave_up` when it won't, and `pictures.recovered` when a later try worked. A recording over the size limit isn't tried again.

If you gave this permission before version 1.2, give it again: the old one covered only events scoring 45 or more. Change the hours with `config media.pictureHours`.

```bash
npm run agent -- allow recordings
```

**Notes under the night pictures** (nothing leaves your Mac). A model on this Mac writes one short line under each night picture, such as "AI note, may be wrong: appears to show a person at a front door." It needs Ollama and the model described below, but not the `ai.provider` setting.

```bash
npm run agent -- config ai.notes true
```

Notes can be wrong, and can miss someone. They never change a category, a score, an alert or what counts as worth checking. Each takes about a minute on an M1, one at a time, once the night's pictures have been saved. They are not sent to the online copy unless you also run `npm run agent -- config online.notes true`.

**Image analysis on your Mac** (nothing leaves it, no usage cost). Install the free [Ollama](https://ollama.com) app and one model (3.3 GB), then switch it on:

```bash
brew install --cask ollama-app
```

```bash
ollama serve
```

```bash
ollama pull qwen3-vl:4b-instruct
```

```bash
npm run agent -- config ai.provider ollama
```

`ollama serve` is only needed while downloading the model: run the download in a second window, then stop it. Afterwards the agent starts Ollama for each event it analyses and stops it again. On a 16 GB M1 an event takes about a minute and uses about 4.4 GB of memory. Allow for slower moments with `npm run agent -- config ai.timeoutSeconds 300`. **Tested 21 December 2026 and left off:** on one real night recording it missed the person Ring had tagged, and a sign in a made-up picture misled it. It also compares frames poorly. Whatever the provider, image analysis cannot replace Ring's person tag with anything except a delivery. Turn it off with `npm run agent -- config ai.provider none`.

**Image analysis by a cloud provider.** Frames are sent to that company. `allow cloud-ai` shows exactly what goes where, and only a person at a terminal can agree. Agreement covers one provider and model.

```bash
npm run agent -- config ai.provider anthropic
```

```bash
npm run agent -- secret anthropic-api-key
```

```bash
npm run agent -- allow cloud-ai
```

The default Claude model is `claude-opus-5-5`. A cheaper one is `config ai.model claude-haiku-5-5`. For another service with an OpenAI-style API, set `ai.provider` to `openai-compatible` and set `ai.baseUrl` and `ai.model`. Costs are limited by using images only for events scoring 45 or more, at most 6 an hour and 20 a day.

Withdraw with `revoke recordings` or `revoke cloud-ai`.

### Private areas

*Private areas* are blacked out before a frame is analysed or stored. Give them as fractions of the picture, from the top left. This one covers the right half:

```bash
npm run agent -- config cameras.Carport.masks '[{"x":0.5,"y":0,"w":0.5,"h":1}]'
```

## Sharing it online

You can keep a copy of the reports online, so that someone else can open them with a private link. It opens on the latest report, with earlier nights below.

The Mac does all the work and sends finished reports. The online copy only stores and shows them: it has no Ring sign-in, and it can't reach your cameras or your Mac.

You need a [Fly.io](https://fly.io) account and its `fly` command. Sign in with `fly auth login`, choose a name for the app that nobody else has, then run:

```bash
npm run deploy -- my-app-name
npm run agent -- share link
```

The first command creates the app, or updates it if it already exists. The second copies the private link.

- **Who can see it:** anyone who has the link. Opening it keeps that browser signed in for a year.
- **What is sent:** what the page shows, including the pictures, your camera names, and when each camera was offline or not checked. Nothing about your account or address.
- **How long it's kept:** pictures for 7 days and reports for 90. Deleting something on the Mac deletes it online too.
- **How fresh it is:** changes are sent within a minute or two, while the Mac is awake. The page says when it was last updated.
- **To replace the link:** run `npm run agent -- share new-link`, then deploy again. The old link stops working and everyone is signed out.
- **To stop:** `npm run agent -- share off` deletes everything online. To remove the app as well, run `fly apps destroy my-app-name`.

## The vision experiment

Off unless you start it, and separate from everything else: its results never change a category, a score or an alert. (Choosing which frames to keep uses the same detector, and is always on.) It uses the person and animal detectors built into macOS, so nothing is downloaded and nothing leaves the Mac. It follows people within one recording only, under numbers that start again at 1 each time. There is no recognition of faces, plates or individuals.

| Command | What it does |
|---|---|
| `vision probe` | Time the detector on this Mac's processor, graphics and Neural Engine |
| `vision <event>` | Try it on one unusual outdoor event. The recording is deleted straight away |

It does not look for vehicles: macOS has no built-in vehicle detector. `config vision.modelPath <file>` accepts a Core ML object detector if you install one. Limits (`vision.fps`, `concurrency`, `maxRssMb`, `timeoutSeconds`, `maxClips`) can be changed the same way.

The benchmark that compared methods needs a page that has been removed, so it cannot take new recordings.

## Notifications

Mac notifications work immediately. macOS shows them under "Script Editor"; allow that in System Settings → Notifications if you see none. Messages contain text only, never images. Email, Telegram and Pushover pass the text through that service.

| Channel | Settings | Secret |
|---|---|---|
| Email | `config notifications.email '{"host":"smtp.example.com","port":465,"user":"me","from":"me@example.com","to":"me@example.com"}'` | `secret email-password` (use an app password) |
| Telegram | `config notifications.telegram '{"chatId":"123456"}'` | `secret telegram-bot-token` |
| Pushover | none | `secret pushover-app-token`, `secret pushover-user-key` |

Then choose the channels and test them:

```bash
npm run agent -- config notifications.channels '["macos","pushover"]'
```

```bash
npm run agent -- test-notification
```

One visit gives one alert. Similar alerts wait 30 minutes, and there are at most 4 an hour. Quiet hours hold back alerts below a score of 85. Alerts that were held back are kept in the database with the reason.

### Night alerts

These are off by default. When Ring tags a person at night on a camera you choose, the Mac sends one alert per visit: an iMessage through its Messages app, Pushover, or both. People seen within 10 minutes of each other count as one visit.

```bash
npm run agent -- config notifications.night '{"enabled":true,"to":["+44…"],"cameras":["Carport","Front Step"],"start":"22:00","end":"06:00"}'
```

```bash
npm run agent -- test-night-alert
```

An iMessage to your own number arrives without a sound. For your own phone, set `notifications.night.pushover` to `true` and add the two Pushover secrets above.

macOS asks once whether the agent may control Messages. iMessages come from your own account and pass through Apple; Pushover alerts pass through Pushover. They contain the camera name and the time, never images. Nothing else is sent this way, and quiet hours don't apply. The Mac must be awake, and an alert more than 30 minutes old is not sent. Ring can miss a person or tag one wrongly.

### Daily message

This is off by default, and needs the online copy. Each morning the Mac sends one iMessage when last night's report and its pictures are online. It gives the number of events, how many are worth checking, any cameras that were offline for part of the night, and the address of the page.

```bash
npm run agent -- config notifications.daily '{"enabled":true,"to":["+44…"],"after":"07:00"}'
```

It is never sent before the time in `after`, or after midday if the Mac was asleep all morning. If a picture can't be fetched, the message waits an hour at most. The address doesn't include the private key, so each person has to open the private link once on their phone first.

To send the private link itself, set `notifications.daily.privateLink` to `true`. It then opens on any phone or browser, but anyone who gets hold of one of the messages can see the reports and pictures. If that happens, run `share new-link` and deploy again, which stops every old link working.

## All commands

`npm run agent -- help` lists them. The most useful:

| Command | Purpose |
|---|---|
| `status` | Is it running, connected and up to date? |
| `report daily` | Print a report for the period up to now |
| `config [setting] [value]` | Show or change any setting |
| `verify` | Check the database and the audit log |
| `export <from> <to> <folder>` | Export events and images, for example for an access request. **The exported files are not encrypted.** |
| `erase <from> <to> [camera]` | Permanently delete a period, including reports that cover it and all backups |

## Asking Claude about it

The MCP server gains three read-only tools once the agent has data: `get_intelligence_report`, `get_unusual_events` and `get_activity_patterns`. Restart Claude to see them. Claude cannot change settings, give permissions, label events or delete anything.

## Storage and security

Everything is in `~/Library/Application Support/ring-mcp/agent`, readable only by you.

| | |
|---|---|
| Encrypted (AES-256-GCM, key in the Keychain) | Images, image descriptions, your notes, reports |
| Not encrypted by the agent | Times, camera names, categories, scores, the audit log. FileVault protects these when the Mac is off. |
| Kept for | Events 90 days, images 7, reports and audit log 400, the last 7 backups |

See [Backup, restore and moving](MOVING.md).

**Backups cannot be read without the Keychain key** (service `ring-mcp-agent`, account `database-key`). To restore one: run `uninstall`, replace `agent.db` with the backup, delete `agent.db-wal` and `agent.db-shm`, and run `install`.

The dashboard only accepts connections from this Mac, and there is no setting to open it up. The sign-in link works once, within two minutes. Any program running under your macOS account could still read what you can read.

The audit log is a hash chain, so edits and deletions inside it are detected. It cannot detect the removal of the newest entries, or a complete rewrite by someone with full access to your account.

## Limits

- Ring has no official API. A change on Ring's side can stop collection until the library is updated.
- Ring does not report how long events last. Without recordings, duration is estimated from repeated triggers.
- Cameras miss things, and motion zones and Ring settings decide what is recorded. **No alert does not mean nothing happened.**
- Seasonal comparison is limited to the history kept, 90 days by default.
- This is not an alarm system. The agent never contacts anyone but you. In an emergency call 999.

## Problems

| Symptom | What to do |
|---|---|
| `Service: not installed` | `npm run agent -- install` |
| `Ring: signed_out` | `npm run auth`. The agent notices within 15 minutes. |
| `Ring: offline` | Check the internet connection. Missed events are collected afterwards. |
| "Agent database key is missing" | The Keychain item was deleted. The encrypted parts of the database cannot be recovered. Move the `agent` folder away and run `install` to start again. |
| An event has no pictures | Look for `pictures.failed` and `pictures.gave_up` in `agent.log` in the storage folder. They give the reason |
| Too many alerts | Raise the notification score, or lower a camera's sensitivity |
| Anything else | Read `agent.log` and `agent.stderr.log` in the storage folder |
