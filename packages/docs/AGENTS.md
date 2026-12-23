# Docs site

Docusaurus site for docs.swmansion.com/argent. Content lives in `docs/`, grouped into
`fundamentals/`, `features/`, `integrations/`, and `reference/` (each with a
`_category_.json` for label and position).

- `features/` is a **conceptual overview**: what the agent can do and why it matters, in
  a few sentences per section, with videos. No tool tables, parameter names, enum values,
  or selector rules. End each page with a link to the tools reference.
- `reference/` holds the **hard technical details**: tool names, parameters, values,
  limits, and exact behavior.
- `integrations/` holds one short page per third-party device cloud or hub. Each page links
  to the Appium page for the limits they all share.

## Products

The site documents more than one product. `products.js` lists them, and the sidebar
switcher at the top of the docs sidebar (`src/theme/ProductSwitcher/`) shows them in that
order.

- **Argent** is the `default` product. Its pages live at the root of `docs/` and
  its URLs at `/docs/...`.
- **Argent Cloud** lives in `docs/cloud/` with URLs at `/docs/cloud/...`.

Every product is its own docs plugin instance with the same options and the same
`sidebars.js`. Every product has `fundamentals/` and `reference/`. The middle section depends
on the product: `features/` for a product with many capabilities, `guides/` for a product with
one capability and several user tasks. `docusaurus.config.js` builds the instances from
`products.js`, so a product folder holds content only.

Argent Cloud uses `fundamentals/`, `guides/`, `integrations/`, and `reference/`:

- `guides/` holds one page per user task on a hosted simulator, with the commands to run.
  No exhaustive option tables; those stay in `reference/`.
- `integrations/` holds one page per external tool that mixes the concept with the exact
  options of that tool: `argent.mdx` first, then `test-frameworks/` and `ci-providers/`, each
  with its available pages before the planned ones. A moved page needs a redirect in
  `docusaurus.config.js`. A planned page is short, with `badge: Soon` in `sidebar_custom_props`
  and an `<IntegrationVote>` link to its GitHub issue with the `cloud-integration-vote` label.

Argent Cloud pages use the terms in `docs/cloud/reference/glossary.mdx`. When a change adds
a term or changes its meaning, update the glossary in the same pull request. Do not use these
words in Argent Cloud prose:

| Avoid                                  | Use instead                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| machine                                | Simulator host for the hosted macOS computer, session for one of its four parts. Keep "machine" only in CLI literals (`list-machines`, `<MACHINE_ID>`, and CLI output) and viewer UI labels |
| Mac, dedicated Mac, host, host machine | Dedicated simulator host where a page introduces it, simulator host after that                                                                                                              |
| runner, for the simulator host         | Simulator host. "Runner" means a test runner or a GitHub Actions runner                                                                                                                     |
| slot                                   | session                                                                                                                                                                                     |
| lease                                  | hold, reserve, or release a session. Keep "lease" only in viewer UI labels                                                                                                                  |
| session, for the CLI login             | login                                                                                                                                                                                       |
| local machine                          | your computer                                                                                                                                                                               |

To add a product:

1. Add an entry to `products.js` with an `id`, a `label`, a `dir` under `docs/`, and a
   `routeBasePath` under `docs/`. The shared theme treats a route as documentation only
   when it starts with `/docs`, and its llms.txt plugin only walks `docs/`.
2. Create the folder with at least `fundamentals/` and `reference/` categories, plus
   `features/` or `guides/`, and at least one page in each.

Links between pages are absolute from the site root: `/docs/...` for the toolkit and
`/docs/cloud/...` for Argent Cloud.

## Which toolkit pages to update

- MCP tools, CLI, config keys, or E2E test files: Update the matching page in
  `docs/reference/`. If the user-facing capability changes, also update `docs/features/`.
- Install, platforms, editor setup, or telemetry: Update `docs/fundamentals/`.
- New capability: Add a `docs/features/` page and a `docs/reference/` entry.

## Writing style

All prose in `docs/` is written in **Simplified Technical English (ASD-STE100)**:

- One idea per sentence. Keep descriptive sentences under 25 words, instructions under 20.
- Active voice, simple present tense. "Argent records the requests," not "the requests are
  recorded."
- One term for one concept, reused everywhere. Do not vary the wording for style.
- The record and replay feature is "Argent E2E". Use that name where the text names the feature,
  for example in a page title or a link to `/docs/features/e2e`. Call one test an "E2E test".
  Do not write "e2e test" in lowercase in prose. Commands, tool names, and paths keep their
  lowercase spelling (`argent e2e run`, `e2e-execute`, `.argent/e2e/`).
- No contractions, idioms, metaphors, or humor. No implied subjects: Name the actor in every
  sentence (for example, "Argent removes …" or "The agent reads …").
- Instructions are imperatives: "Run the app again after the agent connects."
- Put parallel items in a list or a table instead of a sentence with subordinate clauses.
- When "for example" introduces a word or phrase at the end of a sentence, set off the
  example with an em dash or parentheses. When it introduces an independent clause, use a
  semicolon or start a new sentence. In both cases, put a comma after "for example."

`docs/features/network.mdx` is the reference for the target style.

## Verify claims

Check every factual claim against the code or the repository before writing it. Do not cite
the check in the prose.

## Adding a page

Every doc page needs front matter with a **Lucide sidebar icon**:

```yaml
---
sidebar_position: 3
sidebar_label: Tools
title: Argent MCP tools reference
description: Every Argent MCP tool, its parameters, and its limits.
sidebar_custom_props:
  icon: wrench
---
# Tools reference
```

Search engines show `title` and `description`, so write them for a reader who has not opened the
docs yet:

- `title` names the product and the task, for example "Run Maestro flows on Argent Cloud iOS
  simulators". The site adds ` | Argent docs`.
- `description` summarizes the page in one or two sentences of about 110 to 160 characters.
- Start every page with a `# H1` under the front matter. The "Copy page" button floats beside
  it, and the Markdown copy of the page starts with it. When `title` is longer, the H1 keeps
  the short heading on the page.

**Register the icon name in `src/theme/SidebarIcon/index.tsx`.** Import the component from
`lucide-react` and add it to the `ICONS` map under its kebab-case name. Icons
are imported one by one on purpose so the bundle only carries the ones the sidebar uses. An
unregistered name renders nothing, silently, with no build error.

When inserting a page in the middle of a section, bump the `sidebar_position` of the pages
that follow it.

## Open Graph images

`plugins/og-image/` renders one social card per page in the `postBuild` step and rewrites the
`og:image` and `twitter:image` tags of every built HTML file to point at it. The cards land in
`build/img/og/` and are named after the route.

The card is `static/img/og-background.png` with a frosted glass panel in the middle, the white
Argent logo centered on the panel, and the page title centered underneath. The title comes from
the `<title>` of the built page, with the site title suffix (` | Argent docs`, from `title` in
`docusaurus.config.js`) removed. The root page gets the logo alone.

Satori lays out the logo and the title and embeds every glyph as a path. resvg rasterizes the
result. The font is vendored in `scripts/og-assets/`, so the cards do not depend on the fonts
installed on the machine. Layout, colors, and blur live as constants at the top of
`plugins/og-image/index.js`.

## Checks

Run `bunx docusaurus build` in `packages/docs/` after editing docs. It fails on broken internal links, which is
the main thing to catch after moving or renaming a page (also update any `/docs/...` links
that pointed at the old path).

Run `bun run format` and `bun run lint` from the repo root after editing docs or `src/`.
Prettier and ESLint both run from the root. The root `.prettierrc` and `.prettierignore` cover
this site together with the packages. The root `eslint.config.mjs` lints `packages/docs/` with
the same type-aware rules as the packages plus the React hooks rules for `src/`. The root lint
needs the dependencies of this package installed (`bun install` in this directory) because
`tsconfig.json` extends `@docusaurus/tsconfig`.

The `Docs build` workflow runs `typecheck` and `build` on every pull request that touches
`packages/docs/`. The `Format` and `Lint` workflows run the root Prettier and ESLint, which
include this package.
