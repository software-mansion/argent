import React from "react";

import type { Clip, Frame } from "./captures";
import usePrefersReducedMotion from "./usePrefersReducedMotion";

export type Playable = {
  before?: Frame;
  after?: Frame;
  clip?: Clip;
  boxes?: boolean;
  shutter?: boolean;
};

export type Stage = {
  frame: Frame;
  nextFrame: Frame;
  clip: Clip | null;
  playId: number;
  boxes: boolean;
  shutter: boolean;
};

function restingStage(frame: Frame, playId: number, step?: Playable): Stage {
  return {
    frame,
    nextFrame: frame,
    clip: null,
    playId,
    boxes: Boolean(step?.boxes),
    shutter: false,
  };
}

function playingStage(current: Stage, step: Playable, reducedMotion: boolean): Stage {
  const before = step.before ?? current.frame;
  const after = step.after ?? before;
  const clip = reducedMotion ? null : (step.clip ?? null);
  return {
    frame: clip ? before : after,
    nextFrame: after,
    clip,
    playId: current.playId + 1,
    boxes: Boolean(step.boxes),
    shutter: Boolean(step.shutter) && !reducedMotion,
  };
}

export default function useStage(initial: Frame) {
  const reducedMotion = usePrefersReducedMotion();
  const [stage, setStage] = React.useState<Stage>(() => restingStage(initial, 0));

  const rest = React.useCallback((frame: Frame, step?: Playable) => {
    setStage((current) => restingStage(frame, current.playId + 1, step));
  }, []);

  const play = React.useCallback(
    (step: Playable) => {
      setStage((current) => playingStage(current, step, reducedMotion));
    },
    [reducedMotion]
  );

  const finishClip = React.useCallback(() => {
    setStage((current) => ({ ...current, frame: current.nextFrame, clip: null }));
  }, []);

  return { stage, rest, play, finishClip, reducedMotion };
}
