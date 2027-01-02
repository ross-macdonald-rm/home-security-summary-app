# Design

How the page looks, reads and behaves. Last changed on 30 December 2026: new colours and the Geist font, on the same layout.

**Visual reference:** [docs/images/summary.jpg](docs/images/summary.jpg), or run `npm run demo`. Both show an invented home.

## Direction

One page, read once a day, often on a phone. One column of cards, each with one subject, in an order that never changes.

- **Answer first, evidence second.** The band at the top says how the night compares, in a sentence. Each card's title bar has its main fact.
- **Calm software, not a report or a control room.** Plain bordered cards, space and thin lines.
- **Colour means something.** Most of the page is neutral.
- **Say only what is known.** Never turn missing information into good news.
- **No brand.** No logo, slogan, gradients as decoration, shadows on sections, or movement on load.

## Colour

Tokens are CSS variables in `assets/dashboard/style.css`. Never write a colour anywhere else.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--ground` | `#f3f4f7` | `#08090c` | Behind the cards |
| `--head` | `#10131a` | `#161a24` | The band at the top |
| `--head-text` | `#ffffff` | `#ffffff` | Text and focus on the band |
| `--head-muted` | `#aeb6c4` | `#a9b2c1` | Supporting text and button borders on the band |
| `--page` | `#ffffff` | `#111419` | Cards, notices, the pop-up |
| `--subtle` | `#f8f9fb` | `#181c23` | Title bars, notices in a card, hover, picture placeholder |
| `--line` | `#e4e7ec` | `#272c36` | Row lines, card borders |
| `--control` | `#7f8896` | `#717b8c` | Button borders, chart axis |
| `--text` | `#10131a` | `#eceef2` | Text |
| `--muted` | `#565e6b` | `#a0a8b6` | Supporting text, neutral icons |
| `--accent` | `#2450d8` | `#8fadff` | Links, focus, events, last night |
| `--bar` | `#7c879a` | `#6f7a8d` | Earlier nights |
| `--band` | `#e6ecfb` | `#1b2440` | Usual range |
| `--attention` | `#8f4700` | `#f0b866` | Attention text |
| `--attention-mark` | `#cc6600` | `#e79a35` | Attention shapes and icons, never text |
| `--critical` | `#b42318` | `#f59d95` | Offline |
| `--critical-fill` | `#f5d3d0` | `#47292a` | Offline block on the timeline |

**Meaning**

- **Amber:** look at this. Unusual events, a battery to charge, a report that is out of date.
- **Red:** a camera is or was offline. Nothing else.
- **Stripes:** nothing confirms that a camera was working.
- **Blue:** links and ordinary events. It never means "good".
- **Green is not used.** "Online" is neutral: it is the last known state, not a promise.
- Colour always comes with words or a different shape.

## Type

[Geist](https://vercel.com/font), then the system font: `Geist, -apple-system, system-ui, "Segoe UI", Roboto, sans-serif`. The one font file, `assets/dashboard/geist.woff2`, is served with the page and never fetched from another site. Its licence sits beside it and must stay there. It has Latin letters only, so other scripts in camera names use the system font.

| Use | Size / line height | Weight |
|---|---|---|
| Page name (`h1`) | 28px / 1.25, 24px on phones, `-.03em` | 600 |
| Headline | 20px / 1.35, 18px on phones | 400 |
| Section title (`h2`) | 18px / 1.35, `-.015em` | 600 |
| Event title (`h3`) | 16px / 1.4 | 600 |
| Body | 16px / 1.5 | 400 |
| Supporting detail | 14px / 1.45 | 400 |
| Table heading | 14px | 500 |
| Number in a grouped marker | 13px | 600 |

Apart from that number, nothing is smaller than 14px. Times, counts and percentages use `font-variant-numeric: tabular-nums`. Sentence case everywhere.

**Wording:** plain and short. "Ring reported: Person" for Ring's labels, never stated as fact. AI notes keep "AI note, may be wrong" and "appears to show". Say what to do, not only what is wrong.

## Space, lines and size

- Spacing steps: 4, 8, 12, 16, 24, 32, 48, 64px (`--s1` to `--s8`). 24px between cards, 16px on phones.
- Everything is left-aligned, except numbers in tables.
- Lines are 1px `--line`. The one exception is the 3px `--attention-mark` line on top of Worth checking when there is something to check.
- Corners: 6px buttons, pictures and notices, 10px cards, 12px pop-up.
- Only the picture pop-up has a shadow.
- Buttons are 36px high, 44px on phones. Icons are 16px.

## Layout

One column, at most 860px wide, with 24px at the sides. The band runs the full width of the window, with its text in line with the cards. At 620px or less, the camera and event tables become lists, a picture sits above its text, and notable pictures are two across instead of three.

Order: band, notices, worth checking, cameras, notable pictures, what happened, comparison, history (online copy only), footer. Nothing may scroll sideways at 320px.

## Components

**Band.** The page name, then the night, its hours and when the report was updated, then links between nights (online copy only), then the headline. The update time is never hidden.

**Headline.** How many events there were, whether that is usual, and what most nights had: "8 events, more than usual. Most of the past 14 nights had 1 to 5."

| Situation | What changes |
|---|---|
| The report is out of date | "This report is out of date. When it was last updated, it had 8 events." |
| Any camera offline or unconfirmed for 5% of the night or more | It never says "normal" or "fewer than usual". It adds "Part of the night wasn't checked, so some may be missing", or names the camera if the only cause is one known to be offline |
| The comparison leaves the night out | "It can't be compared with other nights" |
| Too few nights | "There is not enough data yet to say whether that is normal" |

**Card.** A title bar on `--subtle` with the title on the left and its main fact on the right, then the details. The fact is `--muted`. If it needs a look it is `--attention` with a warning icon, and `--critical` with Wi-Fi off if a camera is offline.

**Notice.** Warning icon, on a bordered `--page` background, or `--subtle` inside a card, one or two sentences. For problems that affect how far the report can be trusted.

**Pictures.** 16:9, cropped to fill. Worth checking has a large picture beside its reason. Notable pictures shows every picture from its hours, and marks the unusual ones. Pictures load as they are needed. The pop-up has Previous, Next and Close, arrow keys, Escape, and returns focus.

**Tables and lists.** Rows with thin lines, no stripes. An unusual event says why in the list of events as well as under Worth checking. Long lists keep "Show all".

**Buttons and links.** One button style. States: hover (`--subtle`), pressed (`--text` border), focus (2px `--accent` outline), disabled (`--muted`). Links in text are underlined.

**Icons.** [Lucide](https://lucide.dev) shapes (ISC licence), copied in as needed and built with `createElementNS`. 2px lines, always beside words, hidden from screen readers. In use: person, vehicle, Wi-Fi, weak Wi-Fi, Wi-Fi off, plug, warning, previous, next, close. Motion is a plain dot. Add one only if it helps someone understand faster.

## Timeline

It is in What happened, above the list of events.

- One row for each camera, including cameras with no events. The axis is the night's real length, which is 7 or 9 hours when the clocks change.
- A single event sits at its exact time. Dot: ordinary. Amber diamond with its time: unusual. The time never covers another event or a block; if there is no room, it is left out, because the list has it.
- Events on one camera closer than 16px become one marker with their number, in the middle of the group. A group covers 40px at most, so a busy night never shrinks to one marker. It is amber and square if any of them is unusual. Regroup when the width changes.
- **What each row shows about the camera:**

| State in `coverage.ts` | Shown as | Words |
|---|---|---|
| `outage` | Red block | "Camera offline" |
| `uncertain`, sent as `unknown` | Striped block | "Not known to be working". In the list below: "nothing shows whether it was working" |
| `inferred` | Striped block, the same | "Not known to be working". In the list below: "not checked, but seen before and after" |
| `confirmed` | Plain row | Nothing. In the list below: "checked and online" |
| Anything else, or no data at all | Striped block, the same | "Not known to be working". If the whole report lacks it, a notice also says "This report doesn't say when the cameras were checked." |

- **Unknown is the starting point.** A row is striped from end to end until the report says that a stretch was `confirmed` or `outage`.
- `inferred` means only that the camera was seen before and after. **It is not confirmation**, and must never look like it.
- An unconfirmed stretch of under 20 minutes beside an outage is drawn as part of the outage, never as working time. Checks run every 15 minutes, so times are "about".
- "When each camera was checked", closed at first, lists every stretch of the night for each camera in words. It keeps all four states apart.
- Always shown underneath: "An empty stretch means nothing was recorded, not that nothing happened."
- The key lists only what is on the timeline.

## Comparison chart

- Bars start at zero, take 56% of their space (8 to 18px wide) and have 3px top corners. Last night is `--accent`, earlier nights `--bar`.
- The scale has zero, a middle and a top value, in round numbers. The usual range is a band behind the bars, with its numbers in the key.
- Dates: first, middle and "Last night". Nights left out have a dashed outline.
- "Normal" and "Fewer than usual" are only said when the whole night was confirmed. Otherwise the result is "May be incomplete". "More than usual" is always true. The history follows the same rule, and a line under the chart counts the nights that were not checked all the way through.
- A line above the chart names the chosen night and its count. It changes on hover, tap and arrow keys. By camera and by what Ring reported are always open below it. Every night as a table is closed at first.

## Camera health

A table: camera, battery, now, what to do, past 24 hours. The three states are never merged:

1. **Battery:** level and percentage, or a plug and "Plugged in". Amber at 30% or less. With no reading, write "No reading" and draw no battery.
2. **Connection:** Wi-Fi icon and "Online" or "Offline".
3. **What to do:** bold text, or "Nothing" only when the camera's state is known.

Cameras that need something come first. A weak signal on a camera that is broadly working shows the faded Wi-Fi icon and "Weak Wi-Fi is a known limitation. Nothing to do." The rules for all of this are in `camera-health.ts`, not in the page.

If the last check is more than 2 hours old, or the report is out of date, the connection is muted, the title bar says "Not known", the column is "Last known", and the card says when that was. A camera that was never checked says "Not checked yet".

## States

| State | What it shows |
|---|---|
| Loading | "Loading last night's report…" with still grey shapes |
| Error | What went wrong, what to do, and "Try again" |
| No private link | "This page is private" and how to open it. Nothing about the home |
| No events | The headline, an empty timeline, and a sentence in each card |
| Quiet | "Nothing unusual **was recorded**", never "Nothing happened" or "All clear" |
| Incomplete | Notice, blocks on the timeline, and a headline that says so. The comparison says "Can't be compared" when the comparison leaves the night out |
| Out of date | The latest report was last updated more than 6 hours ago. Headline and notice. Events stay; cameras are "Not known" |
| Camera offline | Red in the title bar and table of Your cameras, and on the timeline |
| Pictures missing | Says how many events have none, and why |
| Older report without newer data | Everything it has, and a plain sentence for what it lacks |

**Rule for all of them:** if a value is missing, unreadable or of a kind the page does not know, show it as not known. Never fall back to "Online", "Normal", zero or "Nothing to do".

## Accessibility

- Text contrast at least 4.5 to 1; shapes that carry meaning at least 3 to 1. In both appearances.
- Everything works by keyboard. The chart is one stop, with arrow keys, Home and End.
- One `h1`, sections named by their `h2`, a `main` and a `header`.
- The timeline has a text description covering every camera, event and gap. The same events are in the table.
- Loading uses `role="status"`; errors use `role="alert"`.
- Touch targets are at least 44px high on phones, except links inside a sentence.
- `prefers-reduced-motion` turns off transitions. Nothing moves by itself.
- Text can be enlarged to 200% without losing anything.

## Privacy and security

- The page only reads. No forms, tracking, outside requests, or storage in the browser.
- Everything from the server is inserted as text. Never use `innerHTML` or anything like it: camera names are untrusted.
- Keep the content security policy in `src/agent/web.ts` as it is. Fonts, like everything else, come only from the page's own address. It blocks `style="…"` attributes, so set changing sizes with `element.style.x = …`.
- Pictures are never cached. Never add download or share buttons.
- Never identify anyone, or suggest that the page can.
- No camera ids, scores, keys or addresses in what the page receives or shows.
- Examples, tests and pictures in this repository use the invented home only.

## Working on the page

1. Keep it to plain HTML, CSS and JavaScript in `assets/dashboard`. No framework, build step, component library or other font.
2. Decide things on the Mac and show them on the page. The page does not work out what is unusual or what to do.
3. Reuse a token or component before adding one. A new one goes in this file first.
4. New fields in the report are optional. The page must work with reports that lack them.
5. Look at every change in light and dark, at 320, 390, 768 and 1280px, on a busy, quiet and incomplete night.
6. `npm run demo` opens the invented home. Changes go on the Mac first; the online copy needs its own approval.

## Accepting a change

**Looks right**
- [ ] Matches the reference at phone and desktop width, and reads as well in dark
- [ ] Same cards in the same order; no colour, size or corner outside this file
- [ ] No sideways scrolling at 320px, and no overlapping text with long camera names

**Works**
- [ ] Every section, link, button, notice and "Show all" that existed before still works
- [ ] Reports from before the change still open
- [ ] Keyboard, screen reader and 200% text checks pass

**Is honest**
- [ ] No unconfirmed time looks confirmed, on any camera
- [ ] No headline says a night was quiet without saying that part of it is missing
- [ ] Missing or unknown values say so

**Is safe**
- [ ] `npm run check` passes, with no new dependency
- [ ] The security policy, sign-in, read-only access, alerts and messages are unchanged
