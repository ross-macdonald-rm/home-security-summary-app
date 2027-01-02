# 🏠 Home security summary

[![Tests](https://github.com/ross-macdonald-rm/home-security-summary-app/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/ross-macdonald-rm/home-security-summary-app/actions/workflows/tests.yml)

**What happened outside last night, and was it normal?**

Ring's app can show you every clip. This answers the question on one page each morning: anything worth checking, the pictures that matter, and how the night compares with the past two weeks. It also has an MCP server, so you can ask Claude about your cameras.

It runs on your own Mac. It can look at your cameras, but it can't change their settings, turn them off or delete anything.

![A 30-second look at the page: the night's headline, the events worth checking and their pictures, each camera's health, the timeline, and the comparison with the past two weeks](docs/images/walkthrough.gif)

*Every picture here is an invented home with drawings for camera pictures. None of it is real.*

> I use it at my own home. It hasn't been tested anywhere else.

**[Take the walkthrough](docs/WALKTHROUGH.md)** · **[Try the demo](#️-try-it)** · **[How it was built](docs/BUILD_STORY.md)**

## 👀 What you see each morning

| | |
|---|---|
| **Worth checking** | Anything unusual for that camera and time, with a picture and the reason. If there's nothing, it says so. |
| **Your cameras** | Battery, whether each one is online, and what to do about it. |
| **Notable pictures** | Stills from everything recorded between midnight and 6am. Off until you allow it, and outdoor cameras only unless you add others. |
| **What happened** | A timeline and list of events from 22:00 to 06:00. |
| **The past 2 weeks** | Last night beside the 14 nights before, in total and for each camera. |

**It says when it doesn't know.** A camera that's offline looks just like a quiet night, so the page tells you when one wasn't working.

| An ordinary night | A camera went offline |
|---|---|
| ![An ordinary night: 4 events, which is normal, and nothing unusual](docs/images/quiet-night.png) | ![A camera offline: the headline no longer says normal, because some events may be missing](docs/images/camera-offline.png) |

Both nights have 4 events. Only the first is called normal.

## 💬 Ask Claude about your cameras

The project began as an [MCP server](https://modelcontextprotocol.io), which connects an AI assistant to other systems. This one gives Claude 12 read-only tools, and three more once the background program has data.

> **You:** Do any of my cameras need attention?

Claude calls `get_camera_status` with `filter: "issues"`. This is part of what the server's made-up test home sends back:

```json
{
  "checked": 5,
  "matched": 3,
  "statuses": [
    { "camera": "Patio", "health": "degraded", "healthReasons": ["Battery at 12%", "Signal strength is poor"] },
    { "camera": "Garage", "health": "offline", "healthReasons": ["Ring reports the device as offline"] },
    { "camera": "Cottage Porch", "health": "degraded", "healthReasons": ["Snapshots unavailable (motion detection is off for this device)"] }
  ]
}
```

Results are labelled as Ring's own data or as pictures for Claude to interpret, and Claude is told to keep the two apart. When you ask to see a camera, its pictures go to Claude. Live view also wakes a battery camera and shows up in Ring's history. [Setup](docs/SETUP.md#example-questions) has more questions to try.

## ▶️ Try it

You don't need a Ring account. You need [Node 24](https://nodejs.org).

Download the project with the green **Code** button at the top of this page (**Download ZIP**) and unzip it. Then open a terminal in that folder and run:

```bash
npm ci
npm run build
npm run demo
```

Open the link it prints. The demo makes up a home with four cameras, and deletes it when you stop. For the other two nights, run `npm run demo -- quiet` or `npm run demo -- offline`.

To try the MCP server with made-up cameras in [Claude Code](https://claude.com/claude-code):

```bash
claude mcp add ring-demo --env RING_MCP_MOCK=1 -- node "$PWD/dist/src/index.js"
```

## ⚙️ How it works

1. **Collect.** Every two minutes, a small program asks Ring for new events and saves them on your Mac.
2. **Score.** It gives each event a score for how unusual it is, based on what that camera normally sees at that time. There's no AI in this step.
3. **Keep pictures.** After the night ends, it fetches the recordings of everything between midnight and 6am, keeps up to four pictures from each, chosen from the moments when something was moving, and deletes the videos.
4. **Compare.** It counts the events and checks them against the past 14 nights, leaving out nights when the cameras weren't working.

## 🧭 Decisions behind it

- **Read-only from the start.** It removed a whole class of risks.
- **Rules before AI.** Simple rules decide what's unusual, and each gives its reason. A score that can be explained can be corrected.
- **Leave out what doesn't work.** A vision model tested on the Mac missed a person that Ring had tagged, so it has no say in what gets flagged.
- **One page, not ten.** An earlier version had ten pages. Most of it was interesting, but it wasn't what I opened it for.

[How it was built](docs/BUILD_STORY.md) has the full story, including what went wrong.

## 🔒 Your privacy

- **It's read-only.** Nothing in the code can change a camera, light, siren or alarm.
- **It stays on your Mac unless you share it.** Pictures are encrypted and deleted after 7 days. They're only sent to an AI service if you set one up and agree to it. Optional AI notes under the pictures are written on your Mac.
- **Sharing is off until you turn it on.** It puts a copy of the reports and pictures [online](docs/AGENT.md#sharing-it-online), and anyone with the private link can see them. Your Ring sign-in stays on your Mac.
- **It doesn't identify anyone.** There's no face or number plate recognition.

## ⚠️ Good to know

- **It isn't an alarm.** Cameras miss things, so a quiet night doesn't prove nothing happened. In an emergency, call 999.
- **Ring's labels can be wrong.** "Person" or "Vehicle" is Ring's own guess.
- **"Unusual" doesn't mean dangerous.** It only means it doesn't happen often. I haven't measured how often the score gets it wrong.
- **It could stop working.** Ring has no public way to connect, so this uses a [community library](https://github.com/dgreif/ring). Ring could block it, and may not allow it.

## 📷 Use it with your own cameras

You need a Mac, a Ring account, and a Ring plan that keeps recordings if you want pictures. Pictures also need [ffmpeg](docs/SETUP.md#installing-ffmpeg). Times are for London unless you [change the time zone](docs/SETUP.md#time-zones) first.

1. Sign in to Ring. Your password isn't saved, and the sign-in token goes in your Mac's Keychain.

   ```bash
   npm run auth
   ```

2. Start collecting events. It carries on in the background, and starts again when you log in.

   ```bash
   npm run agent -- install
   ```

3. Allow pictures, if you want them.

   ```bash
   npm run agent -- allow recordings
   ```

4. Open the page.

   ```bash
   npm run agent -- dashboard
   ```

To connect Claude to your own cameras, follow [Setup](docs/SETUP.md#claude-desktop).

## 📚 Find out more

- [Walkthrough](docs/WALKTHROUGH.md): one night, from the headline to asking Claude
- [Setup](docs/SETUP.md): install it, sign in and connect Claude
- [The background agent](docs/AGENT.md): scores, settings, permissions and commands
- [How it was built](docs/BUILD_STORY.md): the steps, and what went wrong
- [Architecture](docs/ARCHITECTURE.md) and [threat model](docs/THREAT_MODEL.md): how it's put together and kept safe
- [Troubleshooting](docs/TROUBLESHOOTING.md): fix common problems
- [Contributing](CONTRIBUTING.md): report a problem or make a change

I set the requirements and made the decisions. The code, tests and docs were written with [Claude Code](https://claude.com/claude-code).

You're welcome to use it, change it and share it under the [MIT licence](LICENSE). This isn't made or approved by Ring or Amazon.
