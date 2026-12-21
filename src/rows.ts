import type { Executor } from "./client.js";
import { TmuxReplyFormatError } from "./errors.js";
import { commandLine, executeLine, type Words } from "./native-command.js";
import { textField, readFreeText } from "./protocol/free-text.js";
import { recordFields, recordFormat } from "./protocol/record.js";

// [LAW:types-are-the-program] Keys belong to the caller. Even a numeric tmux
// expression has a string result, including the distinct values "0" and "".
export type Fields = Readonly<Record<string, string>>;
export type Row<F extends Fields> = { readonly [K in keyof F]: string };

const aliases = ["ls", "lsb", "lsc", "lscm", "lsk", "lsp", "lsw"];

// [LAW:domain-language] Only listings take a generated record format here.
// Leave targets, filter expressions and option parsing to tmux.
function listingWords([command, ...args]: Words, format: string): Words {
  if (!/^list-[a-z-]+$/.test(command) && !aliases.includes(command))
    throw new TypeError("rows expects a tmux list command and its arguments");
  return [command, ...args, "-F", format];
}

export async function rows<F extends Fields>(
  client: Executor,
  listing: Words,
  fields: F,
): Promise<readonly Row<F>[]> {
  const columns = Object.entries(fields);
  // [LAW:one-source-of-truth] An empty first field keeps %end and %error
  // out of the control protocol's first column, even with no named fields.
  const format = recordFormat([
    "",
    ...columns.map(([, expr]) => textField(expr)),
  ]);
  const command = commandLine(listingWords(listing, format));
  const output = await executeLine(client, command);
  return output.map((line, index) => {
    const malformed = () =>
      new TmuxReplyFormatError(command, output, `row ${index + 1}`);
    // [LAW:parse-dont-validate] Never return a partial listing as a success.
    const record = recordFields(line);
    if (record?.[0] !== "" || record.length !== columns.length + 1)
      throw malformed();
    return Object.fromEntries(
      columns.map(([key], i) => {
        const value = readFreeText(record[i + 1]);
        if (value === undefined) throw malformed();
        return [key, value];
      }),
    ) as Row<F>;
  });
}
