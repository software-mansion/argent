[![Argent: npx @swmansion/argent@latest init](assets/banner.png)](https://argent.swmansion.com)

<p align="center"><b>English</b> | <a href="README.ja.md">日本語</a> | <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://glama.ai/mcp/servers/software-mansion/argent"><img alt="software-mansion/argent MCP server" src="https://glama.ai/mcp/servers/software-mansion/argent/badges/score.svg" /></a></p>

[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-1?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-1&n=1)
[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-2?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-2&n=1)
[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-3?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-3&n=1)

**[Argent](https://argent.swmansion.com) gives your coding agent hands, eyes, and a debugger for your app.** It uses the app on an iOS simulator, Android emulator, or real device, sees what’s on screen, and looks inside: logs, network requests, component trees, and CPU profiles. That lets it find why something breaks, fix the code, and confirm the fix on the device.

Argent works with React Native, Expo, Flutter, and native apps on iOS, Android, HarmonyOS, Apple TV, Android TV, and Fire TV. It also supports Electron, Chromium, and native Mac apps.

```bash
npx @swmansion/argent@latest init  # pnpm: pnpm dlx @swmansion/argent@latest init
```

![Argent in action](assets/showcase.gif)

## What it does

- **Interaction:** Tap, swipe, pinch, rotate, type, and press hardware buttons. Use a D-pad on TVs or a mouse and keyboard in desktop apps.
- **End-to-end testing:** Record a sequence of actions once, then replay it deterministically to reproduce a bug or run a smoke test.
- **Visual regression:** Compare a screenshot with a stored baseline using OCR- and font-aware checks.
- **Profiling:** Inspect renders, find CPU hotspots, and diagnose hangs with Hermes, React DevTools, Xcode Instruments, and Perfetto.
- **Debugging:** Read logs, evaluate JavaScript, and inspect native and React component trees. Inspect native network traffic. For JavaScript requests, inspect calls made through `XMLHttpRequest` (including Axios) or `fetch` (including Expo’s implementation).
- **React Native:** Build, launch, and iterate on your app without extra setup.

For a list of tools, ask your agent: “What can Argent do?”

## Use it from any agent

Your agent can use Argent through the MCP server, the CLI, or the skills. The `init` command sets it up for Claude Code, Codex, Cursor, and [other editors](https://docs.swmansion.com/argent/docs/reference/editors/).

## Documentation

[Installation](https://docs.swmansion.com/argent/docs/fundamentals/installation/) · [Platforms](https://docs.swmansion.com/argent/docs/fundamentals/supported-platforms/) · [CLI](https://docs.swmansion.com/argent/docs/reference/cli/) · [Editors](https://docs.swmansion.com/argent/docs/reference/editors/)

## Privacy

Telemetry is enabled by default. To turn it off, run `argent telemetry disable`. See the [Privacy Notice](Telemetry.md).

## License

Argent uses a mixed licensing model. **Source code** is released under the [Apache License 2.0](LICENSE.txt). **Proprietary binaries** (the per-platform `bin/<platform>/simulator-server` and `bin/darwin/ax-service` executables and the `.dylib` files in `native-devtools-ios`) are the intellectual property of Software Mansion S.A. and are licensed solely for use within this project. Decompiling, reverse-engineering, or redistributing them without explicit written permission is prohibited. By using Argent, you acknowledge and agree to this structure. See [the license](LICENSE.txt) for full details.

## Argent is created by Software Mansion

Founded in 2012, [Software Mansion](https://swmansion.com) is a software agency with experience in building web and mobile apps. We are core React Native contributors and experts in dealing with all kinds of React Native issues. We can help you build your next dream product. [Hire us.](https://swmansion.com/contact/projects?utm_source=argent&utm_medium=readme)

[![Software Mansion](https://logo.swmansion.com/logo?color=white&variant=desktop&width=150&tag=argent-github "Software Mansion")](https://swmansion.com)
