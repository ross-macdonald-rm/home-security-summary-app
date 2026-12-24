# Contributing

Ideas, bug reports and changes are welcome. You're also free to copy the project and take it your own way.

## 🐛 Report a problem

Open an issue. Say what you did, what you expected and what happened, with your macOS and Node versions.

**Issues are public.** Leave out pictures from your cameras, camera names, addresses, phone numbers, sign-in tokens, and any private link to your reports. If you've found a security problem, don't put the details in an issue: open one that only asks for a private way to send them.

## 🔧 Make a change

You need [Node 24](https://nodejs.org). You don't need a Ring account: the tests and the demo use invented cameras.

1. Fork the repository and make a branch.
2. Install and try it:

   ```bash
   npm ci
   npm run build
   npm run demo
   ```

3. Make your change, with a test if it changes how something works.
4. Check it:

   ```bash
   npm run check
   ```

5. Open a pull request that says what changed and why. The same checks run there.

For anything large, open an issue first, so we can agree on it before you spend the time.

## 📏 What to keep to

- **It stays read-only.** Nothing may change a camera, light, siren or alarm. A test checks this.
- **It doesn't identify anyone.** No face or number plate recognition.
- **It's honest about gaps.** If a camera was offline or not checked, the page says so.
- **Only invented homes** in examples, tests and pictures.
- **Changes to the page follow [DESIGN.md](DESIGN.md).** Its checklist has to pass.

[Architecture](docs/ARCHITECTURE.md) explains how the parts fit together, and the [threat model](docs/THREAT_MODEL.md) explains what it protects.
