import React from "react";
import clsx from "clsx";
import useBaseUrl from "@docusaurus/useBaseUrl";

import { SCREENS, type Frame, type Screen, type TreeLine } from "./screens";
import styles from "./styles.module.css";

type LineHandlers = {
  onHover: (index: number | null) => void;
  onSelect: (index: number) => void;
};

function clampFrame(frame: Frame): Frame {
  const left = Math.max(0, frame.x);
  const top = Math.max(0, frame.y);
  const right = Math.min(1, frame.x + frame.width);
  const bottom = Math.min(1, frame.y + frame.height);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function frameStyle(frame: Frame): React.CSSProperties {
  const visible = clampFrame(frame);
  return {
    left: `${visible.x * 100}%`,
    top: `${visible.y * 100}%`,
    width: `${visible.width * 100}%`,
    height: `${visible.height * 100}%`,
  };
}

const LOCATION_SUFFIX_RE = / (?:@\([^)]*\)|\([^)]*\)(?: tap=\([^)]*\))?)$/;

function withoutLocation(text: string): string {
  return text.replace(LOCATION_SUFFIX_RE, "").trimStart();
}

type Target = { index: number; frame: Frame };

function area(frame: Frame): number {
  const visible = clampFrame(frame);
  return visible.width * visible.height;
}

function targetsLargestFirst(lines: TreeLine[]): Target[] {
  const targets: Target[] = [];
  lines.forEach((line, index) => {
    if (line.frame && area(line.frame) > 0) {
      targets.push({ index, frame: line.frame });
    }
  });
  return targets.sort((a, b) => area(b.frame) - area(a.frame));
}

function scrollLineIntoView(list: HTMLElement | null, index: number) {
  const item = list?.querySelector<HTMLElement>(`[data-line="${index}"]`);
  if (!list || !item) {
    return;
  }
  const top = item.offsetTop - list.offsetTop;
  const bottom = top + item.offsetHeight;
  if (top < list.scrollTop) {
    list.scrollTop = top;
  } else if (bottom > list.scrollTop + list.clientHeight) {
    list.scrollTop = bottom - list.clientHeight;
  }
}

function isTarget(element: EventTarget | null): boolean {
  return element instanceof HTMLElement && element.classList.contains(styles.target);
}

function ScreenSwitcher({
  current,
  onChange,
}: {
  current: number;
  onChange: (index: number) => void;
}): React.ReactElement {
  return (
    <div className={styles.switcher} role="group" aria-label="Example screen">
      {SCREENS.map((screen, index) => (
        <button
          key={screen.app}
          type="button"
          className={clsx(styles.switch, index === current && styles.switchActive)}
          aria-pressed={index === current}
          onClick={() => onChange(index)}>
          {screen.app}
        </button>
      ))}
    </div>
  );
}

function Screenshot({
  screen,
  active,
  selected,
  onHover,
  onSelect,
}: { screen: Screen; active: number | null; selected: number | null } & LineHandlers) {
  const src = useBaseUrl(screen.image.src);
  const activeFrame = active === null ? undefined : screen.lines[active]?.frame;
  const selectedFrame = selected === null ? undefined : screen.lines[selected]?.frame;

  const leaveTarget = (event: React.MouseEvent) => {
    if (!isTarget(event.relatedTarget)) {
      onHover(null);
    }
  };

  return (
    <div className={styles.device}>
      <img
        className={styles.screenshot}
        src={src}
        width={screen.image.width}
        height={screen.image.height}
        alt={`The ${screen.app} app on an iOS simulator`}
      />
      <div className={styles.overlay} aria-hidden="true">
        {targetsLargestFirst(screen.lines).map(({ index, frame }) => (
          <div
            key={index}
            className={styles.target}
            style={frameStyle(frame)}
            onMouseEnter={() => onHover(index)}
            onMouseLeave={leaveTarget}
            onClick={() => onSelect(index)}
          />
        ))}
        {selectedFrame && selected !== active ? (
          <div className={clsx(styles.box, styles.boxSelected)} style={frameStyle(selectedFrame)} />
        ) : null}
        {activeFrame ? (
          <div className={clsx(styles.box, styles.boxActive)} style={frameStyle(activeFrame)} />
        ) : null}
      </div>
    </div>
  );
}

function Tree({
  screen,
  active,
  selected,
  listRef,
  onHover,
  onSelect,
}: {
  screen: Screen;
  active: number | null;
  selected: number | null;
  listRef: React.RefObject<HTMLOListElement | null>;
} & LineHandlers) {
  return (
    <div className={styles.treePanel}>
      <div className={styles.treeHeader}>
        <code>describe</code> output, without positions
      </div>
      <ol
        ref={listRef}
        className={styles.tree}
        aria-label={`describe output for ${screen.app}`}
        onMouseLeave={() => onHover(null)}>
        {screen.lines.map((line, index) => (
          <li key={index} data-line={index}>
            <button
              type="button"
              className={clsx(
                styles.line,
                index === active && styles.lineActive,
                index === selected && styles.lineSelected
              )}
              aria-pressed={index === selected}
              onMouseEnter={() => onHover(index)}
              onFocus={() => onHover(index)}
              onBlur={() => onHover(null)}
              onClick={() => onSelect(index)}>
              {withoutLocation(line.text)}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

const VALUE_RE = / value="((?:[^"\\]|\\.)*)"/;

function lineValue(line: TreeLine): string | undefined {
  return VALUE_RE.exec(line.text)?.[1];
}

function countTextMatches(lines: TreeLine[], text: string): number {
  const needle = text.toLowerCase();
  return lines.filter((line) =>
    [line.label, lineValue(line)].some((candidate) => candidate?.toLowerCase().includes(needle))
  ).length;
}

function TextSelector({
  text,
  source,
  matches,
}: {
  text: string;
  source: string;
  matches: number;
}) {
  const selector = `await-ui-element { "condition": "visible", "selector": { "text": ${JSON.stringify(text)} } }`;
  return (
    <>
      <p className={styles.selector}>
        <span>Wait for it by its {source}</span>
        <code>{selector}</code>
      </p>
      {matches > 1 ? (
        <p className={styles.note}>
          This text also matches other elements on this screen, and the wait succeeds when any of
          them is visible. A role or an identifier in the selector narrows the match.
        </p>
      ) : null}
    </>
  );
}

function SelectorDetails({ screen, line }: { screen: Screen; line: TreeLine }) {
  const text = line.label ?? lineValue(line);
  if (!text) {
    return (
      <p className={styles.note}>
        This element has no label or value. A text selector cannot find it.
      </p>
    );
  }
  return (
    <TextSelector
      text={text}
      source={line.label ? "label" : "value"}
      matches={countTextMatches(screen.lines, text)}
    />
  );
}

function Details({ screen, line }: { screen: Screen; line: TreeLine | undefined }) {
  return (
    <div className={styles.details} aria-live="polite">
      {line ? (
        <>
          <p className={styles.facts}>
            <span>
              Role <code>{line.role}</code>
            </span>
            <span>Label {line.label ? <code>{line.label}</code> : "none"}</span>
          </p>
          <SelectorDetails screen={screen} line={line} />
        </>
      ) : (
        <p className={styles.placeholder}>
          Select a line in the tree or an element on the screenshot to see its role and label.
        </p>
      )}
    </div>
  );
}

export default function ElementTreeExplorer(): React.ReactElement {
  const [screenIndex, setScreenIndex] = React.useState(0);
  const [hovered, setHovered] = React.useState<number | null>(null);
  const [selected, setSelected] = React.useState<number | null>(null);
  const listRef = React.useRef<HTMLOListElement>(null);
  const screen = SCREENS[screenIndex];
  const active = hovered ?? selected;

  const changeScreen = (index: number) => {
    setScreenIndex(index);
    setHovered(null);
    setSelected(null);
  };

  const hoverFromScreenshot = (index: number | null) => {
    setHovered(index);
    if (index !== null) {
      scrollLineIntoView(listRef.current, index);
    }
  };

  const selectFromScreenshot = (index: number) => {
    setSelected(index);
    scrollLineIntoView(listRef.current, index);
  };

  return (
    <figure className={styles.explorer}>
      <ScreenSwitcher current={screenIndex} onChange={changeScreen} />
      <div className={styles.columns}>
        <Screenshot
          screen={screen}
          active={active}
          selected={selected}
          onHover={hoverFromScreenshot}
          onSelect={selectFromScreenshot}
        />
        <Tree
          screen={screen}
          active={active}
          selected={selected}
          listRef={listRef}
          onHover={setHovered}
          onSelect={setSelected}
        />
      </div>
      <Details screen={screen} line={selected === null ? undefined : screen.lines[selected]} />
    </figure>
  );
}
