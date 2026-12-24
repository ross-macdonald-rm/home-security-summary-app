# UK CCTV and data protection

Practical notes based on the ICO's guidance for [people using domestic CCTV](https://ico.org.uk/for-the-public/domestic-cctv-systems/), read in December 2026. This is not legal advice.

## Does the law apply to you?

If your cameras only see your own home and garden, data protection law does not apply. **If they record beyond your boundary, such as a neighbour's property, a shared drive or the pavement, it does**, and you are responsible for what they record. Analysing footage, as this agent does, is also a use of that data.

## What you should do

| Duty | What helps |
|---|---|
| Have a clear reason, and record no more than you need | Write the reason down. Use Ring's **privacy zones** to block neighbours' windows and gardens. |
| Consider whether you need sound | Audio is more intrusive than video. It can be turned off in the Ring app. The agent never uses it. |
| Tell people | Put up a sign. Tell neighbours what you record and why. |
| Keep it secure | Two-factor sign-in on Ring, FileVault on this Mac, no shared macOS account |
| Do not keep it longer than needed | The agent deletes images after 7 days and events after 90. **Ring keeps its own recordings:** set that period in the Ring app. |
| Answer access requests within one calendar month | `npm run agent -- export <from> <to> <folder>`, and download the video in the Ring app. Hide other people before handing anything over. |
| Consider objections and deletion requests | `npm run agent -- erase <from> <to> [camera]`, and delete the video in the Ring app |

If you keep something for the police or an insurer, export it before it is deleted automatically.

## Sending images to a cloud AI

This shares pictures of neighbours, visitors and children with another company, possibly outside the UK. It is off by default. Before turning it on, ask whether you need it, consider a local model instead, read the provider's terms on storage and training, and mention it in what you tell your neighbours.

## Choices made in this software

- No facial recognition, no number plate reading, no profiles of individuals. Image analysis is told not to describe identity, appearance or intent, and anything that looks like a number plate is removed from its text.
- Similar people or vehicles are never treated as the same one.
- Scores describe activity, not people. A person should look at the recording before anything is done about it.
- Alerts go to you only. The agent never contacts neighbours, police or anyone else.
