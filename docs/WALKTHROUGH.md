# Walkthrough

One night at an invented home with four cameras: Front Gate, Porch, Side Path and Hallway. The pictures are drawings. To follow along, run `npm run demo` ([how](../README.md#️-try-it)). The dates and some of the numbers will differ, because the demo always shows the latest night.

## 1. Read the headline

<img src="images/phone.png" width="320" alt="The page on a phone: 7 events, more than usual, and part of the night wasn't checked">

The first sentence is the answer: 7 events, more than usual, when most nights have 2 to 6.

It also says that part of the night wasn't checked. The Mac was asleep for a while, so nothing confirms that the cameras were working then.

## 2. See what's worth checking

![Two unusual events, at the front gate at 02:31 and the porch at 02:32, each with a picture and a reason](images/worth-checking.png)

Someone was at the front gate at 02:31 and the porch a minute later. Each event says why it's here: a person has been seen around that time on only 2 of 42 similar days.

Unusual doesn't mean dangerous. It means it doesn't happen often.

## 3. Check the cameras

![Camera health: Side Path has 19% battery and needs charging, and the other three need nothing](images/cameras.png)

Side Path is down to 19% and needs charging. It's at the top because it's the only one that needs something.

## 4. Look through the pictures

![Notable pictures: a car, a person at the gate, a person at the porch, and an animal on the side path](images/pictures.png)

These are stills from the recordings made between midnight and 6am, including ordinary ones. The movement at 04:47 was a fox. Ring only reported "Motion", but the picture settles it.

## 5. Follow the night

![The timeline for each camera, with two unusual events marked and a striped block where nothing confirms the cameras were working](images/what-happened.png)

Blue dots are ordinary events and amber diamonds are unusual ones. The stripes are the time when nobody can say whether the cameras were working. Events close together share one line in the list.

## 6. Compare it with the past two weeks

![A bar for each of the past 15 nights, with last night above the usual range](images/comparison.png)

Last night is the blue bar, just above the usual range. Most of the results say "May be incomplete", because part of the night wasn't checked. "More than usual" can still be said, because missing events could only add to the count.

## When a camera goes offline

![Side Path was offline from 01:40, shown as a red block on the timeline](images/offline-timeline.png)

On a different night (`npm run demo -- offline`), Side Path stopped at 01:40 and didn't come back. It recorded nothing after that, which could pass for a quiet night. The page shows the gap in red and doesn't call the night normal.

## Ask Claude

The page covers the same things every day. For anything else, ask Claude through the [MCP server](SETUP.md#claude-desktop).

> **You:** Did the cameras see anyone in the past day?

Claude calls `get_motion_events` with `detection: ["person"]` and `since: "24h"`. This is part of what comes back from the server's made-up cameras, which are a different home from the one above:

```json
{
  "count": 2,
  "events": [
    { "camera": "Front Step", "timeLocal": "Wed 30 Dec 2026 22:39:58 GMT", "ringDetection": { "type": "human", "personDetected": true } },
    { "camera": "Carport", "timeLocal": "Wed 30 Dec 2026 20:10:58 GMT", "ringDetection": { "type": "human", "personDetected": true } }
  ]
}
```

It comes with a note that "human" is Ring's own automatic label, which nobody has checked. Claude can look at a recording if you ask it to, and it's told to say that what it sees is its own reading of a picture.

None of the tools can change a camera's settings, turn it off or delete anything.
