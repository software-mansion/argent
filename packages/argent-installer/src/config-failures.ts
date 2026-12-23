import pc from "picocolors";

// An editor file init could not read or write. The other editors are still set
// up, and init lists these at the end. They do not change its exit code.
export interface ConfigFailure {
  editor: string;
  step: "MCP server" | "auto-approve" | "rules";
  /** Names the file. */
  reason: string;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function failedEditors(failures: readonly ConfigFailure[]): string {
  return [...new Set(failures.map((f) => f.editor))].join(", ");
}

export function formatConfigFailures(failures: readonly ConfigFailure[]): string {
  return [
    pc.bold(`Setup is not complete for ${failedEditors(failures)}:`),
    ...failures.map((f) => `  ${pc.red("x")} ${f.editor} (${f.step}): ${f.reason}`),
    `Fix the files above, then run ${pc.cyan("argent init")} again. Argent does not change a config it cannot parse.`,
  ].join("\n");
}
