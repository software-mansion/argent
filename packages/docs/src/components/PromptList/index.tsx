import React from "react";

import styles from "./styles.module.css";

export default function PromptList({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className={styles.prompts}>{children}</div>;
}
