# 🏠 Home security summary

[![Tests](https://github.com/ross-macdonald-rm/home-security-summary-app/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/ross-macdonald-rm/home-security-summary-app/actions/workflows/tests.yml)

See what your Ring cameras recorded last night, look at the pictures that matter, and find out whether it was a normal night.

It runs on your own Mac. It can look at your cameras, but it can't change anything. If you want to, you can share the reports with someone through a private link.

![The summary page: how the night compares, the events worth checking with their pictures, then the health of each camera](docs/images/summary.jpg)

*This is an invented home, not a real one.*

> I use it at my own home. It hasn't been tested anywhere else.

## 👀 What it does

**It starts with anything worth checking.** If something was unusual for that camera and time, you see it first, with a picture and the reason. If nothing was, it says so.

**Then it shows your cameras.** You see each camera's battery, whether it's online, anything you need to do (like charge it), any time it was offline in the past 24 hours, and problems that keep coming back. After that, it tells you about last night:

**1. Shows you the notable pictures.** It keeps a few still pictures of everything your cameras recorded between midnight and 6am. This is off until you allow it, and it only uses outdoor cameras unless you add others.

**2. Tells you what happened.** You get a list of the night's events, from 22:00 to 06:00: the time, the camera and what Ring reported. If something is unusual for that camera and time, it says why. Events that come close together share one line. A timeline shows the whole night for each camera, and marks any part when it was offline or nobody can say whether it was working.

**3. Compares it with the past 2 weeks.** You see last night next to the 14 nights before, in total and for each camera. If a camera was offline, it tells you, so you don't mistake a broken camera for a quiet night. If part of a night wasn't checked, it doesn't call that night normal.

## ▶️ Try it

You don't need a Ring account. You need [Node 24](https://nodejs.org).

Download the project with the green **Code** button at the top of this page (**Download ZIP**) and unzip it. Then open a terminal in that folder and run:

```bash
npm ci
npm run build
npm run demo
```

Open the link it prints. The demo makes up a home with four cameras, and deletes it when you stop.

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

You can also ask Claude about your cameras. [Setup](docs/SETUP.md) shows you how to connect it.

## ⚙️ How it works

1. **Collect.** Every two minutes, a small program asks Ring for new events and saves them on your Mac.
2. **Score.** It gives each event a score for how unusual it is, based on what that camera normally sees at that time. There's no AI in this step.
3. **Keep pictures.** After the night ends, it fetches the recordings of everything between midnight and 6am, keeps up to four pictures from each, chosen from the moments when something was moving, and deletes the videos.
4. **Compare.** It counts the events and checks them against the past 14 nights, leaving out nights when the cameras weren't working.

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

## 📚 Find out more

- [Setup](docs/SETUP.md): install it, sign in and connect Claude
- [The background agent](docs/AGENT.md): scores, settings, permissions and commands
- [How it was built](docs/BUILD_STORY.md): the steps, and what went wrong
- [Architecture](docs/ARCHITECTURE.md) and [threat model](docs/THREAT_MODEL.md): how it's put together and kept safe
- [Troubleshooting](docs/TROUBLESHOOTING.md): fix common problems
- [Contributing](CONTRIBUTING.md): report a problem or make a change

I set the requirements and made the decisions. The code, tests and docs were written with [Claude Code](https://claude.com/claude-code).

You're welcome to use it, change it and share it under the [MIT licence](LICENSE). This isn't made or approved by Ring or Amazon.
