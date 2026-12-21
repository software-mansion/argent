# Multi-device tests

Use one test for a flow that spans devices, such as a message one chat user sends and another receives. The test names its devices in `devices:` and runs each device's steps in `device:` blocks, one block at a time, in file order.

```yaml
version: 3
devices:
  DEVICE_A: { platform: ios }
  DEVICE_B: { platform: android }
steps:
  - device: DEVICE_A
    steps:
      - launch: com.example.chat
      - type: { into: { id: message }, text: Hello }
      - tap: { id: send }
  - device: DEVICE_B
    steps:
      - launch: com.example.chat
      - await: { visible: { text: Hello }, timeout: 10000 }
  - device: DEVICE_A
    steps:
      - await: { visible: { text: Read }, timeout: 10000 }
shutdown:
  - device: DEVICE_B
    steps:
      - tap: { id: sign-out }
```

## File rules

- Needs `version: 3`. Declare two or more names, each after the device's role in the test. Each name takes the fields of `requires` (`{}` accepts any device). Omit top-level `requires`.
- Put `device:` blocks only at the top level of `steps:` and `shutdown:`. A block can hold `when:` blocks. A `when:` block cannot hold a device block. A name can have several blocks.
- Put every step that acts on a device in a block. Only `echo`, `wait`, `script`, output checks, and tools that take no device can stay outside. A tool that acts on several devices, such as `stop-all-simulator-servers`, needs a block or its own `devices` argument.
- Inside a block, steps act on that block's device: a `platform` guard tests it, a `run:` fragment runs on it, and a `script` gets it in `ARGENT_DEVICE_*`. A fragment cannot declare `devices:`.
- On the device that waits for another device's change, use `await` with a `timeout`.
- Give each device its own snapshot names, for example with the device name as a prefix. Baseline keys do not include the device, so two devices with the same platform and capture size collide, and the second capture fails.

## Record

1. Call `e2e-start-recording` with `device_map` in place of `udid`. The recording holds every device and writes `devices:` with each one's platform and runtime kind.

   ```json
   {
     "name": "chat",
     "project_root": "/Users/dev/Chat",
     "device_map": { "DEVICE_A": "DEVICE_A_ID", "DEVICE_B": "DEVICE_B_ID" }
   }
   ```

2. Send each `e2e-add-step` with the `udid` of the device it acts on, in the order the test runs. A step for the device of the last block joins that block. Any other step starts a new block, and the answer says so: `Recorded step 1 of device block 2 (DEVICE_B), a new device block.` After `DEVICE_A` sends, check on `DEVICE_B`:

   ```json
   {
     "name": "chat",
     "project_root": "/Users/dev/Chat",
     "udid": "DEVICE_B_ID",
     "step": "await: { visible: { text: Hello }, timeout: 10000 }"
   }
   ```

   - `e2e-add-echo` and `e2e-add-script` save into the block of their `udid`. Without `udid` they save outside the blocks, so the next step starts a new block.
   - A `when` tag opens blocks inside the device's block, and on echo and script it needs `udid`. A `platform` guard for a platform the device is not is refused.
   - `shutdown: true` builds the `shutdown:` blocks the same way.

3. Call `e2e-finish-recording` once. It releases every device.

## Replay

Bind every name to a device. `device` and `--device <id>` do not apply to a multi-device test. With `e2e-execute`:

```json
{
  "name": "chat",
  "project_root": "/Users/dev/Chat",
  "device_map": { "DEVICE_A": "DEVICE_A_ID", "DEVICE_B": "DEVICE_B_ID" }
}
```

From a terminal:

```bash
argent e2e run chat --device DEVICE_A=DEVICE_A_ID --device DEVICE_B=DEVICE_B_ID
```

For a name you leave out, Argent starts the app of a Chromium or Mac `launch` that opens the name's first block. Otherwise it picks a free booted device that meets the name's requirements, in `devices:` order, and never a physical iPhone. When no free device matches, the run fails with `FLOW_REQUIREMENTS_UNMET`. A run with a session gets `DEVICE_IN_USE` instead when another session holds the only match. A directory run skips such a test.

The report maps each name to its device in `devices`, and each step of a block names its device in `device`. `argent e2e list --json` shows each test's `devices`.
