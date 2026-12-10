import React from "react";
import { DocItemLayout } from "@swmansion/t-rex-ui";
import MDXContent from "@theme/MDXContent";
import type LayoutType from "@theme/DocItem/Layout";
import type { WrapperProps } from "@docusaurus/types";

import CopyPage from "@site/src/components/CopyPage";

type Props = WrapperProps<typeof LayoutType>;

/*
 * The shared theme's own copy button fetches `<permalink>.md`. With trailing-slash
 * permalinks that URL is a 404, while the llms plugin writes `<permalink without slash>.md`.
 */
export default function DocItemLayoutWrapper({ children }: Props): React.ReactElement {
  return (
    <DocItemLayout showLLMButton={false}>
      <CopyPage />
      <MDXContent>{children}</MDXContent>
    </DocItemLayout>
  );
}
