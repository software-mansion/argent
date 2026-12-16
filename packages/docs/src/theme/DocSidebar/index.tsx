import React from "react";
import DocSidebar from "@theme-original/DocSidebar";
import type DocSidebarType from "@theme/DocSidebar";
import type { WrapperProps } from "@docusaurus/types";
import type { PropSidebarItem } from "@docusaurus/plugin-content-docs";

import SidebarIcon from "@site/src/theme/SidebarIcon";
import useProductSwitcherItem from "@site/src/theme/ProductSwitcher";

import styles from "./styles.module.css";

type Props = WrapperProps<typeof DocSidebarType>;

/*
 * The shared theme (@swmansion/t-rex-ui) renders sidebar items from its own
 * bundle, so swizzling DocSidebarItem has no effect; an item's label is
 * rendered as the link's children, so the icon and the badge have to ride
 * along in there. The product switcher rides along the same way, as an `html`
 * item prepended to the list.
 */
function decoratedLabel(label: string, icon: unknown, badge: unknown): React.ReactNode {
  return (
    <>
      <SidebarIcon name={icon} />
      {label}
      {typeof badge === "string" && <span className={styles.badge}>{badge}</span>}
    </>
  );
}

function withDecorations(items: readonly PropSidebarItem[]): PropSidebarItem[] {
  return items.map((item) => {
    if (item.type === "category") {
      const icon = item.customProps?.icon;
      const label = icon
        ? (decoratedLabel(item.label, icon, undefined) as unknown as string)
        : item.label;
      return { ...item, label, items: withDecorations(item.items) };
    }
    if (item.type !== "link" || !item.customProps) {
      return item;
    }

    const { icon, badge } = item.customProps;
    if (!icon && typeof badge !== "string") {
      return item;
    }
    return {
      ...item,
      label: decoratedLabel(item.label, icon, badge) as unknown as string,
    };
  });
}

export default function DocSidebarWrapper(props: Props): React.ReactElement {
  const productSwitcher = useProductSwitcherItem();
  return <DocSidebar {...props} sidebar={[productSwitcher, ...withDecorations(props.sidebar)]} />;
}
