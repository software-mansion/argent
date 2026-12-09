import React from "react";
import Link from "@docusaurus/Link";
import useIsBrowser from "@docusaurus/useIsBrowser";
import Admonition from "@theme/Admonition";
import CodeBlock from "@theme/CodeBlock";
import TabItem from "@theme/TabItem";
import Tabs from "@theme/Tabs";

const NPM = "npm install -g argent-cloud";

const SCRIPT =
  "curl -fsSL https://github.com/software-mansion/argent-cloud/releases/latest/download/install.sh | sh";

/*
 * Tells whether the browser runs on a platform with an argent-cloud binary.
 * Windows, Android, iOS and the rest have none, so they get a warning above the tabs.
 */
function isSupported(): boolean {
  const agent = navigator.userAgent;
  if (/Macintosh|Mac OS X/i.test(agent) && !/iPhone|iPad|iPod/i.test(agent)) {
    return true;
  }
  return /Linux/i.test(agent) && !/Android/i.test(agent);
}

/*
 * The install commands: npm first, the install script for computers without
 * Node.js and for CI. Both commands work on every supported platform.
 */
export default function InstallCommand(): React.ReactElement {
  /* False on the server and during hydration, so both renders show no warning. */
  const isBrowser = useIsBrowser();
  const supported = isBrowser ? isSupported() : true;

  return (
    <>
      {supported ? null : (
        <Admonition type="warning">
          There is no <code>argent-cloud</code> binary for this operating system. Run the commands
          on macOS (Apple Silicon) or Linux. On Windows, run them in WSL. See{" "}
          <Link to="/docs/cloud/fundamentals/supported-platforms">Supported platforms</Link>.
        </Admonition>
      )}
      <Tabs groupId="argent-cloud-install" defaultValue="npm">
        <TabItem value="npm" label="npm">
          <CodeBlock language="bash">{NPM}</CodeBlock>
        </TabItem>
        <TabItem value="script" label="Install script">
          <CodeBlock language="bash">{SCRIPT}</CodeBlock>
        </TabItem>
      </Tabs>
    </>
  );
}
