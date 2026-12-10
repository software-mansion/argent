import MDXComponents from "@theme-original/MDXComponents";

import { Card, Cards } from "@site/src/components/Cards";
import E2EPlayground from "@site/src/components/E2EPlayground";
import ElementTreeExplorer from "@site/src/components/ElementTreeExplorer";
import InstallCommand from "@site/src/components/InstallCommand";
import Prompt from "@site/src/components/Prompt";
import PromptList from "@site/src/components/PromptList";
import Video from "@site/src/components/Video";

// Registered here so .mdx pages can use them without an import line.
export default {
  ...MDXComponents,
  Card,
  Cards,
  E2EPlayground,
  ElementTreeExplorer,
  InstallCommand,
  Prompt,
  PromptList,
  Video,
};
