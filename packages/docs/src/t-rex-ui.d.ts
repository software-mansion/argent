declare module "@swmansion/t-rex-ui" {
  import type { ReactElement, ReactNode } from "react";

  export function DocItemLayout(props: {
    children: ReactNode;
    showLLMButton?: boolean;
  }): ReactElement;
}
