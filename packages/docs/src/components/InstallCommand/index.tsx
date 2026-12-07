import React from "react";
import Link from "@docusaurus/Link";
import useIsBrowser from "@docusaurus/useIsBrowser";
import Admonition from "@theme/Admonition";
import CodeBlock from "@theme/CodeBlock";
import TabItem from "@theme/TabItem";
import Tabs from "@theme/Tabs";

type Platform = "macos" | "linux";

const RELEASES = "https://github.com/software-mansion/sim-remote-releases/releases/latest/download";

const TARGET = "~/.local/bin/argent-cloud";

const DOWNLOAD = `${TARGET}.download`;

function installCommand(assetUrl: string): string {
  return `curl -fL --create-dirs -o ${DOWNLOAD} ${assetUrl} && chmod +x ${DOWNLOAD} && mv ${DOWNLOAD} ${TARGET}`;
}

const COMMANDS: Record<Platform, string> = {
  macos: installCommand(`${RELEASES}/sim-remote-aarch64-apple-darwin`),
  linux: installCommand(`"${RELEASES}/sim-remote-$(uname -m)-unknown-linux-gnu"`),
};

/*
 * Reads the platform from the browser. Windows, Android, iOS and the rest have no
 * argent-cloud binary, so they get a warning above the tabs instead of a guess.
 */
function detectPlatform(): Platform | "unsupported" {
  const agent = navigator.userAgent;
  if (/Macintosh|Mac OS X/i.test(agent) && !/iPhone|iPad|iPod/i.test(agent)) {
    return "macos";
  }
  if (/Linux/i.test(agent) && !/Android/i.test(agent)) {
    return "linux";
  }
  return "unsupported";
}

/*
 * The install command for the platform of the reader. The server renders the
 * macOS tab, and the browser switches to the detected platform after
 * hydration. The reader can still pick the other tab by hand.
 */
export default function InstallCommand(): React.ReactElement {
  /* False on the server and during hydration, so both renders agree. */
  const isBrowser = useIsBrowser();
  const detected = isBrowser ? detectPlatform() : "macos";
  const value: Platform = detected === "unsupported" ? "macos" : detected;

  /* The key remounts the tabs so the detected platform becomes the default. */
  return (
    <>
      {detected === "unsupported" ? (
        <Admonition type="warning">
          There is no <code>argent-cloud</code> binary for this operating system. Run the commands
          on macOS (Apple Silicon) or Linux. See{" "}
          <Link to="/docs/cloud/fundamentals/supported-platforms">Supported platforms</Link>.
        </Admonition>
      ) : null}
      <Tabs key={value} groupId="platform" defaultValue={value}>
        <TabItem value="macos" label="macOS (Apple Silicon)">
          <CodeBlock language="bash">{COMMANDS.macos}</CodeBlock>
        </TabItem>
        <TabItem value="linux" label="Linux (x86_64 or arm64)">
          <CodeBlock language="bash">{COMMANDS.linux}</CodeBlock>
        </TabItem>
      </Tabs>
    </>
  );
}
