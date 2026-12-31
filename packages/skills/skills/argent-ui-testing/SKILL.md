---
name: argent-ui-testing
description: Verify UI flows, diff screenshots, record screen videos, or set runtime permissions. Use when checking visual UI changes, recording clips, or toggling permissions.
---

# UI verification, media, and permissions

Choose the matching reference for the verification task.

## Read the matching reference

- **One-off UI flow verification**: read [Test UI flow](references/test-ui-flow.md) when running manual QA steps, verifying login/navigation, or checking visible UI behavior.
- **Visual regression and screenshot diffs**: read [Screenshot diff](references/screenshot-diff.md) when comparing saved or live screenshots for layout, spacing, color, typography, clipping, or rendering changes.
- **Playback audio**: read [Audio recording](references/audio-recording.md) to record what a local iOS simulator plays or to check for sound.
- **Screen video recording**: read [Screen recording](references/screen-recording.md) when asked to record a video clip of a flow, interaction, or animation on iOS, Android, or macOS.
- **Out-of-band runtime permissions**: read [Settings permissions](references/settings-permissions.md) only when the app's own dialog or toggle cannot change a runtime permission (pre-authorize, deny up front, re-enable after denial, or reset).

## Core rules

1. For reusable regression tests or repeating 3+ interactions, load `argent-create-e2e` before the first action instead of running a one-off check.
2. Call `screenshot` explicitly when verifying visual layout, clipping, colors, or rendering, because `describe` returns only the element tree.
3. Always answer the app's own permission dialog through the UI when possible rather than bypassing it with `settings-permissions`.
