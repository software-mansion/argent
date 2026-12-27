import { setTimeout as sleep } from "node:timers/promises";
import { pidIsAlive } from "../../utils/process-kill";
import { alertText } from "./guard";
import { stateOf, type MacApp } from "./screen";

const QUIT_WAIT_MS = 3_000;
const POLL_MS = 20;

/** The process that a step is about to tell to quit. */
export async function processOf(app: MacApp): Promise<number> {
  return (await app.api.connect()).pid;
}

/**
 * Waits for the process to end, and tells so. One that a question or unsaved work holds up
 * still runs, and the step has not done its work then.
 */
export async function requireQuit(app: MacApp, pid: number): Promise<string> {
  const deadline = Date.now() + QUIT_WAIT_MS;
  while (pidIsAlive(pid)) {
    const alert = (await stateOf(app).catch(() => undefined))?.alert;
    if (alert && pidIsAlive(pid)) {
      throw new Error(`${app.name} has not quit and still runs: ${alertText(alert)}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`${app.name} still runs ${QUIT_WAIT_MS / 1000} s after it was told to quit`);
    }
    await sleep(POLL_MS);
  }
  return `the ${app.name} that was running has quit`;
}
