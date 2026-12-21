import { sleepOrAbort } from "./timing";

/** Mutable for tests only. */
export const FOCUS_WAIT_TIMING = { budgetMs: 1_500, pollMs: 100 };

/**
 * Repeats `ask` until `hasFocus` accepts its answer or the budget runs out, and
 * returns the last answer. The ax-service says at once that nothing has focus,
 * while an app can focus a field well after the tap on it.
 */
export async function askUntilFocused<T>(
  ask: () => Promise<T>,
  hasFocus: (answer: T) => boolean
): Promise<T> {
  const deadline = Date.now() + FOCUS_WAIT_TIMING.budgetMs;
  let answer = await ask();
  while (!hasFocus(answer) && Date.now() < deadline) {
    await sleepOrAbort(FOCUS_WAIT_TIMING.pollMs);
    answer = await ask();
  }
  return answer;
}
