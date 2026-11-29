// src/mobx/variable.ts
// The name of one tmux format variable or option, as `variable(name)` reads
// it: `#{name}`, never a format expression.

declare const variableName: unique symbol;

/**
 * A tmux format variable (`pane_current_command`, `window_zoomed_flag`) or
 * option (`status-right`, `@my-option`) name, from {@link parseVariableName}.
 */
export type VariableName = string & { readonly [variableName]: true };

// A user option's `@` and then letters, digits, `_` and `-`: every tmux
// format variable and option name, and nothing that tmux's format parser
// reads as syntax.
const VARIABLE_NAME = /^@?[A-Za-z0-9_-]+$/;

/**
 * `name` as a {@link VariableName}.
 *
 * @throws RangeError when `name` is not `@?[A-Za-z0-9_-]+`.
 */
// [LAW:parse-dont-validate] The one way text becomes a VariableName, so every
//   name a feed puts into `#{…}` is a bare variable: no consumer text can make
//   a subscription run a format expression or a `#()` job.
export function parseVariableName(name: string): VariableName {
  if (!VARIABLE_NAME.test(name)) {
    throw new RangeError(
      `a variable name is @?[A-Za-z0-9_-]+: ${JSON.stringify(name)}`,
    );
  }
  return name as VariableName;
}
