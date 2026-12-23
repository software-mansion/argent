/**
 * TLC, the TLA+ model checker, for `argent model`: downloads the pinned release
 * once, runs it, and reads what it wrote. TLC is a Java program, so this also
 * finds Java.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { argentHomeDir } from "@argent/configuration-core";
import { assertPrivateArgentHome } from "@argent/tools-client";

const TLC_VERSION = "1.8.0";
const TLC_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_VERSION}/tla2tools.jar`;
const TLC_SHA256 = "b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7";
const JAVA_HINT =
  "TLC needs Java 11 or later. Install it and put `java` on PATH, or set JAVA_HOME.";

/** A problem to print without a stack trace: the command could not do its work. */
export class ModelError extends Error {}

/** The variables of the model in one state, as JSON. TLC writes a set as a list. */
export type ModelState = Record<string, unknown>;

export interface ModelStep {
  /** The name of the action in the model. */
  action: string;
  /** What the action was applied to, by the names in its definition. */
  parameters: Record<string, unknown>;
  before: ModelState;
  after: ModelState;
}

/** A sequence that TLC wrote with `-dumpTrace json`. */
export interface ModelTrace {
  start: ModelState;
  steps: ModelStep[];
}

export interface TlcResult {
  /** `broken`: a rule doesn't hold. `failed`: TLC could not check the model. */
  outcome: "holds" | "broken" | "failed";
  output: string;
  /** TLC searches breadth first, so for these results no shorter sequence exists. */
  shortest: boolean;
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The TLC jar in the Argent home. Downloads it when it is missing or damaged. */
export async function ensureTlc(fetchImpl: typeof fetch = fetch): Promise<string> {
  // Argent runs this file, so nobody else may be able to write it.
  assertPrivateArgentHome();
  const jar = path.join(argentHomeDir(), "tlc", `tla2tools-${TLC_VERSION}.jar`);
  try {
    if (sha256(fs.readFileSync(jar)) === TLC_SHA256) return jar;
  } catch {
    // Not there yet.
  }
  console.error(`Downloading TLC ${TLC_VERSION} (4.5 MB), once…`);
  const byHand = `You can also download ${TLC_URL} yourself and save it as ${jar}.`;
  let data: Uint8Array;
  try {
    const response = await fetchImpl(TLC_URL);
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    data = new Uint8Array(await response.arrayBuffer());
  } catch (err) {
    const cause =
      err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
    const reason = err instanceof Error ? err.message : String(err);
    throw new ModelError(`Could not download TLC: ${reason}${cause}. ${byHand}`);
  }
  if (sha256(data) !== TLC_SHA256) {
    throw new ModelError(`The TLC download is not the file Argent expects. ${byHand}`);
  }
  fs.mkdirSync(path.dirname(jar), { recursive: true, mode: 0o700 });
  // Renamed into place, so a second run never reads half a file.
  const partial = `${jar}.${process.pid}`;
  fs.writeFileSync(partial, data);
  fs.renameSync(partial, jar);
  return jar;
}

function javaCommand(): string {
  const home = process.env.JAVA_HOME?.trim();
  if (!home) return "java";
  const java = path.join(home, "bin", process.platform === "win32" ? "java.exe" : "java");
  return fs.existsSync(java) ? java : "java";
}

export interface TlcOptions {
  /** The module to check, as an absolute path. */
  module: string;
  /** Its settings file, as an absolute path. */
  config: string;
  /** Where to write the sequence that breaks a rule. */
  trace?: string;
  /** Where to write every state that TLC reached. */
  states?: string;
  /** Where to write the states and the steps between them. TLC adds `.dot`. */
  graph?: string;
  /** A folder with modules that the module extends, if they aren't beside it. */
  library?: string;
  /** Count how often each action happened. */
  coverage?: boolean;
}

export async function runTlc(options: TlcOptions): Promise<TlcResult> {
  const jar = await ensureTlc();
  // TLC leaves state files and copies of its standard modules behind. They all
  // land here and go with it.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "argent-tlc-"));
  try {
    const { code, output } = await runJava(
      [
        "-XX:+UseParallelGC",
        `-Djava.io.tmpdir=${scratch}`,
        ...(options.library ? [`-DTLA-Library=${options.library}`] : []),
        "-cp",
        jar,
        "tlc2.TLC",
        "-metadir",
        path.join(scratch, "states"),
        "-config",
        options.config,
        "-noGenerateSpecTE",
        ...(options.coverage ? ["-coverage", "1"] : []),
        ...(options.trace ? ["-dumpTrace", "json", options.trace] : []),
        ...(options.states ? ["-dump", options.states] : []),
        ...(options.graph ? ["-dump", "dot,actionlabels", options.graph] : []),
        options.module,
      ],
      scratch
    );
    // TLC's exit codes: 0 is success, 10 a false ASSUME, 11 a deadlock, 12 a
    // broken invariant, 13 a broken property. The rest are errors.
    const outcome = code === 0 ? "holds" : code >= 11 && code <= 13 ? "broken" : "failed";
    return { outcome, output, shortest: code === 11 || code === 12 };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function runJava(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(javaCommand(), args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    // A signal that only `argent` gets must not leave TLC running.
    const stop = () => child.kill();
    const interrupt = () => process.exit(130);
    process.on("exit", stop);
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    const done = () => {
      process.off("exit", stop);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    };
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      // TLC reports once a minute on a long run.
      for (const line of chunk.split("\n")) if (line.startsWith("Progress(")) console.error(line);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.on("error", (err) => {
      done();
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      reject(new ModelError(missing ? `Java was not found. ${JAVA_HINT}` : err.message));
    });
    child.on("close", (code) => {
      done();
      // macOS has a `java` that only says that there is no Java.
      if (/Unable to locate a Java Runtime|UnsupportedClassVersionError/.test(output)) {
        reject(new ModelError(`Java is missing or too old. ${JAVA_HINT}`));
      } else {
        resolve({ code: code ?? 255, output });
      }
    });
  });
}

/** TLC's output without its progress and statistics, for a run that failed. */
export function tlcProblem(output: string): string {
  const noise =
    /^(Parsing file|Semantic processing|Linting of|TLC2 Version|Running breadth-first|Starting\.\.\.|Finished in|Computing initial states|Finished computing|Progress\()/;
  return output
    .split("\n")
    .filter((line) => !noise.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type RawState = [number, ModelState];
type RawAction = [RawState, { name: string; context?: Record<string, unknown> }, RawState];

/** Reads a sequence that TLC wrote. */
export function readTrace(file: string): ModelTrace {
  let raw: { counterexample?: { action?: RawAction[]; state?: RawState[] } };
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as typeof raw;
  } catch (err) {
    throw new ModelError(`Could not read ${file}: ${err instanceof Error ? err.message : err}`);
  }
  const start = raw.counterexample?.state?.[0]?.[1];
  if (!start) {
    throw new ModelError(
      `${file} has no sequence from TLC. Write one with \`argent model check --save-trace\`.`
    );
  }
  const steps = (raw.counterexample?.action ?? []).map(
    ([[, before], { name, context }, [, after]]): ModelStep => ({
      action: name,
      parameters: context ?? {},
      before,
      after,
    })
  );
  return { start, steps };
}

/** The actions of the model that never happened, from the output of a run with coverage. */
export function actionsThatNeverHappened(output: string): string[] {
  const counts = output.matchAll(/^<(\w+) line [^>]* of module \w+>: \d+:(\d+)$/gm);
  // A long run prints the counts more than once, so the last ones count.
  const total = new Map([...counts].map(([, name, count]) => [name!, Number(count)]));
  return [...total].filter(([, count]) => count === 0).map(([name]) => name);
}

/** The variables that a step changed, as `name = value`. */
export function describeChanges(before: ModelState, after: ModelState): string {
  const changed = Object.keys(after).filter(
    (name) => JSON.stringify(after[name]) !== JSON.stringify(before[name])
  );
  return changed.length === 0 ? "(nothing changes)" : describeState(after, changed);
}

export function describeState(state: ModelState, names = Object.keys(state)): string {
  return names.map((name) => `${name} = ${JSON.stringify(state[name])}`).join(", ");
}
