## 1. Setup Steps

1. **Find a booted simulator.** Use `list-devices`. Filter for entries with `platform: "ios"` and skip `kind: "device"` (a physical iPhone): booted simulators are listed first. Through MCP, simulators that are shut down follow the JSON object, one line each, with the udid second. If no fitting simulator is booted, call `boot-device` with `udid: <chosen UDID>`. If the only fitting one has `claim: "another session"`, follow `list-devices` before booting another.
2. **No connect step.** Interaction tools (`gesture-tap`, `describe`, `screenshot`, …) auto-start the simulator server on first use.

## 2. Notes

- If you delegate simulator tasks to sub-agents, make sure they have MCP permissions.
