# Replay a counterexample

`argent model replay` turns a counterexample into an Argent e2e test, runs it, and records what it did and what the app showed. `argent model validate` then decides whether the app broke the rule.

## Prepare the app

- Use a test backend and test accounts. A replay does real actions, such as payments and deletions. Ask the user before you replay against production.
- Check that the build has the UI you need to read. Test builds sometimes turn off toasts and animations.
- A development build can send analytics to a real server. Point it somewhere harmless if the project has a setting for it.
- Do the sequence once by hand with Argent tools before you write the mapping. It shows wrong assumptions sooner than a script does.

## Get a sequence that the device can do

The counterexample can start in a state that the setup can't create or use an action that the replay can't cause. Write `Replay.tla`, which extends the model, with:

- the state that the setup brings the device to
- one specification for each sequence: that start state, and only the actions that you can cause or wait for
- one for the control: the same flow with nothing going wrong
- for the control, an invariant that says its normal end never happens. TLC breaks it and returns the sequence

Give each sequence a `Replay-<Name>.cfg` with its specification, the constants, the rule or the control's invariant, and `CHECK_DEADLOCK FALSE`. Save each sequence with `argent model check Replay.tla --config Replay-<Name>.cfg --save-trace traces/<Name>.json`.

Always replay the control. The rule must hold in it, which shows that the replay can tell a right result from a wrong one.

## Write the mapping

`<flow>.argent.mjs` is the only file that knows the app's UI. Its default export is an object with these keys. A step is one line of e2e YAML as a string. For the syntax, read [e2e YAML](../../argent-create-e2e/references/e2e-yaml.md).

| Key        | Value                                                                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reset`    | Steps that bring the app to a known screen and end requests that the last run left running                                                                                                                      |
| `setup`    | Steps from there to the start state in `Replay.tla`. Open the race window last                                                                                                                                  |
| `start`    | Function from the first state of the sequence to a record of the variables that the setup controls. Leave out sets, because they arrive as lists                                                                |
| `actions`  | One entry for each action name in the sequence. `steps(before, after)` returns its steps, and `event(before, after)` returns the gesture as `{ do, value }`, where `value` is optional                          |
| `observe`  | One entry for each variable that shows on the screen. `probes` has one entry for each value, written as text, with a condition in `when` or in `await` with a `timeout`. `default` is the value if none matches |
| `shutdown` | Steps that run at the end, also after a failure                                                                                                                                                                 |

- **An action that happens by itself**, such as a request that returns, has `steps` that return `[]` and no `event`.
- **`steps` and `event` get the states** before and after the action. Use them to pick the right row or account.
- **An `await` probe** waits for the value that the model expects next and saves a screenshot. Use one for the result that breaks the rule and for anything that shows briefly. A `when` probe looks once.
- **To read the test backend**, run a `script:` step in `prepare` that writes the value to `output`, and use `output: <path>, equals: "<value>"` as the `when` condition.
- **If a variable has one value for each item**, such as each request, define variables in `Replay.tla` for what the screen shows, and read those.
- **Each probe must match only its own value.** The replay stops if two match. If the screen was still changing, add `await: { idle: true }` to `prepare`.
- **`prepare`** in an `observe` entry opens the screen that shows the value. It's a list of steps or a function that gets `{ last }`, which is true after the last action. It runs after the `await` probe and before the `when` probes.
- **A conditional step** is an object with `when` and `steps`.
- **A condition**, in a probe or a conditional step, is a string without outer braces: `visible: { id: <id> }`.
- **Credentials** go in as `{{secret:NAME}}`.
- **A `script:` path** starts at the generated test in `out/<name>/`. For a file in the model's folder, write `../../<file>`.
- **Read every variable of the rule after the last action.** Otherwise nothing confirms that the app broke the rule. `replay` warns about a variable that it didn't read then.
- **A development build repeats errors in a banner** with the same text. Match something that only the app's own message has.
- **Record only what you saw.** Name the gesture, not the model's action: a tap can be more than one action.

Add `--no-run` to write `out/<name>/replay.yaml` without a device, then run `argent e2e check` on it.

## Open the race window

Most counterexamples need something to happen while a request is out.

- **Delay responses** with `network-conditions`. Set `latencyMs` longer than the steps and readings that must fit in the window. Each reading takes seconds, so read only what you need before the window closes. It works on iOS simulators, Android emulators, and Chromium, not on physical devices. Pass Metro's `port` if it isn't the default.
- **Lose an answer** by going offline while the answer is delayed. The request reaches the server, and the app sees a network error.
- **Every request is delayed by the same time.** If the counterexample needs one answer to overtake another, or an error from the server, make the test backend do it with a `script:` step.
- **Reset the delay** in `reset` and in `shutdown`. A failed run can leave it on and break the next sign-in.
- **End leftover requests** in `reset`. A request from the last run can return in this one and change the result. Going offline until they fail ends them.
- **Move the clock** for anything that expires. In a React Native development build, override `Date.now` with `debugger-evaluate` after `debugger-connect`.
- **Leave and return** with a `button` tool step for `home`, then a `launch-app` tool step.

If the app reacts at once although the delay is on, it probably has a path with no request, such as a cache. Look for it in the code and add it to the model.

## Write the trace spec

`<Flow>Trace.tla` extends the model and says how it follows a recording. `argent model validate` needs these names:

- **`Events`**, a constant: the sequence of recorded events. Each is a record with `kind` (`"do"` or `"see"`), `name`, and `value`. All three are strings, and `value` is `""` if there is none. Compare a number with `ToString`, from the `TLC` module. A boolean is recorded as `"true"` or `"false"`.
- **`Setup`**, a constant: the record that `start` in the mapping returned.
- **`followed`**, a variable: the number of events followed so far. It starts at 0.

Define:

- the start state: the variables from `Setup`, and nothing pending
- one action for each pair of a gesture and a model action that it can be. It takes the next `do` event, does the model's action, and adds 1 to `followed`
- one action for each variable that the mapping reads. It takes the next `see` event, requires that the variable has that value, and changes only `followed`
- one action for everything that the replay can't see, such as a request that returns. It leaves `followed` unchanged. If you miss one here, the model can't explain what the app did, and the verdict is wrong
- an `ASSUME` that every event has a known name, so that TLC stops at a mistyped one

In `<Flow>Trace.cfg`, set the specification, the model's constants, and `CHECK_DEADLOCK FALSE`. The command adds `Events` and `Setup`. Set limits higher than the recording needs.

## Get the verdict

1. Replay the counterexample and the control. Each writes `recording.json` and its screenshots to `out/<name>/`.
2. Read the exit code of each replay:

   | Exit code | Meaning                                                                                                      |
   | --------- | ------------------------------------------------------------------------------------------------------------ |
   | 0         | The app did what the model predicts, wherever it was read                                                    |
   | 1         | The app did something else. If the replay hit the moment that the bug needs, look for a mistake in the model |
   | 2         | The replay itself failed. Fix the step it names and replay again                                             |

3. If both replays finished, run `argent model validate` with `--rule <RuleName>` on both recordings:

   | Exit code | Meaning                                                                          |
   | --------- | -------------------------------------------------------------------------------- |
   | 0         | The model can explain the recording without breaking the rule                    |
   | 1         | The model can't explain the recording, so the model or a probe is wrong          |
   | 2         | No verdict. The message says why, such as a recording that never read the result |
   | 3         | Every explanation of the recording breaks the rule: the app broke it             |

A bug is confirmed when `validate` exits with 3 for the counterexample and with 0 for the control.

A verdict covers only what was recorded. A message that never showed leaves no event, and a recording has no times.
