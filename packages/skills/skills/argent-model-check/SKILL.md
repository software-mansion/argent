---
name: argent-model-check
description: Model-check an app flow with TLA+ and confirm the bugs it predicts on a device. Use when the user asks for model checking, TLA+, or formal verification of a flow, or to update or re-check a model in .argent/models.
---

# Model-check an app flow

> **Prerequisite: feature flag.** The `argent model` command is behind the `model-checking` flag (off by default). Run `argent enable model-checking` once before using it.

Write a small TLA+ model of one flow. TLC, the TLA+ checker, tries every order of events and returns a counterexample for each rule that breaks. The model restates the code, so a counterexample is a prediction. It becomes a bug when Argent replays it and the app breaks the rule.

Say "the model predicts" until a replay confirms it. Never call the app verified: TLC checks the model, not the code.

## Check that the flow fits

- **Good fit**: async work that can be interrupted, repeated, or overlap, such as sign-in, checkout, sync, uploads, or offline edits.
- **Poor fit**: layout, copy, or a flow with one path. Say so and use `argent-create-e2e`.

Model one flow at a time. A replay also needs the app on a device from `list-devices`, connected to a test backend. Without a device, do steps 1 to 5 and report predictions only.

## Workflow

1. **Look for an existing model** in `.argent/models/`. If the flow has one, follow [Update a model](#update-a-model).
2. **Read the code** of the flow: its state, what starts and cancels each request, what happens on success, error, and cancellation, and what the user sees.
3. **Write `rules.md`** with the [rules and assumptions](#write-rulesmd). Tell the user where it is and continue.
4. **Write the model and run TLC** with one rule per run. Read [Write the model](references/write-model.md) first.
5. **Check each counterexample against the code** before you replay it. For each step, find the line that allows it. If the code prevents a step, fix the model and run TLC again. Group counterexamples with the [same cause](references/write-model.md#find-every-cause). Continue with the one that is easiest to replay: its result shows on the screen, and it needs only a slow answer.
6. **Replay it on the device** with a control sequence, then get the verdict. Read [Replay a counterexample](references/replay.md) first.
7. **Act on the [verdict](#act-on-the-verdict)**, update the results in `rules.md`, and [report](#report).

## Files

Keep each model in the app's repository, in `.argent/models/<flow>/`:

| File                         | Content                                                      |
| ---------------------------- | ------------------------------------------------------------ |
| `rules.md`                   | Rules, assumptions, and results in plain words, for the user |
| `<Flow>.tla`                 | The model and its rules                                      |
| `<RuleName>.cfg`             | TLC settings for one rule                                    |
| `<RuleName>-<Case>.cfg`      | The same rule with one cause turned off                      |
| `Replay.tla`, `Replay-*.cfg` | The sequences to replay, from the state the device starts in |
| `<Flow>Trace.tla`, `.cfg`    | How the model follows a recording                            |
| `<flow>.argent.mjs`          | How to do each action and read each value in the app         |
| `traces/`                    | Counterexamples from TLC                                     |
| `evidence/<name>/`           | The recording and screenshots of a replay                    |
| `report.mjs`                 | The words of the report                                      |
| `out/`                       | What the commands write. Git ignores it                      |

Put scripts that the mapping uses beside it. If Git ignores `.argent/` in this repository, tell the user that the model won't be committed.

## Commands

| Task                    | Command                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------- |
| Check a rule            | `argent model check <Flow>.tla --config <RuleName>.cfg`                             |
| Save the counterexample | Add `--save-trace traces/<name>.json`                                               |
| Replay it               | `argent model replay traces/<name>.json --device <udid>`                            |
| Get the verdict         | `argent model validate <Flow>Trace.tla out/<name>/recording.json --rule <RuleName>` |
| Write the report        | `argent model report`                                                               |

Paths are relative to the current directory. TLC needs Java 11 or later. Argent downloads TLC on the first run.

## Write rules.md

The user reads this file to see what you decided, and corrects it by editing it or by naming an ID in chat. Write for someone who doesn't know TLA+. Describe what the user of the app sees, not variables.

Use this format:

```markdown
# <Flow>: rules and assumptions

<Two sentences: how to correct a rule, here or in chat by its ID, and how to add one in plain words.>

## Rules

### R1: <sentence>

- Source: <source>
- In the model: `<RuleName>`
- Result: <result>

## Assumptions

- A1: <sentence>. Source: <symbol and file, or "assumed">

## Left out

- <what the model doesn't cover>

## Where the model comes from

Commit: `<sha>`

| In the model | In the code            |
| ------------ | ---------------------- |
| `<Action>`   | `<symbol>` in `<file>` |
```

- **Source** says who decided: `user`, `documented` with the place (a spec, test, comment, or UI text), or `assumed` when you inferred it. Don't write `documented` for what the code happens to do.
- **Result** is `not checked`, `holds in the model`, `predicted to break`, or `confirmed on <device>, <date>`.
- For a broken rule, add three lines under the result: the steps in the user's words, the cause in the code, and the evidence.
- **IDs** are permanent. Never reuse or renumber one.
- Repeat each rule's ID and sentence in a comment above its definition in the model.
- List every guard you took from the UI, and everything about the server that you couldn't read in the code, as an assumption.
- Write 3 to 6 rules. Take them from what the app promises: what it reports is true, nothing is lost or done twice, and it doesn't stay stuck.

The user's version wins. If the sentence in `rules.md` differs from the one in the model, the user changed it: update the model, set the source to `user`, and check again. Give a new rule without an ID the next one. Remove a deleted rule from the model. If you think a rule from the user is wrong, say why and keep it.

## Act on the verdict

A replay ends in one of three cases. Check them in this order:

| Case                          | How you know                                                                                                         | What to do                                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The replay proves nothing** | `replay` or `validate` exits with 2, the control breaks the rule, or the replay missed the moment that the bug needs | Don't change the model. Fix the device, the backend, or the mapping, and replay again. After three failures, report the bug as unconfirmed.                      |
| **The model is wrong**        | The replay hit that moment, and `validate` exits with 0 for the counterexample or with 1 for either recording        | Find the code that the model gets wrong, update the model, and go back to step 4.                                                                                |
| **The bug is in the app**     | `validate` exits with 3 for the counterexample and with 0 for the control                                            | Don't change the model. Copy `recording.json` and the `step-*.png` files of both replays to `evidence/<name>/`, record a regression test, and [report](#report). |

- **The moment that the bug needs** is usually short, such as after the server got a request and before the app gets the answer. Check in the app that the replay hit it. For example, a request whose answer was lost waits to be sent again. An exit code of 0 doesn't show that.
- **Change the model only to match the code.** If you can't find the code that explains the difference, look for a problem in the replay instead.
- **A wrong model doesn't rule out the bug.** If the rule still breaks after the update, replay the new counterexample.

**Regression test.** Don't add the generated `replay.yaml` to the user's suite. It waits for the wrong result, so it passes while the bug exists and fails after the fix. Record a separate test with `argent-create-e2e` that does the same steps and asserts the rule at the end. The recorder doesn't save a check that fails, so add that one to the file by hand. Run the test once on the current build to see it fail for the right reason, and tell the user that it fails until the bug is fixed.

Fix the app only if the user asks, and only after you write the report. `argent model report` checks the recordings against the current model, so it can't confirm a bug that the model no longer has. Copy `out/report.html` to `evidence/<name>/` to keep it.

After a fix, follow [Update a model](#update-a-model) and replay the same counterexample. `replay` should exit with 1, because the app no longer shows the bug. The rule should hold in the model, and the regression test should pass.

## Update a model

1. Compare `rules.md` with the model and apply what the user changed.
2. Run `git diff <commit in rules.md> -- <files in its table>`. For each change, decide whether an action, a guard, or an assumption is still right. Update the model and the commit.
3. If the model changed, run every rule again. If it didn't, skip TLC: it doesn't read the code, so the same model gives the same result.
4. Validate the recordings in `evidence/` again. A rejected recording means that the model no longer allows what the app did when it was recorded. That is expected after a fix. Otherwise, the model is wrong.
5. Replay again if a rule newly breaks or the code of a confirmed bug changed.

## Report

If you replayed a bug, write the report as a page. Read [Write the report](references/report.md) first. Then give the user:

- the path to the page
- each confirmed bug in one sentence, with the rule's ID and how likely it is in normal use. If the rule's source is `assumed`, say that it's a bug only if the user agrees with the rule
- the regression test and its current result
- predictions that aren't confirmed, and why
- the path to `rules.md` and the IDs of the assumed rules, so that the user can correct them

Without a replay, report in chat only. Give the numbered steps of each prediction in the user's words and the cause in the code.
