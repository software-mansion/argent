import React from "react";
import clsx from "clsx";
import { ChevronLeft, ChevronRight, CircleCheck, CircleX, RotateCcw } from "lucide-react";

import capture from "./capture/capture.json";
import {
  type CapturedElement,
  type MatchPreview,
  type StepSelector,
  findSelector,
  previewMatch,
} from "./match";
import styles from "./styles.module.css";

type CapturedStep = {
  line: string;
  kind: string;
  status: string;
  target?: string;
  reason?: string;
  warning?: string;
  durationMs: number;
  screen: string;
  screenWhen: string;
  elements: CapturedElement[];
};

type Capture = {
  e2eTest: string;
  argent: string;
  device: string;
  runtime: string;
  screenSize: { width: number; height: number };
  steps: CapturedStep[];
};

type Props = {
  children?: React.ReactNode;
};

type Tab = "steps" | "yaml";

const CAPTURE = capture as Capture;
const STEPS = CAPTURE.steps;
const SCREEN_ASPECT = `${CAPTURE.screenSize.width} / ${CAPTURE.screenSize.height}`;

function screenUrl(file: string): string {
  return (require(`./capture/${file}`) as { default: string }).default;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function screenCaption(step: CapturedStep): string {
  if (step.screenWhen === "before") {
    return step.kind === "type" ? "The screen before Argent typed" : "The screen before the tap";
  }
  return step.kind === "launch" ? "The screen after the launch" : "The screen when the step ended";
}

function LineCode({
  step,
  selector,
  value,
  editable,
  label,
  onEdit,
}: {
  step: CapturedStep;
  selector: StepSelector | undefined;
  value: string | undefined;
  editable: boolean;
  label: string;
  onEdit: (value: string) => void;
}): React.ReactElement {
  if (!selector) {
    return <code className={styles.code}>{step.line}</code>;
  }
  const shownValue = value ?? selector.value;
  const edited = shownValue !== selector.value;
  return (
    <code className={styles.code}>
      {selector.before}
      {editable ? (
        <input
          className={clsx(styles.input, edited && styles.inputEdited)}
          value={shownValue}
          spellCheck={false}
          autoComplete="off"
          aria-label={label}
          style={{ width: `${Math.max(shownValue.length, 4) + 2}ch` }}
          onChange={(event) => onEdit(event.target.value)}
        />
      ) : (
        <span className={clsx(edited && styles.editedText)}>{shownValue}</span>
      )}
      {selector.after}
    </code>
  );
}

function StepLine({
  step,
  index,
  selected,
  focusOnSelect,
  value,
  onSelect,
  onEdit,
}: {
  step: CapturedStep;
  index: number;
  selected: boolean;
  focusOnSelect: boolean;
  value: string | undefined;
  onSelect: (index: number) => void;
  onEdit: (index: number, value: string) => void;
}): React.ReactElement {
  const selectedRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (selected && focusOnSelect) {
      const input = selectedRef.current?.querySelector("input");
      (input ?? selectedRef.current)?.focus();
    }
  }, [selected, focusOnSelect]);

  const passed = step.status === "pass";
  const StatusIcon = passed ? CircleCheck : CircleX;
  const selector = findSelector(step.line);
  const content = (
    <>
      <span className={styles.lineNumber}>{index + 1}</span>
      <StatusIcon aria-hidden size={14} className={passed ? styles.iconPass : styles.iconFail} />
      <LineCode
        step={step}
        selector={selector}
        value={value}
        editable={selected}
        label={`Selector ${selector?.field ?? ""} of step ${index + 1}`}
        onEdit={(next) => onEdit(index, next)}
      />
    </>
  );

  return (
    <li className={styles.lineItem}>
      {selected ? (
        <div
          ref={selectedRef}
          tabIndex={-1}
          className={clsx(styles.line, styles.lineSelected)}
          aria-current="step">
          {content}
        </div>
      ) : (
        <button type="button" className={styles.line} onClick={() => onSelect(index)}>
          {content}
        </button>
      )}
    </li>
  );
}

function DeviceScreen({
  step,
  highlighted,
}: {
  step: CapturedStep;
  highlighted: CapturedElement[];
}): React.ReactElement {
  return (
    <figure className={styles.device}>
      <div className={styles.screen} style={{ aspectRatio: SCREEN_ASPECT }}>
        <img
          src={screenUrl(step.screen)}
          alt={`${screenCaption(step)} on the iOS simulator`}
          className={styles.screenImage}
        />
        {highlighted.map((element, index) => (
          <span
            key={`${element.role}-${index}`}
            className={styles.outline}
            style={{
              left: `${element.frame[0] * 100}%`,
              top: `${element.frame[1] * 100}%`,
              width: `${element.frame[2] * 100}%`,
              height: `${element.frame[3] * 100}%`,
            }}
          />
        ))}
      </div>
      <figcaption className={styles.caption}>{screenCaption(step)}</figcaption>
    </figure>
  );
}

function RunResult({ step }: { step: CapturedStep }): React.ReactElement {
  const passed = step.status === "pass";
  const StatusIcon = passed ? CircleCheck : CircleX;
  return (
    <p className={styles.runResult}>
      <StatusIcon aria-hidden size={16} className={passed ? styles.iconPass : styles.iconFail} />
      <span>
        <strong>{passed ? "Passed" : "Failed"}</strong> in {formatDuration(step.durationMs)}
        {step.target ? (
          <>
            {" "}
            · <code>{`${step.kind} ${step.target}`}</code>
          </>
        ) : null}
        {step.reason ? <span className={styles.reason}>{step.reason}</span> : null}
        {step.warning ? <span className={styles.reason}>{step.warning}</span> : null}
      </span>
    </p>
  );
}

function SelectorPreview({
  selector,
  value,
  preview,
  onReset,
}: {
  selector: StepSelector;
  value: string;
  preview: MatchPreview;
  onReset: () => void;
}): React.ReactElement {
  const edited = value !== selector.value;
  return (
    <div className={styles.preview}>
      <p className={styles.previewText}>
        {edited ? (
          <>
            Your selector <code>{`${selector.field}: ${value}`}</code> on this screen:{" "}
          </>
        ) : (
          <>On this screen: </>
        )}
        {preview.summary}
      </p>
      {edited ? (
        <button type="button" className={styles.textButton} onClick={onReset}>
          <RotateCcw aria-hidden size={14} />
          Reset to <code>{selector.value}</code>
        </button>
      ) : (
        <p className={styles.hint}>
          Edit the highlighted value in the step to try another selector.
        </p>
      )}
    </div>
  );
}

function Tabs({ tab, onChange }: { tab: Tab; onChange: (tab: Tab) => void }): React.ReactElement {
  return (
    <div className={styles.tabs} role="group" aria-label="View">
      <button
        type="button"
        aria-pressed={tab === "steps"}
        className={clsx(styles.tab, tab === "steps" && styles.tabActive)}
        onClick={() => onChange("steps")}>
        Steps
      </button>
      <button
        type="button"
        aria-pressed={tab === "yaml"}
        className={clsx(styles.tab, tab === "yaml" && styles.tabActive)}
        onClick={() => onChange("yaml")}>
        YAML file
      </button>
    </div>
  );
}

export default function E2EPlayground({ children }: Props): React.ReactElement {
  const [tab, setTab] = React.useState<Tab>("steps");
  const [current, setCurrent] = React.useState(0);
  const [focusOnSelect, setFocusOnSelect] = React.useState(false);
  const [edits, setEdits] = React.useState<Record<number, string>>({});

  const step = STEPS[current];
  const selector = findSelector(step.line);
  const value = edits[current] ?? selector?.value ?? "";
  const preview = selector
    ? previewMatch(step.kind, step.line, selector.field, value, step.elements)
    : undefined;

  const selectFromLine = (index: number) => {
    setFocusOnSelect(true);
    setCurrent(index);
  };
  const selectFromNav = (index: number) => {
    setFocusOnSelect(false);
    setCurrent(index);
  };
  const editStep = (index: number, next: string) =>
    setEdits((previous) => ({ ...previous, [index]: next }));
  const resetStep = () =>
    setEdits((previous) => {
      const { [current]: _removed, ...rest } = previous;
      return rest;
    });

  return (
    <section className={styles.playground} aria-label="E2E test playground">
      <header className={styles.header}>
        <span className={styles.fileName}>.argent/e2e/{CAPTURE.e2eTest}.yaml</span>
        <Tabs tab={tab} onChange={setTab} />
      </header>

      {tab === "yaml" ? (
        <div className={styles.yaml}>{children}</div>
      ) : (
        <div className={styles.body}>
          <div className={styles.flow}>
            <code className={styles.stepsKey}>steps:</code>
            <ol className={styles.lines}>
              {STEPS.map((item, index) => (
                <StepLine
                  key={item.line}
                  step={item}
                  index={index}
                  selected={index === current}
                  focusOnSelect={focusOnSelect}
                  value={edits[index]}
                  onSelect={selectFromLine}
                  onEdit={editStep}
                />
              ))}
            </ol>

            <div className={styles.details} aria-live="polite">
              <RunResult step={step} />
              {selector && preview ? (
                <SelectorPreview
                  selector={selector}
                  value={value}
                  preview={preview}
                  onReset={resetStep}
                />
              ) : null}
            </div>

            <nav className={styles.nav} aria-label="Steps">
              <button
                type="button"
                className={styles.navButton}
                disabled={current === 0}
                onClick={() => selectFromNav(current - 1)}>
                <ChevronLeft aria-hidden size={16} />
                Previous
              </button>
              <span className={styles.counter}>
                Step {current + 1} of {STEPS.length}
              </span>
              <button
                type="button"
                className={styles.navButton}
                disabled={current === STEPS.length - 1}
                onClick={() => selectFromNav(current + 1)}>
                Next
                <ChevronRight aria-hidden size={16} />
              </button>
            </nav>
          </div>

          <DeviceScreen step={step} highlighted={preview?.highlighted ?? []} />
        </div>
      )}

      <p className={styles.note}>
        The page shows one recorded <code>argent e2e run</code> (Argent {CAPTURE.argent},{" "}
        {CAPTURE.device} simulator with {CAPTURE.runtime}). After each step, the capture script read
        the screen with <code>describe</code> and took a screenshot. When you edit a selector,
        nothing runs. The page matches the selector against the <code>describe</code> tree of that
        screen. On an iOS simulator, the runner reads the UIView hierarchy instead (see{" "}
        <a href="#runner-tree-and-discovery-tree">Runner tree and discovery tree</a>), so a real run
        can match a different element.
      </p>
    </section>
  );
}
