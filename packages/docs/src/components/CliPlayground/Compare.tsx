import React from "react";
import clsx from "clsx";
import { Ban, ChevronRight } from "lucide-react";

import { GOALS, type Goal, type Step } from "./comparisons";
import Phone from "./Phone";
import { TerminalCommand, TerminalFile, TerminalOutput, TerminalShell } from "./Terminal";
import useStage from "./useStage";
import styles from "./styles.module.css";

type Mode = "argent" | "bare";

const MODES: { id: Mode; label: string }[] = [
  { id: "argent", label: "With Argent" },
  { id: "bare", label: "Bare agent with simctl" },
];

function stepsOf(goal: Goal, mode: Mode): Step[] {
  return mode === "argent" ? goal.argent : goal.bare;
}

function GoalPicker({ goal, onSelect }: { goal: Goal; onSelect: (goal: Goal) => void }) {
  return (
    <div className={styles.chips} role="group" aria-label="Goals">
      {GOALS.map((item) => (
        <button
          key={item.id}
          type="button"
          className={styles.chip}
          aria-pressed={item.id === goal.id}
          onClick={() => onSelect(item)}>
          {item.title}
        </button>
      ))}
    </div>
  );
}

function ModeToggle({ mode, onSelect }: { mode: Mode; onSelect: (mode: Mode) => void }) {
  return (
    <div className={styles.segmented} role="group" aria-label="Agent setup">
      {MODES.map((item) => (
        <button
          key={item.id}
          type="button"
          className={styles.segment}
          aria-pressed={item.id === mode}
          onClick={() => onSelect(item.id)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

function StepRow({
  step,
  index,
  active,
  onSelect,
}: {
  step: Step;
  index: number;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        className={clsx(styles.stepRow, active && styles.stepRowActive)}
        aria-current={active ? "step" : undefined}
        onClick={onSelect}>
        <span className={styles.stepNumber}>{index + 1}</span>
        <span className={styles.stepBody}>
          {step.command ? <code className={styles.stepCommand}>{step.command}</code> : null}
          <span className={clsx(styles.stepNote, step.gap && styles.stepGap)}>
            {step.gap ? <Ban size={13} aria-hidden="true" /> : null}
            {step.note}
          </span>
        </span>
      </button>
    </li>
  );
}

function StepDetail({
  step,
  runId,
  highlight,
  onHighlight,
}: {
  step: Step;
  runId: number;
  highlight: string | null;
  onHighlight: (label: string | null) => void;
}) {
  if (!step.command) {
    return <p className={styles.outputHint}>No command. The agent looks at the last screenshot.</p>;
  }
  return (
    <TerminalShell>
      {step.file ? <TerminalFile file={step.file} /> : null}
      <TerminalCommand command={step.command} />
      {step.output ? (
        <TerminalOutput
          text={step.output}
          runId={runId}
          highlight={highlight}
          onHighlight={onHighlight}
        />
      ) : null}
    </TerminalShell>
  );
}

function Summary({ goal }: { goal: Goal }) {
  return (
    <dl className={styles.summary}>
      <div>
        <dt>With Argent</dt>
        <dd>{goal.argentSummary}</dd>
      </div>
      <div>
        <dt>Bare agent</dt>
        <dd>{goal.bareSummary}</dd>
      </div>
    </dl>
  );
}

export default function Compare(): React.ReactElement {
  const [goal, setGoal] = React.useState<Goal>(GOALS[0]);
  const [mode, setMode] = React.useState<Mode>("argent");
  const [index, setIndex] = React.useState(0);
  const [highlight, setHighlight] = React.useState<string | null>(null);
  const { stage, play, finishClip } = useStage(GOALS[0].argent[0].before ?? "launch");

  const steps = stepsOf(goal, mode);
  const step = steps[index];
  const hasNext = index < steps.length - 1;

  function show(nextGoal: Goal, nextMode: Mode, nextIndex: number) {
    setGoal(nextGoal);
    setMode(nextMode);
    setIndex(nextIndex);
    play(stepsOf(nextGoal, nextMode)[nextIndex]);
  }

  return (
    <div className={styles.compare}>
      <GoalPicker goal={goal} onSelect={(item) => show(item, mode, 0)} />
      <div className={styles.playground}>
        <div className={styles.controls}>
          <ModeToggle mode={mode} onSelect={(item) => show(goal, item, 0)} />
          <ol className={styles.steps}>
            {steps.map((item, itemIndex) => (
              <StepRow
                key={`${goal.id}-${mode}-${itemIndex}`}
                step={item}
                index={itemIndex}
                active={itemIndex === index}
                onSelect={() => show(goal, mode, itemIndex)}
              />
            ))}
          </ol>
          <button
            type="button"
            className={styles.runButton}
            disabled={!hasNext}
            onClick={() => show(goal, mode, index + 1)}>
            Next step
            <ChevronRight size={14} aria-hidden="true" />
          </button>
          <StepDetail
            step={step}
            runId={stage.playId}
            highlight={highlight}
            onHighlight={setHighlight}
          />
          <Summary goal={goal} />
        </div>
        <Phone
          stage={stage}
          onClipEnd={finishClip}
          note={step.gap ? "simctl cannot tap or type" : undefined}
          highlight={highlight}
          onHighlight={setHighlight}
        />
      </div>
    </div>
  );
}
