import React from "react";

import type { Clip, Command, Frame } from "./commands";
import usePrefersReducedMotion from "./usePrefersReducedMotion";

export type Stage = {
  frame: Frame;
  nextFrame: Frame;
  clip: Clip | null;
  playId: number;
  shutter: boolean;
};

function restingStage(frame: Frame, playId: number): Stage {
  return { frame, nextFrame: frame, clip: null, playId, shutter: false };
}

function playingStage(current: Stage, command: Command, reducedMotion: boolean): Stage {
  const before = command.before ?? current.frame;
  const after = command.after ?? before;
  const clip = reducedMotion ? null : (command.clip ?? null);
  return {
    frame: clip ? before : after,
    nextFrame: after,
    clip,
    playId: current.playId + 1,
    shutter: Boolean(command.shutter) && !reducedMotion,
  };
}

export default function useStage(initial: Frame) {
  const reducedMotion = usePrefersReducedMotion();
  const [stage, setStage] = React.useState<Stage>(() => restingStage(initial, 0));

  const rest = React.useCallback((frame: Frame) => {
    setStage((current) => restingStage(frame, current.playId + 1));
  }, []);

  const play = React.useCallback(
    (command: Command) => {
      setStage((current) => playingStage(current, command, reducedMotion));
    },
    [reducedMotion]
  );

  const finishClip = React.useCallback(() => {
    setStage((current) => ({ ...current, frame: current.nextFrame, clip: null }));
  }, []);

  return { stage, rest, play, finishClip };
}
