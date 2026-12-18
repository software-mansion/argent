# E2E runner for version 1 and 2 files

On iOS simulators, `e2e-execute` uses this runner for version 1 and 2 E2E tests.
See the version check in `../flow-run.ts`.

The runner preserves the behavior of `main` at `b426ddc35`. Apart from import paths,
the runner has three changes.

- Reject fragments that require version 3.
- Support `type: { clear: true }`.
- Resolve `launch` URLs only for the selected platform and pass them to `restart-app`.
  Launch URLs work in every file version.

Use this command to compare the runner with the original.

```sh
git show b426ddc35:packages/tool-server/src/tools/flows/flow-run.ts |
  diff - packages/tool-server/src/tools/flows/version-2/flow-run.ts
```

- Do not change these files. Fixes go to the current runner in `..`.
- These files also import code outside this folder. Before you change how such code behaves,
  copy main's version of it into this folder, so that old e2e tests do not change.
- To remove versions 1 and 2, delete this folder and `test/flows/version-2/`. Then remove
  what refers to them:
  - the check in `../flow-run.ts`;
  - `isBeforeVersion3` and the runner from before version 3 in the comment on
    `FLOW_FILE_VERSION`, in `../flow-utils.ts`, and the `isBeforeVersion3` cases in
    `test/flows/flow-file-version.test.ts`;
  - the version 1 and 2 cases and the mocks of this folder in
    `test/flows/flow-file-version-run.test.ts`;
  - the test comments that explain a `version: 3`
    (`git grep -n '// Version 3' -- packages/tool-server/test`);
  - the skipped folder in `scripts/extract-tools.mjs` and its test;
  - the entry for this folder in `knip.jsonc`;
  - the version 1 points: `../flow-legacy-points.ts`, `legacyPoints` in `../flow-run.ts`,
    and the native-space branches that `inCoordinateSpace` selects
    (`git grep -n -i 'a version 1 ' -- packages/tool-server/src`);
  - the older-format upgrade guidance under "Repair or update an existing test" in
    `packages/docs/docs/reference/e2e-yaml.mdx` and in the E2E skill's
    `references/reliability-and-recovery.md`.
