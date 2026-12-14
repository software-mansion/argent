/**
 * `argent lens` — open Argent Lens bound to a fresh coding-agent session.
 *
 * The tool-server the window and the agent share carries no per-agent identity,
 * so a change requested in the window can't be routed to a particular agent.
 * Inverting ownership fixes that: Lens spawns (and therefore owns) exactly one
 * agent, so the binding is 1:1 by construction.
 *
 * The foreground process does everything and lingers as the agent's owner:
 *   1. Ensure a tool-server is up; decide the agent (resolved now for `--agent`
 *      or a single install, otherwise the window's picker chooses).
 *   2. Mark a CLI Lens session so the tool-server opens the preview window now
 *      (no `await_user_selection` needed). No device is force-booted — the window
 *      streams a running device or offers an in-window picker (which can boot one
 *      headless; see the tool-server's /preview/boot).
 *   3. Run the agent inside a PTY this process proxies (`lens-pty.ts`), so its
 *      TUI appears in ANY terminal — Warp, VS Code, tmux — without depending on
 *      the host app being scriptable. Fallback (no interactive tty, or native
 *      `node-pty` missing): a new iTerm/Terminal window via `osascript`
 *      (`lens-terminal.ts`).
 *   4. Relay feedback by PUSH: subscribe to the tool-server's SSE stream and
 *      inject each submitted round's summary over the same channel as the user's
 *      keystrokes. Liveness is the agent's exit (the PTY child, or a `ps` poll
 *      for the fallback window).
 *
 * macOS only: the new-window fallback drives `osascript`, and the PTY proxy uses
 * `node-pty` (an optional native dependency that degrades to the fallback).
 */

import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createToolsClient, type ToolsServerPaths } from "@argent/tools-client";
import {
  isFlagEnabled,
  getRememberedAgent,
  setRememberedAgent,
  clearRememberedAgent,
  configFilePath,
  type FlagScope,
} from "@argent/configuration-core";
import {
  resolveTerminal,
  spawnTerminalSession,
  writeToSession,
  readSessionText,
  pressEnter,
  isSessionAlive,
  shellQuote,
  flattenLine,
  type TerminalApp,
  type TerminalSession,
} from "./lens-terminal.js";
import { loadNodePty, startPtyProxy, type PtyProxy } from "./lens-pty.js";
import { lensEvents } from "./lens-stream.js";
import {
  AGENTS,
  detectInstalledAgents,
  findAgentById,
  isAgentInstalled,
  agentIds,
  type AgentSpec,
} from "./lens-agents.js";

export interface LensCommandOptions {
  paths: ToolsServerPaths;
}

/** Completed-round outcome carried by the SSE stream and `GET /preview/outcome`. */
interface LensOutcome {
  status: "completed";
  round: number;
  selections: Array<{
    element: string;
    match: { by: string; value: string };
    chosenVariant: { name: string; summary?: string; filePath?: string } | null;
    comment?: string;
  }>;
  unselected: Array<{ element: string }>;
  annotations: Array<{ target: string; match: { by: string; value: string }; comment: string }>;
  globalComment?: string;
  completedAt: number;
}

// New-window fallback only; the PTY path observes the child's exit directly.
const LIVENESS_POLL_MS = 1_200;
// A just-spawned session may not show in `ps` for a beat.
const SPAWN_GRACE_MS = 8_000;
// Consecutive "tty gone" reads (after the grace window) before declaring death —
// guards against a transient `ps` miss.
const DEATH_CONFIRMATIONS = 3;
// Pause before reconnecting a dropped SSE stream (the tool-server may be
// briefly restarting).
const SSE_RECONNECT_MS = 1_000;

// Bearer header for the tool-server, set once the CLI resolves it. Empty when
// the server runs without auth.
let authHeaders: Record<string, string> = {};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Match the on-screen text of a first-run "trust this folder?" confirmation, so
// Enter is only pressed while one is showing — never on the agent's own output.
const TRUST_PROMPT_RE = /trust this folder|do you trust|yes,? i trust|trust the files in this/i;

/**
 * Press Enter on a first-run "trust this folder?" prompt (its default is
 * trust-and-continue) so the seeded session starts unattended. When the
 * terminal's text can't be read, falls back to one blind Enter (harmless on an
 * idle composer). Bounded so it never lingers.
 */
async function dismissTrustPrompt(session: TerminalSession): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await sleep(700);
    const text = readSessionText(session);
    if (text == null) {
      pressEnter(session);
      return;
    }
    if (TRUST_PROMPT_RE.test(text)) {
      pressEnter(session);
      return;
    }
  }
}

/**
 * PTY equivalent of `dismissTrustPrompt`, watching the agent's output stream.
 * The real output is always available here, so Enter is only ever sent on a
 * clear match — never blind. Bounded so it can't linger or fire on the agent's
 * own later output.
 */
function dismissTrustPromptViaPty(proxy: PtyProxy): void {
  let acc = "";
  let done = false;
  const deadline = Date.now() + 12_000;
  proxy.onData((chunk) => {
    if (done) return;
    if (Date.now() > deadline) {
      done = true;
      return;
    }
    acc += chunk;
    if (TRUST_PROMPT_RE.test(acc)) {
      done = true;
      proxy.write("\r");
    }
  });
}

/** Seed an inject-mode agent under the PTY proxy, once its TUI has settled after
 * boot. */
async function injectSeedViaPty(proxy: PtyProxy): Promise<void> {
  await sleep(5_000);
  proxy.inject(buildSeedPrompt());
}

/** Precondition for the PTY proxy; piped/CI invocations fall back to a new
 * window. */
function isInteractiveTty(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Decide how the agent gets chosen: `--agent` (validated as known and installed)
 * or the only installed agent resolve now; several installs defer to the
 * window's picker. Exits when there's no usable agent — nothing is open yet.
 */
export function planAgent(
  agentId: string | undefined
): { agent: AgentSpec } | { choose: AgentSpec[] } {
  if (agentId) {
    const want = findAgentById(agentId);
    if (!want) {
      process.stderr.write(
        `lens: unknown agent "${agentId}". Choose one of: ${agentIds().join(", ")}\n`
      );
      process.exit(2);
    }
    if (!isAgentInstalled(want)) {
      process.stderr.write(
        `lens: ${want.displayName} (${want.bin}) is not installed or not on PATH.\n`
      );
      process.exit(1);
    }
    return { agent: want };
  }

  const installed = detectInstalledAgents();
  if (installed.length === 0) {
    process.stderr.write(
      "lens: no supported coding-agent CLI found on PATH.\n" +
        `  Install one of: ${AGENTS.map((a) => a.bin).join(", ")}, then re-run argent lens.\n`
    );
    process.exit(1);
  }
  // A remembered pick (the picker's "Remember this choice") skips the picker on
  // later runs, but only while that agent is still installed;
  // `argent lens --forget` clears it.
  const remembered = getRememberedAgent();
  if (remembered) {
    const found = installed.find((a) => a.id === remembered);
    if (found) return { agent: found };
  }
  if (installed.length === 1) return { agent: installed[0] };
  return { choose: installed };
}

/** Seed an inject-mode agent (its TUI takes no initial-prompt arg) by typing the
 * prompt in once the terminal has settled after boot. */
async function injectSeedAfterBoot(session: TerminalSession): Promise<void> {
  await sleep(5_000);
  writeToSession(session, buildSeedPrompt());
}

/** The instruction the spawned agent starts with. */
export function buildSeedPrompt(): string {
  return [
    "You are running inside an Argent Lens CLI session. The user has the Argent Lens",
    "preview window open and bound to THIS terminal.",
    "",
    "Match your response to the request. If it has a single obvious outcome — moving or",
    "renaming something, tweaking one value, or anything with no meaningful design",
    "alternatives — just make the change directly and report what you did; do not",
    'manufacture variants. Only when the request is genuinely open-ended ("restyle",',
    '"redesign", "make it nicer", or anything with a real design space) should you stage',
    "variants with the `propose_variant` Argent tool — at least two per element so the",
    "user has a real choice.",
    "",
    "Either way, end your turn when you're done — you never block waiting for a pick in",
    "this session (feedback comes back to you as a message).",
    "",
    "The user reviews any staged variants in the Lens window; their feedback arrives here",
    'as a normal message prefixed "[Argent Lens]" (the variants they chose, comments, and',
    "change requests). Act on it the same way — direct edits for concrete fixes, fresh",
    "variants only where the design is still open.",
    "",
    "Wait for the user's first instruction.",
  ].join(" ");
}

/** The one-line prompt typed into the agent's terminal for a submitted round.
 * Exported for tests. */
export function formatLensFeedback(o: LensOutcome): string {
  const parts: string[] = [];
  // The match selector (e.g. [text=Sign in]) — how the agent locates the element
  // on screen and in source. Always included so feedback is actionable.
  const sel = (m: { by: string; value: string }): string => `[${m.by}=${m.value}]`;

  const chosen = o.selections.filter((s) => s.chosenVariant);
  if (chosen.length) {
    parts.push(
      "Chosen variants — " +
        chosen
          .map((s) => {
            const v = s.chosenVariant!;
            const summary = v.summary ? ` (${v.summary})` : "";
            const where = v.filePath ? ` [src: ${v.filePath}]` : "";
            const note = s.comment ? ` (note: ${s.comment})` : "";
            return `"${s.element}" ${sel(s.match)} → "${v.name}"${summary}${where}${note}`;
          })
          .join("; ")
    );
  }

  const notedNoPick = o.selections.filter((s) => !s.chosenVariant && s.comment);
  if (notedNoPick.length) {
    parts.push(
      "Element notes — " +
        notedNoPick.map((s) => `"${s.element}" ${sel(s.match)}: ${s.comment}`).join("; ")
    );
  }

  // Proposed but neither picked nor commented — surfaced so the agent knows they
  // were reviewed and deliberately left alone, rather than re-proposing them.
  const touched = new Set([...chosen, ...notedNoPick].map((s) => s.element));
  const leftAsIs = o.unselected.map((u) => u.element).filter((e) => !touched.has(e));
  if (leftAsIs.length) {
    parts.push("Left as-is (reviewed, no change) — " + leftAsIs.map((e) => `"${e}"`).join(", "));
  }

  if (o.annotations.length) {
    parts.push(
      "Comments on the screen — " +
        o.annotations.map((a) => `"${a.target}" ${sel(a.match)}: ${a.comment}`).join("; ")
    );
  }

  if (o.globalComment) parts.push("Overall direction — " + o.globalComment);

  const body = parts.length
    ? parts.join(". ")
    : "No specific picks were made; review the current variants in the preview window.";

  // A pick with no attached direction is an approval — apply it and stop. Only
  // open-ended direction (a comment on a pick, an element note, an on-screen
  // annotation) warrants staging new variants.
  const chosenWithComment = chosen.filter((s) => s.comment);
  const hasDirection =
    chosenWithComment.length > 0 ||
    notedNoPick.length > 0 ||
    o.annotations.length > 0 ||
    Boolean(o.globalComment);

  const applyChosen = chosen.length
    ? "Apply the chosen variants to their source files where given. "
    : "";

  const closing = hasDirection
    ? "Handle each request with the smallest change that satisfies it: for a single " +
      "obvious outcome (a move, rename, or one-value tweak) just make the edit and report " +
      "it; stage fresh propose_variant options (at least two per element) only where the " +
      "direction is genuinely open-ended. Then end your turn."
    : "Nothing further is requested — make no other changes unless the user asks, and end " +
      "your turn.";

  return flattenLine(
    `[Argent Lens] Feedback from the preview window (round ${o.round}). ${body}. ` +
      applyChosen +
      closing
  );
}

const LENS_OPTIONS = {
  help: { kind: "boolean", alias: "h" },
  forget: { kind: "boolean" },
  terminal: { kind: "value", alias: "t", choices: ["iterm", "terminal"] },
  agent: { kind: "value", alias: "a" },
} as const satisfies OptionSpecs;

function parseArgs(argv: string[]): {
  terminal: TerminalApp | undefined;
  agent: string | undefined;
  help: boolean;
  forget: boolean;
} {
  try {
    const { positionals, options } = parseCommandArgs(argv, LENS_OPTIONS);
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument "${positionals[0]}"`);
    }
    if (options.agent === "") throw new UsageError("--agent requires a value");
    return {
      terminal: options.terminal as TerminalApp | undefined,
      agent: options.agent as string | undefined,
      help: options.help === true,
      forget: options.forget === true,
    };
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    const hint = err.message.startsWith("--agent") ? ` (one of: ${agentIds().join(", ")})` : "";
    process.stderr.write(`lens: ${err.message}${hint}\n`);
    process.exit(2);
  }
}

function printHelp(): void {
  process.stdout.write(
    `Usage: argent lens [--agent <id>] [--terminal iterm|terminal]\n\n` +
      `Open Argent Lens bound to a fresh coding-agent session.\n\n` +
      `  Opens the Lens preview window and runs your agent IN THIS terminal (it takes\n` +
      `  over the current window). When you request changes in the preview window they\n` +
      `  are typed into that agent session as its next prompt. Pick the agent in the\n` +
      `  window when more than one is installed, or pass --agent. The window streams a\n` +
      `  running simulator, or offers an in-window picker to boot one. Lens ends when\n` +
      `  you close the agent.\n\n` +
      `  If this terminal is not interactive (e.g. output is piped) or node-pty is\n` +
      `  unavailable, the agent opens in a new iTerm or Terminal.app window instead.\n\n` +
      `Options:\n` +
      `  -a, --agent <id>       Agent to bind: ${agentIds().join(", ")}\n` +
      `  -t, --terminal <app>   Terminal for the new-window fallback (iterm preferred)\n` +
      `      --forget           Forget the remembered agent, then exit\n` +
      `  -h, --help             Show this help\n`
  );
}

export async function lens(argv: string[], options: LensCommandOptions): Promise<void> {
  const { terminal: preferred, agent: agentId, help, forget } = parseArgs(argv);
  if (help) {
    printHelp();
    return;
  }

  if (forget) {
    const had = getRememberedAgent();
    let cleared: FlagScope[];
    try {
      cleared = clearRememberedAgent();
    } catch (err) {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    process.stdout.write(
      had
        ? `  Forgot the remembered agent ("${had}"). The picker will show again next run.\n`
        : "  No agent was remembered.\n"
    );
    if (cleared.includes("project")) {
      process.stdout.write(
        `  Removed lens.agent from the project config: ${configFilePath("project")}\n`
      );
    }
    return;
  }

  if (process.platform !== "darwin") {
    process.stderr.write(
      "argent lens is macOS-only — it drives Terminal/iTerm via osascript to run and\n" +
        "feed the agent session.\n"
    );
    process.exit(1);
  }

  if (!isFlagEnabled("argent-lens")) {
    process.stderr.write(
      "Argent Lens is behind a feature flag. Enable it first:\n\n  argent enable argent-lens\n\n"
    );
    process.exit(1);
  }

  // Before `createToolsClient`, so a bad `--agent <id>` (or no installed agent)
  // fails fast without spawning or contacting a tool-server. This only probes
  // PATH — nothing is open yet.
  const plan = planAgent(agentId);
  const choices = "choose" in plan ? plan.choose : [];

  // Resolve (spawning if needed) the shared tool-server. `/preview/*` skips the
  // token only for a client on the server's own machine, so the token is sent
  // too: a linked remote server needs it.
  const client = createToolsClient({ paths: options.paths });
  let baseUrl: string;
  try {
    const handle = await client.baseUrl();
    baseUrl = handle.url;
    if (handle.token) authHeaders = { Authorization: `Bearer ${handle.token}` };
  } catch (err) {
    process.stderr.write(`lens: could not reach the tool-server: ${errMsg(err)}\n`);
    process.exit(1);
  }

  const previewUrl = `${baseUrl}/preview/`;

  // Opens the preview window and, when the user must choose, hands it the agent
  // list to render the picker.
  try {
    const res = await fetch(`${baseUrl}/preview/cli-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        active: true,
        agents: choices.map((a) => ({ id: a.id, name: a.displayName })),
      }),
    });
    if (!res.ok) throw new Error(await httpErrorMessage(res));
  } catch (err) {
    process.stderr.write(`lens: failed to start the Lens session: ${errMsg(err)}\n`);
    process.exit(1);
  }

  // A pre-chosen agent, or whichever the human clicks in the window's picker
  // (delivered over the SSE stream — no polling).
  let agent = "agent" in plan ? plan.agent : undefined;
  if (!agent) {
    process.stdout.write(
      `\n  Argent Lens window is open: ${previewUrl}\n  Pick an agent in the window to start…\n`
    );
    const picked = await awaitAgentChoiceViaStream(baseUrl);
    if (picked) {
      agent = findAgentById(picked.id);
      // Persist only once the pick resolved to a real agent, so a bad id can't
      // poison the remembered value.
      if (agent && picked.remember) setRememberedAgent(agent.id);
    }
  }
  if (!agent) {
    process.stderr.write("lens: no agent was chosen — closing the Lens session.\n");
    await endSession(baseUrl);
    process.exit(1);
  }

  // Arg-mode CLIs read the seed file on boot; inject-mode CLIs get it typed in
  // after the TUI is up.
  const seedFile = path.join(os.tmpdir(), `argent-lens-seed-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(seedFile, buildSeedPrompt(), "utf8");
  const launchCmd = agent.launch(shellQuote(process.cwd()), shellQuote(seedFile));
  // Also called from the two spawn-failure paths below, which exit before
  // `teardown` — the usual remover — is wired.
  const removeSeedFile = (): void => {
    try {
      fs.rmSync(seedFile, { force: true });
    } catch {
      /* best-effort */
    }
  };

  // Preferred: a PTY this process proxies, which takes over THIS terminal in ANY
  // app (Warp / VS Code / tmux / iTerm / Terminal) and lets the relay inject
  // feedback over the same channel as the user's keys. Fallback (no interactive
  // tty, or node-pty unavailable): a new iTerm/Terminal window via AppleScript.
  const ptyMod = isInteractiveTty() ? loadNodePty() : null;

  // The relay's two terminal-specific seams, filled in per spawn path below.
  let inject: (text: string) => boolean;
  let registerDeath: (onDeath: () => void) => void;
  let quiet = false;
  // Bring the agent down with us on a signal, restoring the terminal first.
  let killAgent: () => void = () => {};

  if (ptyMod) {
    let proxy: PtyProxy;
    try {
      proxy = startPtyProxy({ pty: ptyMod, command: launchCmd, cwd: process.cwd() });
    } catch (err) {
      process.stderr.write(`lens: failed to start the agent PTY: ${errMsg(err)}\n`);
      removeSeedFile();
      await endSession(baseUrl);
      process.exit(1);
    }
    quiet = true; // the agent owns this terminal — our stdout would corrupt its TUI
    dismissTrustPromptViaPty(proxy);
    if (agent.injectSeed) void injectSeedViaPty(proxy);
    inject = (text) => proxy.inject(text);
    registerDeath = (onDeath) => proxy.onExit(() => onDeath());
    killAgent = () => proxy.dispose();
  } else {
    const term = resolveTerminal(preferred);
    let session: TerminalSession;
    try {
      session = spawnTerminalSession(launchCmd, term);
    } catch (err) {
      process.stderr.write(`lens: failed to spawn the agent: ${errMsg(err)}\n`);
      removeSeedFile();
      await endSession(baseUrl);
      process.exit(1);
    }
    process.stdout.write(
      `\n  Argent Lens is live.\n\n` +
        `    • Agent:           ${agent.displayName} (new window)\n` +
        `    • Preview window:  ${previewUrl}\n\n` +
        `  Ask the agent to redesign something; review the variants in the window and\n` +
        `  request changes — they're queued to the agent automatically. End it by\n` +
        `  closing the agent terminal.\n\n`
    );
    void dismissTrustPrompt(session);
    if (agent.injectSeed) void injectSeedAfterBoot(session);
    inject = (text) => writeToSession(session, text);
    registerDeath = (onDeath) => pollSessionDeath(session, onDeath);
  }

  // Idempotent and reachable from three places: the agent exiting, the relay
  // ending for another reason (e.g. a `session-end` event while the agent is
  // still alive), or a signal. `killAgent()` runs FIRST and synchronously so the
  // PTY path restores the terminal (raw mode off, listeners removed) and kills
  // the child — no broken shell, no orphaned agent. It's a no-op on the
  // new-window path and when the agent already exited. Then end the server-side
  // session (closes the window, shuts down any Lens-booted simulator) and exit.
  let tearingDown = false;
  const teardown = (code: number): void => {
    if (tearingDown) return;
    tearingDown = true;
    killAgent();
    void endSession(baseUrl).finally(() => {
      removeSeedFile();
      process.exit(code);
    });
  };
  const onSignal = (): void => {
    teardown(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await runRelaySession(baseUrl, inject, registerDeath, quiet);
  teardown(0);
}

// The window can stay open indefinitely while the human decides, so the wait
// must survive a transient SSE drop (a brief tool-server restart, a half-open
// socket). Bounded by CONSECUTIVE failed reconnects — reset whenever a live
// stream delivers an event — so a permanently-gone server still gives up.
const AGENT_CHOICE_MAX_RECONNECTS = 60;

/**
 * Wait for the human's agent pick, delivered over the SSE stream. Returns the
 * picked id, or null when the session ends (`session-end`) or the stream stays
 * unreachable past the reconnect budget.
 */
async function awaitAgentChoiceViaStream(
  baseUrl: string
): Promise<{ id: string; remember: boolean } | null> {
  const ac = new AbortController();
  let reconnects = 0;
  try {
    while (!ac.signal.aborted && reconnects <= AGENT_CHOICE_MAX_RECONNECTS) {
      try {
        for await (const ev of lensEvents(baseUrl, ac.signal, authHeaders)) {
          reconnects = 0; // a live stream — refill the transient-failure budget
          if (ev.event === "session-end") return null;
          if (ev.event === "agent-choice") {
            try {
              const payload = JSON.parse(ev.data) as { id?: unknown; remember?: unknown };
              if (payload && typeof payload.id === "string" && payload.id) {
                return { id: payload.id, remember: Boolean(payload.remember) };
              }
            } catch {
              /* malformed frame — keep waiting */
            }
          }
        }
        // Stream ended cleanly (server closed it / is restarting) — reconnect.
      } catch {
        // Transient stream/network error — reconnect.
      }
      reconnects++;
      if (ac.signal.aborted || reconnects > AGENT_CHOICE_MAX_RECONNECTS) break;
      await sleep(SSE_RECONNECT_MS);
    }
  } finally {
    ac.abort();
  }
  return null;
}

/**
 * Poll `ps` for a fallback session's tty, calling `onDeath` once it's confirmed
 * gone. New-window path only — the PTY path observes the child's exit directly.
 */
function pollSessionDeath(session: TerminalSession, onDeath: () => void): void {
  const spawnedAt = Date.now();
  let deathStreak = 0;
  const timer = setInterval(() => {
    if (Date.now() - spawnedAt <= SPAWN_GRACE_MS) return;
    if (!isSessionAlive(session)) {
      if (++deathStreak >= DEATH_CONFIRMATIONS) {
        clearInterval(timer);
        onDeath();
      }
    } else {
      deathStreak = 0;
    }
  }, LIVENESS_POLL_MS);
  timer.unref?.();
}

/**
 * Relay submitted feedback into the agent by PUSH: subscribe to the SSE stream
 * and inject each new round's summary. `inject` and `registerDeath` are the
 * terminal-specific seams the caller fills (PTY write + child exit, or
 * AppleScript write + `ps` poll). Returns once the agent dies; reconnects the
 * stream while it lives.
 */
export async function runRelaySession(
  baseUrl: string,
  inject: (text: string) => boolean,
  registerDeath: (onDeath: () => void) => void,
  quiet: boolean
): Promise<void> {
  const log = (s: string): void => {
    if (!quiet) process.stdout.write(s);
  };
  const ac = new AbortController();
  let alive = true;
  const stop = (): void => {
    if (!alive) return;
    alive = false;
    ac.abort();
  };

  registerDeath(() => {
    log("\n  Agent exited.\n");
    stop();
  });

  // Baseline: a stale outcome from a previous session must not fire on launch.
  let lastCompletedAt = 0;
  try {
    const seed = await fetchOutcomeOnce(baseUrl);
    if (seed) lastCompletedAt = seed.completedAt;
  } catch {
    /* tolerate — the first pushed outcome past `now` will still relay */
  }

  while (alive && !ac.signal.aborted) {
    try {
      for await (const ev of lensEvents(baseUrl, ac.signal, authHeaders)) {
        if (!alive) break;
        if (ev.event === "session-end") return;
        if (ev.event !== "outcome") continue;
        let outcome: LensOutcome | null = null;
        try {
          outcome = JSON.parse(ev.data) as LensOutcome;
        } catch {
          continue;
        }
        if (outcome && outcome.status === "completed" && outcome.completedAt > lastCompletedAt) {
          lastCompletedAt = outcome.completedAt;
          const ok = inject(formatLensFeedback(outcome));
          if (ok) {
            const n = outcome.selections.filter((s) => s.chosenVariant).length;
            log(`  → relayed feedback to the agent (${n} pick(s)).\n`);
          } else {
            log("  ! could not reach the agent (it may have exited).\n");
          }
        }
      }
      // Stream ended cleanly (server closed it) — reconnect while the agent lives.
    } catch {
      // Transient stream/network error — reconnect while the agent lives.
    }
    if (alive && !ac.signal.aborted) await sleep(SSE_RECONNECT_MS);
  }
}

// The tool-server's reason (e.g. why a remote client was refused), not just the status.
async function httpErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return `HTTP ${res.status}: ${body.error}`;
  } catch {
    /* not JSON */
  }
  return `HTTP ${res.status}`;
}

async function fetchOutcomeOnce(baseUrl: string): Promise<LensOutcome | null> {
  const res = await fetch(`${baseUrl}/preview/outcome`, {
    cache: "no-store",
    headers: authHeaders,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { outcome: LensOutcome | null };
  return body.outcome && body.outcome.status === "completed" ? body.outcome : null;
}

async function endSession(baseUrl: string): Promise<void> {
  try {
    await fetch(`${baseUrl}/preview/cli-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ active: false }),
    });
  } catch {
    /* best-effort cleanup */
  }
}
