import { FAILURE_CODES, FailureError } from "@argent/registry";
import {
  placementList,
  sameGuard,
  type FlowFile,
  type FlowStep,
  type RecordedBlock,
  type WhenCondition,
} from "./flow-utils";
import { describeWhenCondition, summarizeStep } from "./flow-step-definitions";
import type { StepReport } from "./flow-run";

/**
 * The `when` tag of the recording tools: the guard of the `when:` block a step
 * belongs to. It names a block. It is not a condition that must hold when the
 * step is sent: only a step that opens a block has its guard checked, as a
 * replay checks a guard once, when it reaches the block.
 */

type WhenStep = Extract<FlowStep, { kind: "when" }>;

/** Where a tagged step goes, read off the last entry of its list. */
export interface TagPlan {
  /** The guards of the last blocks the step joins, outermost first. Not checked. */
  into: WhenCondition[];
  /** The guards of the blocks the step opens, outermost first, inside `into`. Checked first. */
  open: WhenCondition[];
}

/**
 * Where a step tagged `guards` goes in `block` of `flow`. The step walks down
 * from the last entry of the list: while that entry is a block whose guard is
 * the next guard of the tag, it steps inside. It joins the deepest such block,
 * after its last entry, and every guard left over opens a new block there.
 * With `device`, the list is that device's block ({@link placementList}).
 */
export function planTag(
  flow: FlowFile,
  block: RecordedBlock,
  guards: readonly WhenCondition[],
  device?: string
): TagPlan {
  if (device !== undefined) assertGuardsCanHold(flow, device, guards);
  const into: WhenCondition[] = [];
  let list = placementList(flow, block, device);
  for (const guard of guards) {
    const last = list.at(-1);
    if (last?.kind !== "when" || !sameGuard(last.condition, guard)) break;
    into.push(guard);
    list = last.steps;
  }
  return { into, open: guards.slice(into.length) };
}

/**
 * Refuses a platform guard that the platform `devices:` gives `device` can
 * never meet: its block would never run on that device.
 */
export function assertGuardsCanHold(
  flow: FlowFile,
  device: string,
  guards: readonly WhenCondition[]
): void {
  const platforms = flow.devices?.[device]?.platform;
  const never =
    platforms && guards.find((g) => g.kind === "platform" && !platforms.includes(g.platform));
  if (never) {
    throw new FailureError(
      `Nothing ran: devices: gives ${device} the platform ${platforms.join(", ")}, so the ` +
        `guard ${guardLabel(never)} never holds in its block. Send the step without it.`,
      {
        error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
        failure_stage: "flow_when_tag_platform",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
}

/** `inner` inside a new block for each guard of `open`, outermost first. */
export function wrapInBlocks(open: readonly WhenCondition[], inner: FlowStep[]): FlowStep[] {
  return open.reduceRight<FlowStep[]>(
    (steps, condition) => [{ kind: "when", condition, steps }],
    inner
  );
}

/** Whether `guard` is a platform guard for another platform than `platform` (an authoring one). */
export function otherPlatform(guard: WhenCondition, platform: string): boolean {
  return guard.kind === "platform" && guard.platform !== platform;
}

/** The first guard of the tag's chain that names another platform than `platform`. */
export function notRunGuard(plan: TagPlan, platform: string): WhenCondition | undefined {
  return [...plan.into, ...plan.open].find((g) => otherPlatform(g, platform));
}

/** A guard as the answers name it, e.g. `visible text="Got it"`. */
export function guardLabel(guard: WhenCondition): string {
  return describeWhenCondition(guard);
}

/**
 * Where a saved step landed, as the answers say it: `step 5`, or `step 2 of
 * when block 4 (visible text="Got it")` for `[4, 2]`. `guard` is the guard of
 * the innermost block.
 */
export function landedAt(position: readonly number[], guard?: WhenCondition): string {
  const step = `step ${position.at(-1)}`;
  if (position.length === 1 || !guard) return step;
  return `${step} of when block ${position.slice(0, -1).join(".")} (${guardLabel(guard)})`;
}

/**
 * Where a step saved in the `device:` block of `device` landed, as the
 * answers say it: `step 2 of device block 3 (bob)`, or `step 1 of when block
 * 3.2 (visible text="Allow") in device block 3 (bob)` for `[3, 2, 1]`.
 */
export function landedInDevice(
  position: readonly number[],
  device: string,
  guard?: WhenCondition
): string {
  const block = `device block ${position[0]} (${device})`;
  if (position.length === 2 || !guard) return `step ${position.at(-1)} of ${block}`;
  return `${landedAt(position, guard)} in ${block}`;
}

/** The `when:` blocks of a step and what a run of it did with each. */
export interface GuardOutcome {
  /**
   * The first block whose guard did not hold, with its report: its steps did
   * not run. A block that a platform guard for another platform, at or above
   * it, kept from running is not one.
   */
  unheld?: { block: WhenStep; report: StepReport };
  /** The outermost blocks that a platform guard for another platform kept from running. */
  notRun: WhenStep[];
}

/**
 * What a run of `step` did with its own `when:` blocks, `step` included: not
 * those of a `run:` fragment, which belong to another e2e test. `display` is
 * the name the run's reports give the recording. The reports name the blocks
 * in the order of the steps, whether they ran or were skipped.
 */
export function guardOutcome(
  step: FlowStep,
  reports: readonly StepReport[],
  display: string,
  platform: string
): GuardOutcome {
  const blocks: { block: WhenStep; covered: boolean }[] = [];
  const notRun: WhenStep[] = [];
  const walk = (s: FlowStep, covered: boolean) => {
    if (s.kind !== "when") return;
    const self = covered || otherPlatform(s.condition, platform);
    if (self && !covered) notRun.push(s);
    blocks.push({ block: s, covered: self });
    for (const child of s.steps) walk(child, self);
  };
  walk(step, false);
  const markers = reports.filter((r) => r.kind === "when" && r.e2eTest === display);
  if (markers.length !== blocks.length) {
    // The reports do not line up with the blocks: refuse any skip that a
    // platform guard does not explain.
    const skipped = markers.find((r) => r.status === "skip");
    const block = blocks.find((b) => !b.covered)?.block;
    return skipped && block ? { unheld: { block, report: skipped }, notRun } : { notRun };
  }
  for (const [i, { block, covered }] of blocks.entries()) {
    const report = markers[i]!;
    if (report.status === "skip" && !covered) return { unheld: { block, report }, notRun };
  }
  return { notRun };
}

/**
 * The outermost blocks of `flow` that a platform guard for another platform
 * than `platform` keeps from running on it, as the finish summary writes them,
 * e.g. `3. when: platform android (2 steps)`. A multi-device recording gives
 * the platform of each device by its name: a block in a `device:` block is
 * checked against that device's platform.
 */
export function blocksNotRun(
  flow: FlowFile,
  platform: string | ReadonlyMap<string, string>
): string[] {
  const lines: string[] = [];
  const walk = (
    steps: readonly FlowStep[],
    at: number[],
    shutdown: boolean,
    on: string | undefined
  ) => {
    for (const [i, s] of steps.entries()) {
      const path = [...at, i + 1];
      if (s.kind === "device" && typeof platform !== "string") {
        walk(s.steps, path, shutdown, platform.get(s.device));
        continue;
      }
      if (s.kind !== "when" || on === undefined) continue;
      if (otherPlatform(s.condition, on)) {
        const line = summarizeStep(s, path.join("."));
        lines.push(shutdown ? `shutdown ${line}` : line);
      } else {
        walk(s.steps, path, shutdown, on);
      }
    }
  };
  const top = typeof platform === "string" ? platform : undefined;
  walk(flow.steps, [], false, top);
  walk(flow.shutdown ?? [], [], true, top);
  return lines;
}

/** The warning that the steps under `guards` did not run, and what to do. */
export function notRunNote(guards: readonly WhenCondition[], platform: string): string {
  const names = [...new Set(guards.map(guardLabel))].join(", ");
  return (
    `The steps under ${names} did not run: the guard names another platform than this ` +
    `${platform} device. Replay the e2e test on a device of that platform before you call it done.`
  );
}

/**
 * What to do when the guard of a block a step would open does not hold. An
 * output guard holds once a recorded step sets that output.
 */
export function opensWhileHeld(guard: WhenCondition): string {
  return guard.kind === "output"
    ? "A block opens only while its guard holds: record the step that sets that output first, " +
        "then send this one again"
    : "A block opens only while its guard holds: bring the app into that state, for example " +
        "by triggering the tip, and send this step again";
}
