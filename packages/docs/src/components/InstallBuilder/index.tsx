import React from "react";
import Link from "@docusaurus/Link";
import { useStorageSlot } from "@docusaurus/theme-common";
import CodeBlock from "@theme/CodeBlock";

import styles from "./styles.module.css";

type Runner = "npm" | "pnpm" | "bun" | "yarn";
type InstallType = "global" | "local" | "manual";

type Choice<T extends string> = { value: T; label: string };

const RUNNERS: (Choice<Runner> & { exec: string })[] = [
  { value: "npm", label: "npm", exec: "npx" },
  { value: "pnpm", label: "pnpm", exec: "pnpm dlx" },
  { value: "bun", label: "Bun", exec: "bunx" },
  { value: "yarn", label: "Yarn 2+", exec: "yarn dlx" },
];

const INSTALL_TYPES: Choice<InstallType>[] = [
  { value: "global", label: "Global install" },
  { value: "local", label: "Project install" },
  { value: "manual", label: "Without the wizard" },
];

const MANUAL_COMMAND = "npm install -g @swmansion/argent";

/* The storage key of <Tabs groupId="package-manager">, so both remember the same runner. */
const RUNNER_STORAGE_KEY = "docusaurus.tab.package-manager";

function isRunner(value: string | null): value is Runner {
  return RUNNERS.some((runner) => runner.value === value);
}

function useRememberedRunner(): [Runner, (runner: Runner) => void] {
  const [stored, slot] = useStorageSlot(RUNNER_STORAGE_KEY);
  /* Holds the choice when browser storage is unavailable. */
  const [picked, setPicked] = React.useState<Runner>("npm");
  const select = (value: Runner) => {
    setPicked(value);
    slot.set(value);
  };
  return [isRunner(stored) ? stored : picked, select];
}

function buildCommand(runner: Runner, installType: InstallType, skipQuestions: boolean): string {
  if (installType === "manual") {
    return MANUAL_COMMAND;
  }
  const exec = RUNNERS.find((choice) => choice.value === runner)!.exec;
  const flags = [installType === "local" ? "--local" : null, skipQuestions ? "--yes" : null];
  return [exec, "argent@latest", "init", ...flags].filter(Boolean).join(" ");
}

type ChoiceGroupProps<T extends string> = {
  legend: string;
  name: string;
  choices: Choice<T>[];
  selected: T;
  onSelect: (value: T) => void;
  disabled?: boolean;
};

function ChoiceGroup<T extends string>({
  legend,
  name,
  choices,
  selected,
  onSelect,
  disabled = false,
}: ChoiceGroupProps<T>): React.ReactElement {
  return (
    <fieldset className={styles.group} disabled={disabled}>
      <legend className={styles.legend}>{legend}</legend>
      <div className={styles.choices}>
        {choices.map((choice) => (
          <label key={choice.value} className={styles.choice}>
            <input
              type="radio"
              name={name}
              value={choice.value}
              checked={choice.value === selected}
              onChange={() => onSelect(choice.value)}
            />
            <span>{choice.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const NO_QUESTIONS =
  "It asks no questions and uses the default answers. It sets up the editors that it detects, or every editor that it can set up if it detects none.";

function Summary({
  installType,
  skipQuestions,
}: {
  installType: InstallType;
  skipQuestions: boolean;
}): React.ReactElement {
  if (installType === "manual") {
    return (
      <p>
        Puts the <code>argent</code> command on your <code>PATH</code>. It registers nothing in your
        editors and copies no skills. See{" "}
        <Link to="#install-without-the-wizard">Install without the wizard</Link> for the next steps.
      </p>
    );
  }
  if (installType === "local") {
    return (
      <p>
        Adds <code>@swmansion/argent</code> to the <code>devDependencies</code> of this project.
        Writes the MCP config and the skills into the project, for you to commit. Run it in the
        project folder. {skipQuestions ? NO_QUESTIONS : null}
      </p>
    );
  }
  return (
    <p>
      By default, the wizard installs the <code>argent</code> command globally, and registers the
      MCP server and copies the skills for all your projects.{" "}
      {skipQuestions ? NO_QUESTIONS : "It asks how to install Argent and which editors to set up."}
    </p>
  );
}

function CommandNote({
  runner,
  installType,
}: {
  runner: Runner;
  installType: InstallType;
}): React.ReactElement | null {
  if (installType === "manual") {
    return (
      <p className={styles.note}>
        This command installs <code>@swmansion/argent</code>, because the <code>argent</code> alias
        refuses global installs.
      </p>
    );
  }
  if (runner === "pnpm") {
    return (
      <p className={styles.note}>
        Use pnpm in a pnpm project, where the <code>devEngines</code> check of npm can refuse to run{" "}
        <code>npx</code>.
      </p>
    );
  }
  if (runner === "yarn") {
    return (
      <p className={styles.note}>
        This command needs Yarn 2 or later. Yarn 1 has no <code>dlx</code> command.
      </p>
    );
  }
  return null;
}

/*
 * The children are the plain-text version of the builder. The page does not show
 * them, but llms-full.txt keeps the children of every MDX component.
 */
export default function InstallBuilder(): React.ReactElement {
  const [runner, setRunner] = useRememberedRunner();
  const [installType, setInstallType] = React.useState<InstallType>("global");
  const [skipQuestions, setSkipQuestions] = React.useState(false);
  const isWizard = installType !== "manual";

  return (
    <section className={styles.builder} aria-label="Install command builder">
      <div className={styles.controls}>
        <ChoiceGroup
          legend="Package runner"
          name="install-runner"
          choices={RUNNERS}
          selected={runner}
          onSelect={setRunner}
          disabled={!isWizard}
        />
        <ChoiceGroup
          legend="Install type"
          name="install-type"
          choices={INSTALL_TYPES}
          selected={installType}
          onSelect={setInstallType}
        />
        <label className={styles.toggle}>
          <input
            type="checkbox"
            checked={isWizard && skipQuestions}
            disabled={!isWizard}
            onChange={(event) => setSkipQuestions(event.target.checked)}
          />
          <span>
            Skip the questions <code>--yes</code>
          </span>
        </label>
      </div>
      <div className={styles.output} aria-live="polite">
        <CodeBlock language="bash">{buildCommand(runner, installType, skipQuestions)}</CodeBlock>
        <Summary installType={installType} skipQuestions={isWizard && skipQuestions} />
        <CommandNote runner={runner} installType={installType} />
      </div>
    </section>
  );
}
