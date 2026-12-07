import React from "react";
import Link from "@docusaurus/Link";
import useIsBrowser from "@docusaurus/useIsBrowser";
import Admonition from "@theme/Admonition";
import CodeBlock from "@theme/CodeBlock";

const INSTALL_SCRIPT =
  "https://github.com/software-mansion/argent-cloud/releases/latest/download/install.sh";

const COMMAND = `curl -fsSL ${INSTALL_SCRIPT} | sh`;

function isSupportedPlatform(): boolean {
  const agent = navigator.userAgent;
  const isMac = /Macintosh|Mac OS X/i.test(agent) && !/iPhone|iPad|iPod/i.test(agent);
  const isLinux = /Linux/i.test(agent) && !/Android/i.test(agent);
  return isMac || isLinux;
}

/* The server renders no warning, so both renders agree during hydration. */
export default function InstallCommand(): React.ReactElement {
  const isBrowser = useIsBrowser();
  const unsupported = isBrowser && !isSupportedPlatform();

  return (
    <>
      {unsupported ? (
        <Admonition type="warning">
          There is no <code>argent-cloud</code> binary for this operating system. Run the command on
          macOS (Apple Silicon) or Linux. See{" "}
          <Link to="/docs/cloud/fundamentals/supported-platforms">Supported platforms</Link>.
        </Admonition>
      ) : null}
      <CodeBlock language="bash">{COMMAND}</CodeBlock>
    </>
  );
}
