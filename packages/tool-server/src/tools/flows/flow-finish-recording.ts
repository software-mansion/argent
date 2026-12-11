import { z } from "zod";
import * as fs from "node:fs/promises";
import type { ToolDefinition } from "@argent/registry";
import {
  requireRecordingSession,
  clearRecordingSession,
  withFlowFileLock,
  clientFileDirective,
  PROJECT_ROOT_INPUT,
  parseFlow,
  serializeFlow,
  type FlowSavedTo,
  fragmentShutdownNote,
  runDeferredShutdown,
  type FragmentShutdownReport,
} from "./flow-utils";
import {
  stepChecks,
  summarizeShutdownStep,
  summarizeSteps,
  type StepChecks,
} from "./flow-step-definitions";
import { blocksNotRun } from "./flow-when-tag";
import { authoringPlatform } from "./flow-utils";

const zodSchema = z.object({
  name: z.string().describe("E2E test name from `e2e-start-recording`."),
  project_root: z.string().describe("Project root from `e2e-start-recording`."),
});

export const flowFinishRecordingTool: ToolDefinition<
  z.infer<typeof zodSchema>,
  {
    message: string;
    path: string;
    executionPrerequisite: string;
    steps: number;
    /** Steps in the `shutdown:` list, when it has any. */
    shutdownSteps?: number;
    /** The deferred shutdown of the recorded `run:` fragments, which the finish ran. */
    fragmentShutdown?: FragmentShutdownReport;
    summary: string[];
    /** What `steps:` checks, as far as its step kinds tell. */
    checks: StepChecks;
    /**
     * The `when:` blocks that a platform guard for another platform kept from
     * running during the recording, as `summary` writes them.
     */
    notRun?: string[];
    e2eTestFile: string;
    /** @deprecated Same value as `e2eTestFile`, kept for clients that predate it. */
    flowFile: string;
    savedTo: FlowSavedTo;
  }
> = {
  id: "e2e-finish-recording",
  description: `Finish an open e2e recording. Use when all live steps are recorded and the YAML is ready to edit or replay. Runs pending fragment cleanup and releases the device.
Returns the final \`e2eTestFile\`, \`savedTo\`, step summary, \`checks\` (the checks of \`steps:\`, and the actions after the last one), any \`fragmentShutdown\` results, and in \`notRun\` the \`when:\` blocks for another platform, which did not run: replay on that platform before calling the test done. Fails if no recording is open for the given name and project.`,
  zodSchema,
  destructive: true,
  openWorld: true,
  fileInputs: PROJECT_ROOT_INPUT,
  aliases: ["flow-finish-recording"],
  // It may run the fragments' shutdown, on the device.
  longRunning: true,
  interaction: {
    // Name the flow: other recordings stay live, so an unqualified message would
    // not identify which one.
    startedMsg: ({ params }) => `Finishing recording of e2e test ${params.name}`,
    // `params.name` equals the basename of `result.path` on every branch
    // (`assertSafeFlowName` admits no dots or separators), and matches the two
    // formatters either side.
    completedMsg: ({ params }) => `Saved recorded e2e test ${params.name}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to finish recording of e2e test ${params.name}: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx) {
    // A replay runs the shutdown of the fragments recorded as `run:` steps at
    // the end of the test, so the finish runs what no shutdown call ran. In
    // the lock, so a `run:` step cannot land after it and be dropped with the
    // session. A finish that then fails says it ran.
    let fragmentShutdown: FragmentShutdownReport | undefined;
    // Resolve, read and clear as ONE critical section: host mode's
    // `await fs.readFile` is a yield, and an append landing in it would be on
    // disk while the summary and step count — taken from the pre-append read —
    // say otherwise.
    const { filePath, flowFile, savedTo, flow, summary, device, platform, released } =
      await withFlowFileLock(params.project_root, params.name, async () => {
        const session = await requireRecordingSession(params.project_root, params.name);
        fragmentShutdown = await runDeferredShutdown(session, ctx);
        // Kept for a later call after a cancel: the session must stay open to
        // run them. A block a `run:` step queued meanwhile runs when its
        // append fails on the closed session.
        if (ctx?.signal?.aborted && session.deferredShutdown?.length) {
          throw new Error(
            `The finish was cancelled before the kept shutdown: of the fragments recorded as ` +
              `run: steps ran, so the recording "${params.name}" is still open. Call ` +
              `e2e-finish-recording again.`
          );
        }

        // Host mode re-reads so manual edits made during the recording reach the
        // summary; in client mode this host never has the file, so the in-memory
        // copy is the truth and travels back in the directive.
        const filePath = session.filePath;
        let flowFile: string;
        let savedTo: FlowSavedTo;
        if (session.persist === "client") {
          flowFile = serializeFlow(session.flow);
          savedTo = clientFileDirective(filePath, flowFile);
        } else {
          flowFile = await fs.readFile(filePath, "utf8");
          savedTo = filePath;
        }
        // Parse BEFORE clearing: nothing STOPS a mid-recording hand edit (the
        // recording tools only tell the agent to edit after the finish), so
        // parseFlow can throw on a botched one, and clearing first would
        // destroy the session — leaving no way to retry the finish after
        // repairing the file (flow-start-recording, the only tool that
        // re-establishes the key, truncates the take it would recover).
        const flow = parseFlow(flowFile);
        // Summarize before clearing for the same reason: it walks step bodies the
        // parser does not fully constrain, and nothing that can throw may run
        // after the session is destroyed. The one known thrower —
        // `JSON.stringify` on a cyclic `args` anchor — is guarded in
        // flow-step-definitions; keeping the order is what makes the next one
        // recoverable rather than fatal.
        const summary = [
          ...summarizeSteps(flow),
          ...(flow.shutdown ?? []).map((step, i) => summarizeShutdownStep(step, i + 1)),
        ];
        const device = session.binding?.device;
        const platform = session.runner && authoringPlatform(session.runner.state.device.platform);
        // Only once the session is gone: a finish that failed above keeps the
        // device and its status bar for the retry.
        const released = clearRecordingSession(session);
        return { filePath, flowFile, savedTo, flow, summary, device, platform, released };
      }).catch((err: unknown) => {
        if (fragmentShutdown && err instanceof Error) {
          err.message = `${err.message} ${fragmentShutdownNote(fragmentShutdown)}`;
        }
        throw err;
      });
    // The status bar is restored before the answer, so the next call sees the live bar.
    await released;
    // Assigned in the lock callback, which TypeScript does not follow.
    const ran = fragmentShutdown as FragmentShutdownReport | undefined;
    const notRun = platform ? blocksNotRun(flow, platform) : [];
    const checks = stepChecks(flow);

    return {
      // Name the counts in `message` as well. A caller that reads only
      // `message` would otherwise polish blind.
      message:
        `Finished recording "${params.name}" e2e test (${plural(flow.steps.length, "step")} ` +
        `with ${plural(checks.unconditional, "check")}` +
        (checks.conditional > 0 ? `, plus ${checks.conditional} in when: blocks` : "") +
        (flow.shutdown ? `, ${plural(flow.shutdown.length, "shutdown step")}` : "") +
        `)` +
        checksNote(checks) +
        (ran ? `. ${fragmentShutdownNote(ran)}` : "") +
        (notRun.length > 0
          ? `. ${notRun.length === 1 ? "1 when block" : `${notRun.length} when blocks`} did ` +
            `not run, since the guard names another platform than ${platform} (see notRun). ` +
            `Replay the e2e test on a device of that platform before you call it done`
          : "") +
        (device ? `. Released ${device.id}` : ""),
      path: filePath,
      executionPrerequisite: flow.executionPrerequisite,
      steps: flow.steps.length,
      ...(flow.shutdown ? { shutdownSteps: flow.shutdown.length } : {}),
      ...(ran ? { fragmentShutdown: ran } : {}),
      summary,
      checks,
      ...(notRun.length > 0 ? { notRun } : {}),
      e2eTestFile: flowFile,
      flowFile,
      savedTo,
    };
  },
};

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** `step 5`, `steps 5 and 6`, `steps 4, 5, and 6`. */
function stepList(ns: readonly number[]): string {
  if (ns.length === 1) return `step ${ns[0]}`;
  if (ns.length === 2) return `steps ${ns[0]} and ${ns[1]}`;
  return `steps ${ns.slice(0, -1).join(", ")}, and ${ns.at(-1)}`;
}

/** The finish message's sentences on what the test does not visibly check. */
function checksNote(checks: StepChecks): string {
  const { mayCheck, afterLastCheck } = checks;
  if (checks.none) {
    return ". No step checks anything, so a replay passes whenever its actions find their targets";
  }
  return (
    (mayCheck
      ? `. ${capitalize(stepList(mayCheck))} ` +
        (mayCheck.length === 1
          ? "is or holds a run:, script:, or tool: step, which may check more than counted"
          : "are or hold run:, script:, or tool: steps, which may check more than counted")
      : "") +
    (checks.unconditional === 0 && !mayCheck
      ? checks.conditional > 0
        ? ". Every check of steps: is in a when: block, so it runs only when its guard holds"
        : ". No step outside shutdown: checks anything"
      : "") +
    // Scoped to steps: since shutdown: and the deferred shutdown of a run:
    // fragment run later and may check these actions.
    (afterLastCheck ? `. No check of steps: comes after ${stepList(afterLastCheck)}` : "")
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
