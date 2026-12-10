import React from "react";
import clsx from "clsx";
import useBaseUrl from "@docusaurus/useBaseUrl";

import { ELEMENT_BOXES, type Clip, type ElementBox, type Frame } from "./captures";
import type { Stage } from "./useStage";
import styles from "./styles.module.css";

const FRAMES: Frame[] = ["home", "launch", "tap", "pack", "back", "type", "dark", "url"];

function useAssetBase(): string {
  return useBaseUrl("/cli-playground/");
}

function ClipPlayer({ clip, onEnded }: { clip: Clip; onEnded: () => void }) {
  const base = useAssetBase();
  return (
    <video
      className={styles.screenMedia}
      autoPlay
      muted
      playsInline
      onEnded={onEnded}
      onError={onEnded}>
      <source src={`${base}${clip}.webm`} type="video/webm" />
      <source src={`${base}${clip}.mp4`} type="video/mp4" onError={onEnded} />
    </video>
  );
}

function boxStyle(box: ElementBox, index: number): React.CSSProperties {
  return {
    "left": `${box.x * 100}%`,
    "top": `${box.y * 100}%`,
    "width": `${box.w * 100}%`,
    "height": `${box.h * 100}%`,
    "--i": index,
  } as React.CSSProperties;
}

type HighlightProps = {
  highlight?: string | null;
  onHighlight?: (label: string | null) => void;
};

function ElementOverlay({ highlight, onHighlight }: HighlightProps) {
  return (
    <div className={styles.boxes} aria-hidden="true" onMouseLeave={() => onHighlight?.(null)}>
      {ELEMENT_BOXES.map((box, index) => (
        <span
          key={`${box.label}-${box.y}`}
          className={clsx(styles.box, box.label === highlight && styles.boxActive)}
          style={boxStyle(box, index)}
          onMouseEnter={() => onHighlight?.(box.label)}>
          {box.label === highlight ? (
            <span className={styles.boxLabel}>
              {box.role} “{box.label}”
            </span>
          ) : null}
        </span>
      ))}
    </div>
  );
}

function Stills({ frame }: { frame: Frame }) {
  const base = useAssetBase();
  return FRAMES.map((name) => (
    <img
      key={name}
      className={clsx(styles.screenMedia, name !== frame && styles.hiddenFrame)}
      src={`${base}${name}.webp`}
      alt=""
      width={540}
      height={1174}
    />
  ));
}

type PhoneProps = HighlightProps & {
  stage: Stage;
  onClipEnd: () => void;
  note?: React.ReactNode;
  className?: string;
};

export default function Phone({
  stage,
  onClipEnd,
  note,
  highlight,
  onHighlight,
  className,
}: PhoneProps): React.ReactElement {
  const showBoxes = stage.boxes && stage.clip === null;
  return (
    <figure className={clsx(styles.phoneFigure, className)}>
      <div className={styles.phone}>
        <div className={styles.screen}>
          <Stills frame={stage.frame} />
          {stage.clip ? (
            <ClipPlayer key={stage.playId} clip={stage.clip} onEnded={onClipEnd} />
          ) : null}
          {showBoxes ? (
            <ElementOverlay key={stage.playId} highlight={highlight} onHighlight={onHighlight} />
          ) : null}
          {stage.shutter ? (
            <span key={stage.playId} className={styles.shutter} aria-hidden="true" />
          ) : null}
          {note ? <div className={styles.screenNote}>{note}</div> : null}
        </div>
      </div>
      <figcaption className={styles.phoneCaption}>
        Frames recorded with Argent on an iPhone 17 simulator (iOS 26.4)
      </figcaption>
    </figure>
  );
}
