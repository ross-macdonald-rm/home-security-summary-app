# How it was built

This project grew in four stages in December 2026. I wrote the briefs, made the decisions about privacy and permissions, and ran it on my own cameras. Claude Code did the research, wrote the code and tests, and ran the measurements.

## Stage 1: a safe way for Claude to see the cameras

**Goal:** ask Claude about the cameras without giving it any control over them.

1. **Checked what was possible.** Ring offers no public API for this. Of the options compared, `ring-client-api` was the best fit: it is maintained, written in TypeScript and supports two-factor sign-in. Every method was checked against the installed library, so no endpoints were guessed.
2. **Wrote the threat model early.** The main assets are the sign-in token, the footage and the event history, which shows when a home is empty.
3. **Built a read-only gateway.** All access to Ring goes through one interface with no methods that change anything.
4. **Kept sign-in away from the AI.** A person signs in at a terminal. The token goes into the macOS Keychain and is removed from logs.
5. **Added 12 tools,** each labelling what Ring reported and what is only an interpretation of an image.
6. **Built a fake Ring account for tests,** so that the whole suite runs without cameras.

**Problems on the way**

| Problem | Fix |
|---|---|
| On Node 23, npm silently installed a version of the Ring library from 2020 | Pinned the supported Node versions and documented why |
| Node 24 and ffmpeg could not be installed the usual way on macOS 14 | Used official or known prebuilt files, checked against published checksums |

## Stage 2: an agent that works on its own

**Goal:** keep watching without a Claude conversation open, and learn what is normal.

1. **Made it a background service** that starts at login, recovers from lost connections and catches up after sleep.
2. **Stored events in SQLite,** with images, notes and reports encrypted and the key in the Keychain.
3. **Wrote an explainable score** instead of using a model. Eight parts add up, and each gives its reason.
4. **Added patterns, reports and alerts,** with quiet hours and limits so that one visit gives one alert.
5. **Added a tamper-evident audit log** in which each entry includes a hash of the one before.
6. **Tested a local vision model.** Qwen3-VL took over a minute per event and about 4.4 GB of memory, and it missed a person whom Ring had tagged. It stayed off.

**Lesson:** the event history was more useful than the pictures. Times, cameras and categories already gave clear, checkable findings at almost no cost.

## Stage 3: a dashboard for exploring

**Goal:** make the findings easy to explore, and honest about uncertainty.

1. **Rebuilt the dashboard** around questions: what is happening, what changed, what repeats, and what could the cameras not see?
2. **Added coverage tracking.** Without it, an offline camera looks like a quiet street.
3. **Added careful comparisons.** Two statistical checks must agree before it reports a change. Clock changes are handled, so a day can have 23 or 25 hours.
4. **Separated observations from hypotheses** in every finding, with other possible explanations.
5. **Made the scoring testable,** with a threshold simulator and blind samples that never change the live settings.
6. **Tried a lighter detector.** The one built into macOS takes about 4 ms a frame on the Neural Engine and needs no download.
7. **Built a benchmark** with a holdout set. No method can be used for scoring until its results have been reviewed.
8. **Upgraded the live database** after rehearsing on a copy, with an automatic backup first.

**Problems found by testing**

| Problem | How it was found | Fix |
|---|---|---|
| Two processes writing at once broke the audit log's chain | Running the parts as separate processes | Read and write under one lock, with a test using three processes |
| The vision worker hung when a limit stopped the detector | Testing the limits | Stop the video decoder together with the detector |
| Private areas were not applied to the agent's own stored frames | Following every path an image can take | Apply them before a frame is analysed or stored |
| The number of findings on the overview stopped at five | Checking the page against the data | Count them separately from the short list |

## Stage 4: one page

**Goal:** answer three questions each morning, and nothing else. What happened last night, what did it look like, and was it normal?

1. **Cut the dashboard from ten pages to one.** The rest was interesting, but it was not what I opened it for.
2. **Gave it a plain name.** It was called Sentinel.
3. **Made pictures appear on ordinary nights.** Frames were kept only for events scoring 45 or more, so on most nights there would have been none. This needs a new permission, because it covers more than the old one.
4. **Stopped quiet cameras looking broken.** If the Mac slept, a camera that saw nothing counted as unknown. An online check before and after now counts as evidence that it was working.

## Decisions I would make again

- **Read-only from the start.** It removed a whole class of risks.
- **Rules before AI.** A score that can be explained can also be corrected.
- **Rejecting a feature on evidence.** Leaving the vision model off was a better result than shipping it.
- **Separate permissions** for separate risks, each of which can be withdrawn.

## About the data

This repository contains no real footage, events or addresses. The tests use fixtures with everyday camera names, and the screenshot and its drawings come from the invented home in [`scripts/demo.ts`](../scripts/demo.ts). The measurements are from my own system.
