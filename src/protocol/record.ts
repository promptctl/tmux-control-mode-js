// src/protocol/record.ts
// A record: format fields each followed by a tab, as tmux writes them in one
// reply line or one subscription value, and the reverse.
// No runtime dependencies. Works in browser, Deno, Bun, Node.

/** The format of a record: each field followed by a tab. */
export function recordFormat(fields: readonly string[]): string {
  return fields.map((field) => `${field}\t`).join("");
}

/** Remove the trailing carriage returns from a formatted transport record. */
export function stripTransportCR(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x0d) end--;
  return text.slice(0, end);
}

/**
 * The fields of the records `text` holds, in order, or undefined when it does
 * not end with a field's tab. A trailing `\r` run is a CRLF transport's
 * residue (see `parser.ts`'s `feed()`): every field ends at its tab, so the
 * strip can never take a field's own `\r`.
 */
// [LAW:single-enforcer] Every record a format of `recordFormat` makes is read
//   here, a reply line and a subscription value alike.
export function recordFields(
  text: string,
  fieldCount?: number,
): string[] | undefined {
  const fields = stripTransportCR(text).split("\t");
  return fields.pop() === "" &&
    (fieldCount === undefined || fields.length === fieldCount)
    ? fields
    : undefined;
}
