import React from "react";
import {
  ArrowLeftRight,
  AudioLines,
  BookA,
  Bot,
  Bug,
  Download,
  FileCode,
  FlaskConical,
  Gauge,
  Images,
  KeyRound,
  Layers,
  LifeBuoy,
  Monitor,
  MousePointerClick,
  Network,
  Plug,
  Repeat2,
  Rocket,
  Route,
  ScrollText,
  Server,
  Settings2,
  ShieldCheck,
  Smartphone,
  SquareTerminal,
  SwatchBook,
  Terminal,
  TestTubeDiagonal,
  Timer,
  Video,
  Workflow,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import {
  Android,
  Appium,
  Argent,
  Bitrise,
  Buildkite,
  CircleCI,
  Detox,
  E2e,
  Expo,
  GitHub,
  GitLab,
  Jenkins,
  Maestro,
  Patrol,
  SauceLabs,
  Xcode,
  type BrandIcon,
} from "./brands";
import styles from "./styles.module.css";

/*
 * Explicit map so the bundle pulls only these icons from lucide.
 * Keys come from a page's `sidebar_custom_props: { icon: "rocket" }`. The
 * Card component reads the same map, so a card and the sidebar entry of the
 * page it links to share one icon. The `brand-*` keys are the marks of the
 * external tools on the integration pages, drawn in `./brands.tsx`.
 */
export const ICONS: Record<string, LucideIcon | BrandIcon> = {
  "arrow-left-right": ArrowLeftRight,
  "audio-lines": AudioLines,
  "book-a": BookA,
  "bot": Bot,
  "bug": Bug,
  "download": Download,
  "file-code": FileCode,
  "flask-conical": FlaskConical,
  "gauge": Gauge,
  "images": Images,
  "key-round": KeyRound,
  "layers": Layers,
  "life-buoy": LifeBuoy,
  "monitor": Monitor,
  "mouse-pointer-click": MousePointerClick,
  "network": Network,
  "plug": Plug,
  "repeat-2": Repeat2,
  "rocket": Rocket,
  "route": Route,
  "scroll-text": ScrollText,
  "server": Server,
  "settings-2": Settings2,
  "shield-check": ShieldCheck,
  "smartphone": Smartphone,
  "square-terminal": SquareTerminal,
  "swatch-book": SwatchBook,
  "terminal": Terminal,
  "test-tube-diagonal": TestTubeDiagonal,
  "timer": Timer,
  "video": Video,
  "workflow": Workflow,
  "wrench": Wrench,
  "brand-android": Android,
  "brand-appium": Appium,
  "brand-argent": Argent,
  "brand-bitrise": Bitrise,
  "brand-buildkite": Buildkite,
  "brand-circleci": CircleCI,
  "brand-detox": Detox,
  "brand-e2e": E2e,
  "brand-expo": Expo,
  "brand-github": GitHub,
  "brand-gitlab": GitLab,
  "brand-jenkins": Jenkins,
  "brand-maestro": Maestro,
  "brand-patrol": Patrol,
  "brand-sauce-labs": SauceLabs,
  "brand-xcode": Xcode,
};

type Props = {
  name?: unknown;
};

export default function SidebarIcon({ name }: Props): React.ReactElement | null {
  if (typeof name !== "string") {
    return null;
  }

  const Icon = ICONS[name];
  if (!Icon) {
    return null;
  }

  return <Icon className={styles.icon} size={16} strokeWidth={2} aria-hidden="true" />;
}
