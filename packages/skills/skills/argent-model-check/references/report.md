# Write the report

`argent model report` writes one HTML page for the whole model to `out/report.html`. For each bug, it shows how the model breaks the rule as a chart, the same steps in the app as screenshots, and a run in which the rule holds. The steps have the same numbers in the chart and in the app.

The command draws the chart from TLC and validates each recording again. A bug counts as confirmed only if its recording breaks the rule and the recording of its control keeps it. You write the words, in `report.mjs` in the model's folder.

## What the command reads

| File                                      | Used for                                                   |
| ----------------------------------------- | ---------------------------------------------------------- |
| `report.mjs`                              | The words                                                  |
| `rules.md`                                | The rules, their sources, what is left out, and the commit |
| `traces/<name>.json`, `Replay-<name>.cfg` | The chart. Use the same `<name>` for a sequence everywhere |
| `evidence/<name>/`                        | `recording.json` and the `step-*.png` files of the replay  |

A bug without `evidence/<name>/` is reported as a prediction, with its chart only.

## Write report.mjs

Its default export is an object with these keys:

| Key     | Value                                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `title` | What was checked                                                                                                          |
| `state` | Function from the variables of a state to its name in the chart. `null` leaves the state out                              |
| `step`  | Function from an action's name and the variables before and after it to the name of the step. `null` leaves its arrow out |
| `bugs`  | A list with one object for each bug, the most serious first                                                               |

Each bug has these keys:

| Key             | Value                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------- |
| `rule`          | The rule's ID in `rules.md`                                                               |
| `name`          | The name of the sequence that breaks it                                                   |
| `control`       | The name of the sequence that keeps it                                                    |
| `title`         | What goes wrong for the user, in one sentence                                             |
| `cause`         | Why it happens, in words that don't need the code                                         |
| `code`          | A list of the places in the code, as `file:line`                                          |
| `proof`         | How the replay shows the bug, if the last screenshot can't, such as a value on the server |
| `forced`        | What the replay forced, such as a delay, with the real numbers                            |
| `likelihood`    | How likely it is in normal use, and why                                                   |
| `state`, `step` | Optional. Replace the shared ones for this bug                                            |

## Name states and steps

- **Say what the user sees or does.** Don't use the names of variables or actions.
- **Put the screen on the first line** of a state's name. Put what matters behind it on the next lines, such as a request that is still running.
- **States with the same name are one box.** Leave out what doesn't matter for this bug. If the whole model doesn't fit, the command draws only the two sequences.
- **Every step should lead to another box.** The command warns about a step that stays in the same box, because the chart can't show it. Name what the step changed.
- **Name the broken state by what is wrong**, so that the red box explains the bug by itself.

## Check it before you hand it over

1. Run `argent model report` in the model's folder. It exits with 1 if a bug isn't confirmed, and says why. Don't work around that: replay again, or report the bug as a prediction.
2. Open the page and look at it. Check that each chart ends in the right box, that each screenshot shows what its step says, and that no test data or secret is visible that shouldn't be shared.
3. Give the user the path. The page is one file, so they can send it. Git ignores `out/`. Use `--output <file>` to write it somewhere else.
