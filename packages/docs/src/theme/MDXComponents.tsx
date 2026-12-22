import MDXComponents from "@theme-original/MDXComponents";

import { Card, Cards } from "@site/src/components/Cards";
import CommandRunner from "@site/src/components/CommandRunner";
import E2EPlayground from "@site/src/components/E2EPlayground";
import ElementTreeExplorer from "@site/src/components/ElementTreeExplorer";
import InstallBuilder from "@site/src/components/InstallBuilder";
import InstallCommand from "@site/src/components/InstallCommand";
import IntegrationVote from "@site/src/components/IntegrationVote";
import PlatformTabs from "@site/src/components/PlatformTabs";
import Prompt from "@site/src/components/Prompt";
import PromptList from "@site/src/components/PromptList";
import Video from "@site/src/components/Video";

// Registered here so .mdx pages can use them without an import line.
export default {
  ...MDXComponents,
  Card,
  Cards,
  CommandRunner,
  E2EPlayground,
  ElementTreeExplorer,
  InstallBuilder,
  InstallCommand,
  IntegrationVote,
  PlatformTabs,
  Prompt,
  PromptList,
  Video,
};
