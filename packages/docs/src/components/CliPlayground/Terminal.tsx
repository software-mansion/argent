import React from "react";
import clsx from "clsx";

import { treeLineLabel, type E2eFile } from "./captures";
import styles from "./styles.module.css";

const MAX_STAGGERED_LINES = 40;

export function TerminalFile({ file }: { file: E2eFile }): React.ReactElement {
  return (
    <div className={styles.file}>
      <div className={styles.filePath}>{file.path}</div>
      <div className={styles.fileBody}>{file.yaml}</div>
    </div>
  );
}

export function TerminalCommand({ command }: { command: string }): React.ReactElement {
  return (
    <div className={styles.commandLine}>
      <span className={styles.prompt} aria-hidden="true">
        $
      </span>
      <code className={styles.commandText}>{command}</code>
    </div>
  );
}

function lineTone(line: string): string | undefined {
  if (/^\s*✓|^PASS/.test(line)) {
    return styles.linePass;
  }
  if (/^\s*⚠/.test(line)) {
    return styles.lineWarn;
  }
  return undefined;
}

export function TerminalOutput({
  text,
  runId,
  highlight,
  onHighlight,
}: {
  text: string;
  runId: number;
  highlight?: string | null;
  onHighlight?: (label: string | null) => void;
}): React.ReactElement {
  const lines = text.split("\n");
  return (
    <div key={runId} className={styles.output} onMouseLeave={() => onHighlight?.(null)}>
      {lines.map((line, index) => {
        const label = treeLineLabel(line);
        return (
          <span
            key={index}
            className={clsx(
              styles.outputLine,
              lineTone(line),
              label !== null && label === highlight && styles.outputLineActive
            )}
            style={{ "--i": Math.min(index, MAX_STAGGERED_LINES) } as React.CSSProperties}
            onMouseEnter={() => onHighlight?.(label)}>
            {line || " "}
          </span>
        );
      })}
    </div>
  );
}

export function TerminalShell({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return <div className={clsx(styles.terminal, className)}>{children}</div>;
}
