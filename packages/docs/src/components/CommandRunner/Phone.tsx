import React from "react";
import clsx from "clsx";
import useBaseUrl from "@docusaurus/useBaseUrl";

import type { Clip, Frame } from "./commands";
import type { Stage } from "./useStage";
import styles from "./styles.module.css";

const FRAMES: Frame[] = ["home", "launch", "tap", "packed", "type", "dark", "url"];

function ClipPlayer({ clip, onEnded }: { clip: Clip; onEnded: () => void }) {
  const base = useBaseUrl("/command-runner/");
  const videoRef = React.useRef<HTMLVideoElement>(null);

  React.useEffect(() => {
    let mounted = true;
    videoRef.current?.play().catch(() => {
      if (mounted) {
        onEnded();
      }
    });
    return () => {
      mounted = false;
    };
  }, [onEnded]);

  return (
    <video
      ref={videoRef}
      className={styles.screenMedia}
      muted
      playsInline
      onEnded={onEnded}
      onError={onEnded}>
      <source src={`${base}${clip}.webm`} type="video/webm" />
      <source src={`${base}${clip}.mp4`} type="video/mp4" onError={onEnded} />
    </video>
  );
}

function Stills({ frame }: { frame: Frame }) {
  const base = useBaseUrl("/command-runner/");
  return FRAMES.map((name) => (
    <img
      key={name}
      className={clsx(styles.screenMedia, name !== frame && styles.hiddenFrame)}
      src={`${base}${name}.webp`}
      alt=""
      width={540}
      height={1174}
      loading="lazy"
    />
  ));
}

export default function Phone({
  stage,
  onClipEnd,
}: {
  stage: Stage;
  onClipEnd: () => void;
}): React.ReactElement {
  return (
    <figure className={styles.phoneFigure}>
      <div className={styles.phone}>
        <div className={styles.screen}>
          <Stills frame={stage.frame} />
          {stage.clip ? (
            <ClipPlayer key={stage.playId} clip={stage.clip} onEnded={onClipEnd} />
          ) : null}
          {stage.shutter ? (
            <span key={stage.playId} className={styles.shutter} aria-hidden="true" />
          ) : null}
        </div>
      </div>
      <figcaption className={styles.phoneCaption}>
        Frames recorded with Argent on an iPhone 17 simulator (iOS 26.4)
      </figcaption>
    </figure>
  );
}
