import React from "react";

import PlaygroundPage from "@site/src/components/CliPlayground/PlaygroundPage";
import Timeline from "@site/src/components/CliPlayground/Timeline";

export default function CliPlaygroundC(): React.ReactElement {
  return (
    <PlaygroundPage
      current="/cli-playground-c"
      title="Session timeline"
      intro="Play a short session of nine commands, or drag the slider to a step. Each step shows the command, its real output, and the screen after it.">
      <Timeline />
    </PlaygroundPage>
  );
}
