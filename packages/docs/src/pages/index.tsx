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

import PromptList from "@site/src/components/PromptList";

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
    text: "Tap, swipe, pinch, rotate, type, and press hardware buttons to check that a change works. On TVs, use the arrow buttons of the remote. In desktop apps, use a mouse and keyboard.",
  },
  {
    to: "/docs/features/debugging",
    label: "Debugging",
    text: "Read logs, run JavaScript in the app, and inspect the native view tree and the React component tree.",
  },
  {
    to: "/docs/features/network",
    label: "Network inspection",
    text: "See the network requests that the app sends from native code and from JavaScript.",
  },
  {
    to: "/docs/features/profiling",
    label: "Profiling",
    text: "Find components that render too often, functions that use the CPU, UI hangs, and memory leaks.",
  },
  {
    to: "/docs/features/e2e",
    label: "Record and replay end-to-end tests",
    text: "Record a sequence of actions once, then replay it to reproduce a bug or check the main flows again.",
  },
  {
    to: "/docs/features/visual-regression",
    label: "Visual regression testing",
    text: "Compare a screenshot with a stored baseline to find unwanted changes in the look of the app.",
  },
];

const EXAMPLE_PROMPTS = [
  "Boot an iOS simulator and launch my app.",
  "Tap through the sign-up flow and tell me where it breaks.",
  "Find out why the feed screen is slow.",
  "What can Argent do?",
];

const PLATFORMS = [
  { platform: "iOS", targets: "Simulators and physical iPhones" },
  { platform: "Android", targets: "Emulators and physical devices" },
  {
    platform: "TV",
    targets: "Apple TV simulators, Android TV and Google TV, and Vega Virtual Devices for Fire TV",
  },
  {
    platform: "Desktop and web",
    targets: "Electron apps, and web apps in Chrome or other Chromium browsers",
  },
  { platform: "Mac apps", targets: "AppKit, SwiftUI, react-native-macos, and Mac Catalyst apps" },
  { platform: "HarmonyOS", targets: "Phones and DevEco Studio emulators" },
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
    text: "Prerequisites, package runners, and install types.",
  },
  {
    to: "/docs/features/interacting-with-apps",
    label: "Features",
    text: "What the agent can do on each device, with videos.",
  },
  {
    to: "/docs/reference/tools",
    label: "Tools reference",
    text: "Every Argent tool, its parameters, and its limits.",
  },
  {
    to: "/docs/cloud/fundamentals/getting-started",
    label: "Argent Cloud",
    text: "Hosted iOS simulators on dedicated Apple hardware for AI agents and for automated test runs on Linux.",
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
          Argent is an agent-optimized toolset for verifying, inspecting, and diagnosing mobile,
          web, and desktop apps. It gives your coding agent fingers to tap through the app and
          efficient tools to inspect and profile it. Use it to check if a change works or to track
          down a bug, with faster actions and less context spent along the way.
        </p>
        <p>
          Argent works across mobile, web, desktop, and TV (
          <Link to="/docs/fundamentals/supported-platforms">see supported platforms</Link>). It
          supports native apps and frameworks like React Native, Expo, and Flutter. Connect it to
          agents like Claude Code, Codex, and Cursor via{" "}
          <Link to="/docs/fundamentals/mcp-server">MCP</Link> or CLI. See{" "}
          <Link to="/docs/reference/editors">Supported editors</Link> for the full list.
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
        <p>
          Argent needs Node.js 22.18 or later, except 23.0 to 23.7. See{" "}
          <Link to="/docs/fundamentals/installation">Installation</Link> for the other
          prerequisites.
        </p>

        <Heading as="h3" id="mcp-installation">
          MCP installation <span className="recommended-badge">Recommended</span>
        </Heading>
        <p>
          Run the installation wizard in any folder. To set up one project only, or if you use VS
          Code, run the wizard in the folder of that project:
        </p>
        <CodeBlock language="bash">npx argent@latest init</CodeBlock>
        <p>
          The wizard installs the <code>argent</code> command, registers the Argent MCP server in
          your editor, and copies the agent skills. MCP (Model Context Protocol) is the standard
          that coding agents use to call external tools. With this setup, the agent sees every
          Argent tool and gets guidance on when to use each one. Choose this setup for any editor
          that supports MCP.
        </p>

        <Heading as="h3" id="cli-installation">
          CLI installation
        </Heading>
        <p>Install the Argent command-line tool (CLI) globally:</p>
        <CodeBlock language="bash">npm install -g @swmansion/argent</CodeBlock>
        <p>
          Tell your agent to use the <code>argent</code> command. The agent runs{" "}
          <code>argent tools</code> to list the tools and <code>argent run &lt;tool&gt;</code> to
          call one. This setup does not register an MCP server or install skills. Choose it for an
          agent that runs shell commands but does not support MCP, or to call Argent from your own
          scripts. See the <Link to="/docs/reference/cli">CLI reference</Link>.
        </p>

        <Heading as="h2" id="try-it-out">
          Try it out
        </Heading>
        <p>Ask your agent to do something on a device:</p>
        <PromptList>
          <ul>
            {EXAMPLE_PROMPTS.map((prompt) => (
              <li key={prompt}>{prompt}</li>
            ))}
          </ul>
        </PromptList>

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
          requirements and the limits of each platform.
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
