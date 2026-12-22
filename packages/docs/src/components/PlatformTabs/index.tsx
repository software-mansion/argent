import React from "react";
import clsx from "clsx";
import Tabs, { type Props as TabsProps } from "@theme/Tabs";

import styles from "./styles.module.css";

type Props = {
  /* One `<TabItem value="ios">` and one `<TabItem value="android">`. */
  children: TabsProps["children"];
};

/*
 * A pill switch for the steps that differ between iOS and Android. It shares
 * the "platform" group with the other platform tabs, so one choice switches
 * every block on the site.
 */
export default function PlatformTabs({ children }: Props): React.ReactElement {
  return (
    <Tabs
      groupId="platform"
      className={styles.switch}
      values={[
        {
          value: "ios",
          label: "iOS simulators",
          attributes: { className: clsx(styles.option, styles.ios) },
        },
        {
          value: "android",
          label: "Android emulators",
          attributes: { className: clsx(styles.option, styles.android) },
        },
      ]}>
      {children}
    </Tabs>
  );
}
