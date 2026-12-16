import React from "react";
import clsx from "clsx";

import type { E2eFile } from "./commands";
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

function isPassLine(line: string): boolean {
  return /^\s*✓|^PASS/.test(line);
}

function staggerStyle(index: number): React.CSSProperties {
  return { "--i": Math.min(index, MAX_STAGGERED_LINES) } as React.CSSProperties;
}

export function TerminalOutput({ text }: { text: string }): React.ReactElement {
  return (
    <div className={styles.output}>
      {text.split("\n").map((line, index) => (
        <span
          key={index}
          className={clsx(styles.outputLine, isPassLine(line) && styles.linePass)}
          style={staggerStyle(index)}>
          {line || " "}
        </span>
      ))}
    </div>
  );
}
