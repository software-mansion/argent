---
description: Handling missing Argent in this repo
alwaysApply: true
---

Check once per session (do not re-probe): if `argent` MCP tools are available, ignore this rule.
If unavailable (and `command -v argent` fails), treat absence as expected—do not retry or call `argent`. Tell the user once to run `npx @swmansion/argent@latest init -y` and ask whether to continue without it.
