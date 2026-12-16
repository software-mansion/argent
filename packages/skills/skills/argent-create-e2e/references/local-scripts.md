# Local scripts

Use scripts for requested setup, cleanup, or checks. Record and replay them on the computer running the tool-server, without `argent link` or `ARGENT_TOOLS_URL`.

Call `e2e-add-script` to record a standalone script step. Pass the recording's device when the script needs the device environment. Use `shutdown: true` for cleanup. Review what the script changed before continuing.

```yaml
- script: { path: ../../scripts/seed-order.mjs, timeout: 60000 }
- assert: { output: order.id, exists: true }
```

The saved step's `path` resolves from the YAML file that contains it. Match the filename's case. Use `.mjs` or `.js` for JavaScript, or `.mts` or `.ts` for TypeScript. Prefer `.mjs` or `.mts` for a new script whose module type should be explicit. `timeout` is in milliseconds and defaults to `30000`. The host caps it at `scripts.maxTimeoutMs`, which defaults to `300000`.

Use TypeScript syntax that Node can strip. Avoid enums, runtime namespaces, parameter properties, and `tsconfig.json` aliases. Include extensions on relative imports and use `import type` for types.

Ordinary [test vars](e2e-yaml.md#vars) appear in `process.env`. Set the step's `env` map to override values or explicitly pass a secret var. Quote values as strings and keep credentials as placeholders. Scripts with a bound device can read `ARGENT_DEVICE_ID`, `ARGENT_DEVICE_PLATFORM`, and `ARGENT_DEVICE_KIND`. An Argent device ID is not always an ID that native device tools accept.

A script can write JSON to the shared global `output` (`globalThis.output`), for example `output.order = { id: "order-7" }`. Assign to individual keys to keep earlier values. Reassigning `globalThis.output` replaces the entire object. Check `e2e-add-script.outputJson` before relying on a value. Reference it as `"{{output:order.id}}"`. A `run:` fragment shares output. A separate `tool: e2e-execute` run takes explicit inputs through vars.

If setup may leave no order to delete, call `e2e-add-script` with `shutdown: true` and `"when": "{ output: order.id, exists: true }"` after the setup set it. On replay, the guard runs the script only when the output exists:

```yaml
- when: { output: order.id, exists: true }
  steps:
    - script: { path: ../../scripts/delete-order.mjs }
```
