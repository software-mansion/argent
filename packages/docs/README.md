# Argent documentation

[docs.swmansion.com/argent](https://docs.swmansion.com/argent/) hosts the Argent documentation. The site uses [Docusaurus](https://docusaurus.io/) and Software Mansion’s shared docs theme, [@swmansion/t-rex-ui](https://www.npmjs.com/package/@swmansion/t-rex-ui).

The product landing page is at [argent.swmansion.com](https://argent.swmansion.com). The root of the docs site (`src/pages/index.tsx`) is a short overview that links to the main sections.

## Development

The docs site is a standalone project in `packages/docs`. It has its own lockfile and sits outside the root `packages/*` workspace glob. Install the site’s dependencies before running `bun run lint` from the repository root. The shared ESLint configuration (`eslint.config.mjs`) needs them to load the site’s `tsconfig.json` for type-aware linting.

```bash
cd packages/docs
bun install
bun run start    # dev server on http://localhost:3000/argent/
bun run build    # production build into packages/docs/build
bun run serve    # serve the production build
```

## Layout

| Path              | Contents                                                              |
| ----------------- | --------------------------------------------------------------------- |
| `products.js`     | Product list, with one docs instance and sidebar per product          |
| `docs/`           | Argent pages (MDX), grouped into sidebar categories                   |
| `docs/cloud/`     | Argent Cloud pages in the same layout, available at `/docs/cloud/`    |
| `src/pages/`      | The root route, which redirects into the docs                         |
| `src/css/`        | Argent color palette, typography, and theme overrides                 |
| `src/components/` | Components used from MDX, registered in `src/theme/MDXComponents.tsx` |
| `static/img/`     | Logos, favicon, and other static assets                               |
| `static/video/`   | Encoded screen recordings. See [Videos](#videos)                      |

The colors in `src/css/colors.css` come from the Argent brand palette used on
[argent.swmansion.com](https://argent.swmansion.com).

## Videos

Record in the simulator or with QuickTime. Use `scripts/encode-video.sh` to create an MP4 for the web and a poster frame in `static/video/`:

```bash
bun run encode:video -- ~/Desktop/tap-flow.mov
```

Do not commit a GIF. A ten-second capture can be about 30 times larger as a GIF than as an H.264 video.

Embed the result with the `<Video>` component, which is global in MDX and needs
no import:

```mdx
<Video src="/video/tap-flow.mp4" portrait caption="Tapping through the sign-in flow" />
```

| Prop               | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `src`              | Site-relative path to the MP4                                                     |
| `portrait`         | Caps the height at 480px, for simulator and emulator captures                     |
| `poster`           | Poster frame; defaults to the sibling `.jpg` the encode script writes             |
| `caption`          | Optional caption rendered below the clip                                          |
| `width` / `height` | Intrinsic dimensions in pixels. Set both to reserve space before the video loads. |

The player loads the clip and poster when it nears the viewport. Clips loop without sound and pause when the player leaves that area. Readers who request reduced motion see a paused player with playback controls.

Once `static/video/` grows past a few tens of megabytes, move the files behind a
CDN and pass absolute URLs to `src` to keep large files out of the Git history.
