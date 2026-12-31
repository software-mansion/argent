# Check playback

Local iOS simulators only.

1. Call `audio-record-start` with `udid`. Recording has begun when it returns, so the app can launch or restart afterwards. Pass `bundleId` only to leave out other apps.
2. Trigger playback. Wait for completion in the UI when possible.
3. Always call `audio-record-stop` in the same session, also after a failed action or the time limit (default 30 seconds). The file expires five minutes after the limit.
4. Read `warning` first. It says when the recording may be incomplete.
5. Use `sounds` to check when each sound starts and stops. A gesture falls at its `timestampMs` minus the `startedAtEpochMs` of the start call. After a pause, the last `endMs` must be before `durationMs`.
6. In a saved test, set `expectSound: true` to fail on silence, or `false` to fail on any sound. A click counts as sound.

Use `audio-input` for microphone injection.
