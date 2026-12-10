import React from "react";
import { Play, RotateCcw } from "lucide-react";

import { COMMANDS, type Command } from "./captures";
import Phone from "./Phone";
import { TerminalCommand, TerminalFile, TerminalOutput, TerminalShell } from "./Terminal";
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
    <button type="button" className={styles.runButton} disabled={running} onClick={onClick}>
      <Icon size={14} aria-hidden="true" />
      {running ? "Running" : hasRun ? "Run again" : "Run"}
    </button>
  );
}

export default function TryIt(): React.ReactElement {
  const [selected, setSelected] = React.useState<Command>(COMMANDS[0]);
  const [hasRun, setHasRun] = React.useState(false);
  const [highlight, setHighlight] = React.useState<string | null>(null);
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
    <div className={styles.playground}>
      <div className={styles.controls}>
        <CommandPicker selectedId={selected.id} onSelect={select} />
        <TerminalShell>
          {selected.file ? <TerminalFile file={selected.file} /> : null}
          <div className={styles.commandRow}>
            <TerminalCommand command={selected.command} />
            <RunButton hasRun={hasRun} running={stage.clip !== null} onClick={run} />
          </div>
          {hasRun ? (
            <TerminalOutput
              text={selected.output}
              runId={stage.playId}
              highlight={highlight}
              onHighlight={setHighlight}
            />
          ) : (
            <p className={styles.outputHint}>Run the command to see the real output.</p>
          )}
        </TerminalShell>
      </div>
      <Phone
        stage={stage}
        onClipEnd={finishClip}
        highlight={highlight}
        onHighlight={setHighlight}
      />
    </div>
  );
}
