import React from "react";
import { Play, RotateCcw } from "lucide-react";

import { COMMANDS, type Command } from "./commands";
import Phone from "./Phone";
import { TerminalCommand, TerminalFile, TerminalOutput } from "./Terminal";
import useStage from "./useStage";
import styles from "./styles.module.css";

function CommandPicker({
  selectedId,
  onSelect,
}: {
  selectedId: string;
  onSelect: (command: Command) => void;
}) {
  return (
    <div className={styles.chips} role="group" aria-label="Commands">
      {COMMANDS.map((command) => (
        <button
          key={command.id}
          type="button"
          className={styles.chip}
          aria-pressed={command.id === selectedId}
          onClick={() => onSelect(command)}>
          {command.title}
        </button>
      ))}
    </div>
  );
}

function runLabel(hasRun: boolean, running: boolean): string {
  if (running) {
    return "Running";
  }
  return hasRun ? "Run again" : "Run";
}

function RunButton({
  hasRun,
  running,
  onClick,
}: {
  hasRun: boolean;
  running: boolean;
  onClick: () => void;
}) {
  const Icon = hasRun ? RotateCcw : Play;
  return (
    <button type="button" className={styles.runButton} onClick={onClick}>
      <Icon size={14} aria-hidden="true" />
      {runLabel(hasRun, running)}
    </button>
  );
}

export default function CommandRunner(): React.ReactElement {
  const [selected, setSelected] = React.useState<Command>(COMMANDS[0]);
  const [hasRun, setHasRun] = React.useState(false);
  const { stage, rest, play, finishClip } = useStage(COMMANDS[0].before ?? "home");

  function select(command: Command) {
    setSelected(command);
    setHasRun(false);
    rest(command.before ?? stage.frame);
  }

  function run() {
    setHasRun(true);
    play(selected);
  }

  return (
    <div className={styles.runner}>
      <div className={styles.layout}>
        <div className={styles.controls}>
          <CommandPicker selectedId={selected.id} onSelect={select} />
          <div className={styles.terminal}>
            {selected.file ? <TerminalFile file={selected.file} /> : null}
            <div className={styles.commandRow}>
              <TerminalCommand command={selected.command} />
              <RunButton hasRun={hasRun} running={stage.clip !== null} onClick={run} />
            </div>
            <div aria-live="polite">
              {hasRun ? (
                <TerminalOutput key={stage.playId} text={selected.output} />
              ) : (
                <p className={styles.outputHint}>Run a command to see its recorded output.</p>
              )}
            </div>
          </div>
        </div>
        <Phone stage={stage} onClipEnd={finishClip} />
      </div>
    </div>
  );
}
