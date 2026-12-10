import React from "react";

import Compare from "@site/src/components/CliPlayground/Compare";
import PlaygroundPage from "@site/src/components/CliPlayground/PlaygroundPage";

export default function CliPlaygroundB(): React.ReactElement {
  return (
    <PlaygroundPage
      current="/cli-playground-b"
      title="Argent and a bare agent"
      intro="Select a goal. Compare the Argent command with the steps that an agent without Argent does with xcrun simctl on the same simulator.">
      <Compare />
    </PlaygroundPage>
  );
}
