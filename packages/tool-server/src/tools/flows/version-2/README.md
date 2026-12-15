# E2E runner for version 1 and 2 files

`e2e-execute` sends an e2e test file older than `version: 3` to this runner when the run's
device is an iOS simulator (see the check in `../flow-run.ts`). The files here are main's
files at `b426ddc35`, unchanged except for import paths, the refusal of a fragment that
needs version 3, `type: { clear: true }`, which no older file could hold, and the `url` of a
`launch` step, which `runLaunch` passes to `restart-app` and which resolves only in the entry
the device reads. A `launch` URL works in every file version, so without it an old e2e test
would start its app with no link. Other old e2e tests run as main's runner at that commit
ran them. That runner already reads both version 1 and version 2:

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
