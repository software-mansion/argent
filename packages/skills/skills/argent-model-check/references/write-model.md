# Write the model

A model has variables (the state), actions (the steps that can happen), and rules (what must be true in every state). TLC starts from `Init`, applies every action of `Next` in every order, and checks the rules in each state it reaches.

## Choose what to model

- **State**: only what decides whether a rule holds. Use a few named values, such as `"none"`, `"expired"`, and `"valid"` for a token.
- **Requests**: model the start and the return as separate actions. Bugs come from what happens between them. Give each request a flag if it can be cancelled, because a cancelled request can still return.
- **Who acts**: include the user, the server, the network, and the system, such as the app going to the background or a timer.
- **What the user sees**: add a variable for a message or screen if a rule is about it. A rule can only use what the model has.
- **Guards**: allow an action only when the app does. A disabled button is a guard. A missing guard gives false counterexamples, and an extra guard hides real ones.

Model what the code does, including what looks wrong. Put what it should do in the rules.

## Lay out the module

- Define `vars`, `TypeOK`, `Init`, `Next`, and `Spec == Init /\ [][Next]_vars`. `TypeOK` lists the values that each variable can have.
- Comment every variable and constant in plain words.
- Put the rules at the end, each under a comment with its ID and sentence from `rules.md`.
- In each `.cfg`, set `SPECIFICATION Spec`, the constants, `INVARIANTS TypeOK <RuleName>`, and `CHECK_DEADLOCK FALSE`.

## Write each action

- `x'` is the value after the step. Every action must say what happens to every variable, so list the rest in `UNCHANGED`.
- Give each action its own name in `Next`. The name appears in the counterexample, and the mapping uses it. Put every guard inside the action. If one stands beside it in `Next`, TLC reports the step as `Next`.
- For an action on one of several things, use `\E x \in Set : Action(x)`.
- Comment each action with what happens in the app. Put the file and symbol in the table in `rules.md`.

## Write each rule

- Write a rule as a condition on one state, listed under `INVARIANTS`. The replay's verdict can't check `PROPERTY`, `<>`, or `~>`.
- For "never gets stuck", say what must be true when nothing is pending: `<nothing pending> => <not loading>`.
- For "this never happens", add a variable that turns `TRUE` when it happens and stays `TRUE`.
- Prefer rules about what shows on the screen or in the test backend. A replay can only confirm what it can read.

Use one `.cfg` file per rule, because TLC stops at the first broken one.

## Find every cause

A rule can break for more than one reason, and TLC shows only the shortest one. After you find a cause, add a constant that turns it off, such as whether an answer can get lost, and check the rule again in `<RuleName>-<Case>.cfg`. If it still breaks, there is another cause. Rules that hold again when you turn off the same thing share that cause.

## Keep it small

Set constants to 2, or 3 if a rule needs it. Each extra item multiplies the number of states. If TLC runs for more than a minute, remove detail before you raise limits. Bound anything that grows, such as counters and queues, with a constant in the action's guard.

## Check that the model can fail

A rule can hold because the model does nothing. Before you trust a result, do these checks. Make temporary rules and changes in a copy of the model outside its folder.

1. Read the warning about actions that never happened. `check` prints it when every rule holds. Fix the action's guard or remove it.
2. For each rule that holds, check that its interesting case can happen. Run a rule that says the case never happens as the invariant. TLC must break it.
3. Break the model on purpose, for example by removing a guard that protects a rule, and check that the rule then breaks.

## Read the result

- **`Every rule in <file> holds`**: in every state, for these constants.
- **`Invariant <Rule> is violated`**: the steps that follow are the shortest sequence that breaks it. Each shows only what it changes. If `TypeOK` broke, the model has a mistake.
- **`Successor state is not completely specified`**: an action doesn't say what happens to a variable.
- **`Attempted to check equality of ...`**: a variable has values of different types, such as a string and a record. Give each variable one type. If it holds strings, use `"none"` for nothing.
