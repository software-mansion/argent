# Network checks

Use a network check when a request is part of the expected behavior. On iOS simulators, Android, native Mac apps, and Chromium, record capture in the test so every replay starts its own capture window. Vega can show JavaScript network logs for inspection and has no `await-network-request` support.

After launch and the first-screen check, record the capture start, triggering action, request wait, and capture stop in that order. Send the tool steps as YAML through `e2e-add-step`. On Android, keep the capture window short because capture can slow the app.

For JS capture, record another `network-capture-start` after a reload or relaunch and before the next action whose traffic you check. The new window covers requests only after capture is armed.

```yaml
- tool: network-capture-start
  args: { bundleId: com.example.notes }
- tap: { id: sync-button }
- tool: await-network-request
  args: { bundleId: com.example.notes, method: POST, url: /v1/sync, status: 200 }
- tool: network-capture-stop
  args: { bundleId: com.example.notes }
```

Use a normal wait for a request the app must send. Use `absent: true` to fail on a matching request during a bounded observation window. For both, open the window before the action whose traffic matters. Use `{{secret:NAME}}` in URL, header, or body criteria that need a credential. Use the `await-network-request` schema for matcher options.

Check that capture armed the layer that sees the expected request. If capture cannot see requests, use the [network setup for the target](../../argent-metro-debugger/SKILL.md#inspect-network-requests). Use the recorded wait as the verdict. A listing can pass with an empty log. If a failed replay skipped the capture stop, stop the capture before retrying. When repairing an incomplete capture window, restore the starting state and record the triggering action within the new window. A recorded `bundleId` stays as written, so use a platform-specific test if the app IDs differ.
