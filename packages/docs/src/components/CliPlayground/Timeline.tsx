import React from "react";
import clsx from "clsx";
import { Pause, Play } from "lucide-react";

import { commandById, type Command } from "./captures";
import Phone from "./Phone";
import { TerminalCommand, TerminalFile, TerminalOutput, TerminalShell } from "./Terminal";
import useStage from "./useStage";
import styles from "./styles.module.css";

const SESSION: Command[] = [
  "launch",
  "describe",
  "tap",
  "pack",
  "back",
  "type",
  "dark",
  "screenshot",
  "url",
].map(commandById);

const STILL_STEP_MS = 1600;

function sessionLabel(command: Command): string {
  if (!command.file) {
    return command.command;
  }
  const firstStep = command.file.yaml.split("\n")[1].replace(/^\s*-\s*/, "");
  return `${command.command}  # ${firstStep}`;
}

function Transcript({ current, onSelect }: { current: number; onSelect: (index: number) => void }) {
  return (
    <ol className={styles.transcript}>
      {SESSION.map((command, index) => (
        <li key={command.id}>
          <button
            type="button"
            className={clsx(
              styles.transcriptRow,
              index === current && styles.transcriptRowActive,
              index < current && styles.transcriptRowDone
            )}
            aria-current={index === current ? "step" : undefined}
            onClick={() => onSelect(index)}>
            <span className={styles.transcriptTitle}>{command.title}</span>
            <code className={styles.transcriptCommand}>{sessionLabel(command)}</code>
          </button>
        </li>
      ))}
    </ol>
  );
}

function Scrubber({
  current,
  playing,
  onScrub,
  onTogglePlay,
}: {
  current: number;
  playing: boolean;
  onScrub: (index: number) => void;
  onTogglePlay: () => void;
}) {
  const Icon = playing ? Pause : Play;
  return (
    <div className={styles.scrubber}>
      <button
        type="button"
        className={styles.iconButton}
        aria-label={playing ? "Pause the session" : "Play the session"}
        onClick={onTogglePlay}>
        <Icon size={16} aria-hidden="true" />
      </button>
      <input
        className={styles.range}
        type="range"
        min={0}
        max={SESSION.length - 1}
        step={1}
        value={current}
        aria-label="Session step"
        aria-valuetext={SESSION[current].title}
        onChange={(event) => onScrub(Number(event.target.value))}
      />
      <span className={styles.scrubberCount}>
        {current + 1} / {SESSION.length}
      </span>
    </div>
  );
}

function useStillStepTimer(active: boolean, onDone: () => void) {
  React.useEffect(() => {
    if (!active) {
      return undefined;
    }
    const timer = window.setTimeout(onDone, STILL_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [active, onDone]);
}

export default function Timeline(): React.ReactElement {
  const [current, setCurrent] = React.useState(0);
  const [playing, setPlaying] = React.useState(false);
  const [highlight, setHighlight] = React.useState<string | null>(null);
  const { stage, rest, play, finishClip } = useStage(SESSION[0].before ?? "home");

  const command = SESSION[current];
  const isLast = current === SESSION.length - 1;

  const advance = React.useCallback(() => {
    if (isLast) {
      setPlaying(false);
      return;
    }
    const next = current + 1;
    setCurrent(next);
    play(SESSION[next]);
  }, [current, isLast, play]);

  function handleClipEnd() {
    finishClip();
    if (playing) {
      advance();
    }
  }

  useStillStepTimer(playing && stage.clip === null, advance);

  function scrubTo(index: number) {
    setPlaying(false);
    setCurrent(index);
    rest(SESSION[index].after ?? stage.frame, SESSION[index]);
  }

  function togglePlay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    const start = isLast ? 0 : current;
    setCurrent(start);
    setPlaying(true);
    play(SESSION[start]);
  }

  return (
    <div className={styles.timeline}>
      <Scrubber current={current} playing={playing} onScrub={scrubTo} onTogglePlay={togglePlay} />
      <div className={styles.playground}>
        <div className={styles.controls}>
          <Transcript current={current} onSelect={scrubTo} />
          <TerminalShell>
            {command.file ? <TerminalFile file={command.file} /> : null}
            <TerminalCommand command={command.command} />
            <TerminalOutput
              text={command.output}
              runId={stage.playId}
              highlight={highlight}
              onHighlight={setHighlight}
            />
          </TerminalShell>
        </div>
        <Phone
          stage={stage}
          onClipEnd={handleClipEnd}
          highlight={highlight}
          onHighlight={setHighlight}
        />
      </div>
    </div>
  );
}
