import React from "react";
import Link from "@docusaurus/Link";
import useIsBrowser from "@docusaurus/useIsBrowser";
import Admonition from "@theme/Admonition";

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
 * Warns above the install commands on platforms without an argent-cloud binary.
 * The page passes the commands as children so its Markdown copy keeps them.
 */
export default function InstallCommand({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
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
      {children}
    </>
  );
}
