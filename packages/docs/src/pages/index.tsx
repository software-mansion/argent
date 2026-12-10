import clsx from "clsx";
import Head from "@docusaurus/Head";
import Link from "@docusaurus/Link";
import useBaseUrl from "@docusaurus/useBaseUrl";
import { usePluginData } from "@docusaurus/useGlobalData";
import type { PropSidebar } from "@docusaurus/plugin-content-docs";
import { DocsSidebarProvider } from "@docusaurus/plugin-content-docs/client";
import CodeBlock from "@theme/CodeBlock";
import DocRootLayout from "@theme/DocRoot/Layout";
import Heading from "@theme/Heading";
import Layout from "@theme/Layout";
import React from "react";

import styles from "./index.module.css";

const TITLE = "MCP toolkit for iOS simulators and Android emulators";

const DESCRIPTION =
  "Argent by Software Mansion lets AI coding agents control, test, debug, and profile apps on iOS simulators, Android emulators, devices, TVs, and desktop apps.";

const STRUCTURED_DATA = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": "https://swmansion.com/#organization",
      "name": "Software Mansion",
      "url": "https://swmansion.com",
    },
    {
      "@type": "WebSite",
      "name": "Argent documentation",
      "url": "https://docs.swmansion.com/argent/",
      "publisher": { "@id": "https://swmansion.com/#organization" },
    },
    {
      "@type": "SoftwareApplication",
      "name": "Argent",
      "description": DESCRIPTION,
      "applicationCategory": "DeveloperApplication",
      "url": "https://argent.swmansion.com",
      "softwareHelp": "https://docs.swmansion.com/argent/",
      "license": "https://github.com/software-mansion/argent/blob/main/LICENSE.txt",
      "sameAs": [
        "https://github.com/software-mansion/argent",
        "https://www.npmjs.com/package/@swmansion/argent",
      ],
      "author": { "@id": "https://swmansion.com/#organization" },
    },
  ],
};

const CAPABILITIES = [
  {
    to: "/docs/features/interacting-with-apps",
    label: "Interact with apps",
    text: "Tap, swipe, pinch, rotate, type, and press hardware buttons. Use a D-pad on TVs or a mouse and keyboard in desktop apps.",
  },
  {
    to: "/docs/features/e2e",
    label: "Record and replay e2e tests",
    text: "Record a sequence of actions once, then replay it to reproduce a bug or run a smoke test.",
  },
  {
    to: "/docs/features/visual-regression",
    label: "Visual regression testing",
    text: "Compare a screenshot with a stored baseline.",
  },
  {
    to: "/docs/features/profiling",
    label: "Profiling",
    text: "Inspect renders, find CPU hotspots, and diagnose hangs with Hermes, React DevTools, Xcode Instruments, and Perfetto.",
  },
  {
    to: "/docs/features/debugging",
    label: "Debugging",
    text: "Read logs, evaluate JavaScript, and inspect the native view tree and the React component tree.",
  },
  {
    to: "/docs/features/network",
    label: "Network inspection",
    text: "Inspect the native and JavaScript network requests of the app.",
  },
];

const EXAMPLE_PROMPTS = [
  "Boot an iOS simulator and launch my app.",
  "Tap through the sign-up flow and tell me where it breaks.",
  "Take a screenshot of the settings screen.",
  "What can Argent do?",
];

const PLATFORMS = [
  { platform: "iOS", targets: "Simulators and physical iPhones" },
  { platform: "Android", targets: "Emulators (AVDs) and physical devices over adb" },
  { platform: "TV", targets: "Apple TV (tvOS), Android TV / Google TV, Amazon Fire TV (Vega)" },
  { platform: "Desktop and web", targets: "Electron and Chromium apps over CDP" },
  { platform: "Mac apps", targets: "AppKit, SwiftUI, react-native-macos, and Mac Catalyst apps" },
  { platform: "HarmonyOS", targets: "Phones over hdc and DevEco Studio emulator instances" },
];

const LIMITATIONS = [
  "iOS simulators and Apple TV need macOS with Xcode.",
  "Mac apps need macOS 14.4 or later.",
  "Physical iPhones run one app at a time with a subset of the simulator tools. Physical iPads are not supported yet.",
  "HarmonyOS support is experimental and off by default.",
];

const SECTIONS = [
  {
    to: "/docs/fundamentals/getting-started",
    label: "Getting started",
    text: "Install Argent and send the first prompt.",
  },
  {
    to: "/docs/fundamentals/installation",
    label: "Installation",
    text: "Prerequisites, the pnpm command, the manual install, and the team setup.",
  },
  {
    to: "/docs/features/interacting-with-apps",
    label: "Features",
    text: "What the agent can do on each device, with videos.",
  },
  {
    to: "/docs/reference/tools",
    label: "Tools reference",
    text: "Every MCP tool, its parameters, and its limits.",
  },
  {
    to: "/docs/cloud/fundamentals/getting-started",
    label: "Argent Cloud",
    text: "Hosted iOS simulators on dedicated Apple hardware for AI agents and CI pipelines on Linux.",
  },
];

type LinkItem = { to: string; label: string; text: string };

type LandingSidebar = { name: string; items: PropSidebar };

type DocsPageLayoutProps = { title: string; description: string; children: React.ReactNode };

function LinkList({ items }: { items: LinkItem[] }): React.JSX.Element {
  return (
    <ul className={styles.linkList}>
      {items.map((item) => (
        <li key={item.label}>
          <Link to={item.to}>{item.label}</Link>: {item.text}
        </li>
      ))}
    </ul>
  );
}

function StructuredData(): React.JSX.Element {
  return (
    <Head>
      <script type="application/ld+json">{JSON.stringify(STRUCTURED_DATA)}</script>
    </Head>
  );
}

function DocsPageLayout({ title, description, children }: DocsPageLayoutProps): React.JSX.Element {
  const sidebar = usePluginData("argent/landing-sidebar") as LandingSidebar;
  return (
    <Layout title={title} description={description}>
      <DocsSidebarProvider name={sidebar.name} items={sidebar.items}>
        <DocRootLayout>{children}</DocRootLayout>
      </DocsSidebarProvider>
    </Layout>
  );
}

export default function Home(): React.JSX.Element {
  const screenshot = useBaseUrl("/video/ios-android-web.jpg");

  return (
    <DocsPageLayout title={TITLE} description={DESCRIPTION}>
      <StructuredData />
      <article className={clsx("markdown", styles.page)}>
        <Heading as="h1">Argent documentation</Heading>
        <p className={styles.lead}>
          Argent is an agentic toolkit by Software Mansion. It lets AI coding agents control, test,
          debug, and profile apps on iOS simulators, Android emulators, physical devices, TVs, and
          desktop apps. Argent ships as an MCP server, a CLI, and a set of agent skills.
        </p>
        <div className={styles.actions}>
          <Link
            className="button button--primary button--lg"
            to="/docs/fundamentals/getting-started">
            Get started
          </Link>
          <Link
            className="button button--secondary button--lg"
            to="/docs/cloud/fundamentals/getting-started">
            Argent Cloud
          </Link>
        </div>
        <p>
          The Argent MCP server works with Claude Code, Cursor, Codex CLI, and other MCP clients.
          See <Link to="/docs/reference/editors">Supported editors</Link> for the full list.
        </p>

        <figure className={styles.figure}>
          <img
            src={screenshot}
            width={1624}
            height={900}
            alt="An AI agent in a terminal works on one app in a web browser, an iOS simulator, and an Android emulator"
          />
          <figcaption>
            One agent working across an iOS simulator, an Android emulator, and the web build of the
            same app
          </figcaption>
        </figure>

        <Heading as="h2" id="install">
          Install
        </Heading>
        <p>Run the installation wizard from your project root:</p>
        <CodeBlock language="bash">npx @swmansion/argent@latest init</CodeBlock>
        <p>
          The wizard installs <code>@swmansion/argent</code> globally, registers the MCP server in
          your editor, and copies the agent skills into your workspace. Argent needs Node.js 22.18
          or later, except 23.0 to 23.7. See{" "}
          <Link to="/docs/fundamentals/installation">Installation</Link> for the other
          prerequisites.
        </p>

        <Heading as="h2" id="example-prompts">
          Example prompts
        </Heading>
        <p>Open your editor and ask your agent to do something on a device:</p>
        <ul>
          {EXAMPLE_PROMPTS.map((prompt) => (
            <li key={prompt}>“{prompt}”</li>
          ))}
        </ul>

        <Heading as="h2" id="what-argent-does">
          What Argent does
        </Heading>
        <LinkList items={CAPABILITIES} />

        <Heading as="h2" id="supported-platforms">
          Supported platforms
        </Heading>
        <table>
          <thead>
            <tr>
              <th>Platform</th>
              <th>Targets</th>
            </tr>
          </thead>
          <tbody>
            {PLATFORMS.map((row) => (
              <tr key={row.platform}>
                <td>{row.platform}</td>
                <td>{row.targets}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <Heading as="h3" id="limitations">
          Limitations
        </Heading>
        <ul>
          {LIMITATIONS.map((limitation) => (
            <li key={limitation}>{limitation}</li>
          ))}
        </ul>
        <p>
          See <Link to="/docs/fundamentals/supported-platforms">Supported platforms</Link> for the
          interaction model of each target.
        </p>

        <Heading as="h2" id="explore-the-docs">
          Explore the docs
        </Heading>
        <LinkList items={SECTIONS} />
        <p>
          The product website is at{" "}
          <Link to="https://argent.swmansion.com">argent.swmansion.com</Link>.
        </p>
      </article>
    </DocsPageLayout>
  );
}
