import React from "react";

import PlaygroundPage from "@site/src/components/CliPlayground/PlaygroundPage";
import TryIt from "@site/src/components/CliPlayground/TryIt";

export default function CliPlaygroundA(): React.ReactElement {
  return (
    <PlaygroundPage
      current="/cli-playground-a"
      title="Try a command"
      intro="Select a command and run it. The phone shows what the command did on a real iOS simulator, and the terminal shows the real output.">
      <TryIt />
    </PlaygroundPage>
  );
}
