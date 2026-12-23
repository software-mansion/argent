# Visual checks

Record a `snapshot:` once the expected screen is visible and stable. Use `snapshot: settings` for the whole screen. To compare one component, set `cropOn` to its selector.

```yaml
- snapshot: { name: price-card, cropOn: { id: price-card }, maxMismatch: 0.2 }
```

`maxMismatch` is the allowed percentage of different pixels. It defaults to 0.5%. The recorder writes a baseline when it saves the step. Confirm the write and inspect the image. Replay fails for a missing baseline, excessive mismatch, or a changed `cropOn` size.

Baselines live in `__baselines__/<test>/` beside the YAML, such as `.argent/e2e/__baselines__/checkout/`. Set `e2e.baselinesDirectory` relative to the project root. If it is `visuals`, `.argent/e2e/cart/checkout.yaml` uses `visuals/cart/checkout/`. A baseline key includes the platform, capture size, and any `cropOn` selector.

Pin `--platform` and `--device` for a visual run on iOS, Android, or Vega. For Chromium, use `--platform chromium` and omit `--device` to boot the declared app. An Electron app sets the window size. Keep it reproducible in CI because the captured window's pixel size determines the baseline key. A browser booted with `browser` sizes its window from `--window-size=<w>,<h>` in `electronArgs`; the capture is the page area, shorter than that window by the browser's toolbar, times the display's scale factor unless it is headless. Boot it with the same arguments on every run and record the size of a real screenshot. For a Mac app, use `--platform macos` with a consistent window size in points.

`argent e2e run <test> --output <dir>` exports failed snapshot images and available screenshots of failed or errored steps (`step-<n>-screen.png`) in a per-test folder under `<dir>/`. Use `--update-baselines` only to seed an image from a known-good state or to capture an intentional change. Inspect every changed image and leave baseline commits to the user. Investigate an unexpected mismatch before updating a baseline. An update does not count as a verification pass.
