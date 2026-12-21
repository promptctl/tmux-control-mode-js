// src/protocol/free-text.ts
// A free-text format field written so its value fits one field of a
// tab-separated, one-line record, and the reverse of that writing.
// No runtime dependencies. Works in browser, Deno, Bun, Node.

import { latin1ToText } from "./byte-codec.js";

// One real backslash, tab and newline byte, used to build the `s///` pattern
// and replacement arguments below without hand-counting backslashes in a
// template literal: tmux's replacement-text parser consumes a backslash to
// escape the next character, so the JS-source backslash count and the
// wire-level count are not the same number. Verified against a real tmux 3.8.
const BACKSLASH = "\\";
const TAB = "\t";
const NEWLINE = "\n";

/**
 * `expr` with each backslash, tab and newline in its value written as `\\`,
 * `\t` and `\n`, so the value holds none of the three bytes and reads back
 * whole with {@link unescapeFreeTextField}. A tab would split the record's
 * fields; a newline ends a reply line or a `%subscription-changed`
 * notification (both confirmed live on tmux 3.8).
 *
 * The returned format holds a newline byte, the pattern of its last step, so
 * it reaches tmux only through `tmuxEscape`, which carries one.
 */
// [LAW:one-source-of-truth] `unescapeFreeTextField` below is the sole reverse
// of this encoding; the two only ever change together.
export function escapeFreeTextField(expr: string): string {
  // Backslash goes first, so a later step's backslash is never doubled. A
  // 2-byte pattern (one escaped backslash) with a 4-byte replacement (two
  // escaped backslash pairs) doubles every backslash in the value.
  const backslashes = `#{s/${BACKSLASH}${BACKSLASH}/${BACKSLASH.repeat(4)}/:${expr}}`;
  // Tab and newline are not ERE metacharacters, so each pattern is the byte
  // itself. Each 3-byte replacement is one escaped backslash pair (one literal
  // backslash) and a letter.
  const tabs = `#{s/${TAB}/${BACKSLASH}${BACKSLASH}t/:${backslashes}}`;
  return `#{s/${NEWLINE}/${BACKSLASH}${BACKSLASH}n/:${tabs}}`;
}

// [LAW:one-source-of-truth] Use the same text encoding for one reply and
// a live subscription. The empty literal makes even constant text an expression.
export function textField(format: string): string {
  // A literal closing brace outside a format becomes a delimiter when
  // nested in the escaping expression. Keep tmux's own #} and ## escapes.
  let depth = 0;
  const nested = format.replace(/#[#{}]|#$|}/g, (token) => {
    // tmux ignores a final unpaired #. Inside s/// it would quote our }.
    if (token === "#") return "";
    if (token === "#{") depth++;
    if (token === "}") {
      if (!depth) return "#}";
      depth--;
    }
    return token;
  });
  return escapeFreeTextField("#{l:}" + nested);
}

// The byte each escape letter stands for.
const ESCAPED: ReadonlyMap<string | undefined, string> = new Map([
  [BACKSLASH, BACKSLASH],
  ["t", TAB],
  ["n", NEWLINE],
]);

/**
 * The value {@link escapeFreeTextField} wrote: `\\`, `\t` and `\n` read back
 * as a backslash, a tab and a newline. Scanning left to right and consuming
 * one pair per backslash keeps a run of escapes unambiguous whatever precedes
 * it.
 *
 * @returns undefined for a backslash the escape never writes: one before any
 *   other character, or at the end.
 */
// [LAW:parse-dont-validate] The escape writes every backslash as a pair, so a
//   lone one means the field was not written by it.
export function unescapeFreeTextField(field: string): string | undefined {
  let out = "";
  for (let i = 0; i < field.length; i++) {
    const ch = field[i];
    if (ch !== BACKSLASH) {
      out += ch;
      continue;
    }
    const escaped = ESCAPED.get(field[++i]);
    if (escaped === undefined) return undefined;
    out += escaped;
  }
  return out;
}

/**
 * A field {@link escapeFreeTextField} wrote, as text: the escape read back,
 * then tmux's bytes decoded from the latin1 they arrive in.
 *
 * @returns undefined when the escape did not write the field.
 */
// [LAW:one-source-of-truth] Use this reader for byte-container replies.
//   Decoded text needs only unescapeFreeTextField.
export function readFreeText(field: string): string | undefined {
  const bytes = unescapeFreeTextField(field);
  return bytes === undefined ? undefined : latin1ToText(bytes);
}
