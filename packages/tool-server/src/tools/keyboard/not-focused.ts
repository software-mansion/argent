import { FAILURE_CODES } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";

export function textNotFocusedError(stage: string): InvalidToolInputError {
  return new InvalidToolInputError(
    "Nothing that takes text has keyboard focus, so nothing was typed. Tap the text field " +
      "first, then call keyboard again.",
    {
      error_code: FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED,
      failure_stage: stage,
      error_kind: "validation",
    }
  );
}
