import { readFlag } from "./flag.js";
import { escapeFreeTextField, readFreeText } from "./free-text.js";
import { recordFormat } from "./record.js";
import { parseResourceId } from "./targets.js";
import { parseUint } from "./uint.js";

export function numericId(
  name: "session_id" | "window_id" | "pane_id",
): string {
  return `#{s/^.//:#{${name}}}`;
}

// [LAW:one-source-of-truth] Both watchers use the same nesting, identity
// and focus fields. The demand-driven model reads details separately.
const base = {
  S: [numericId("session_id"), escapeFreeTextField("#{session_name}")],
  W: [numericId("window_id"), "#{window_index}", "#{window_active}"],
  P: [numericId("pane_id"), "#{pane_active}"],
};
type Kind = keyof typeof base;
type Extras = Record<Kind, readonly string[]>;
const narrow: Extras = { S: [], W: [], P: [] };

export function listingFormat(extra: Extras = narrow): string {
  const record = (k: Kind) => recordFormat([k, ...base[k], ...extra[k]]);
  return `#{S:${record("S")}#{W:${record("W")}#{P:${record("P")}}}}`;
}

interface Row {
  readonly id: number;
  readonly extra: readonly string[];
}
interface Session extends Row {
  readonly name: string;
  readonly windows: WindowLink[];
}
interface WindowLink extends Row {
  readonly index: number;
  readonly active: boolean;
  readonly panes: Pane[];
}
interface Pane extends Row {
  readonly active: boolean;
}

/** Parse a whole nested listing. A linked window occurs once in each session. */
export function listingRows(
  fields: readonly string[],
  extra: Extras = narrow,
): Session[] | undefined {
  const sessions: Session[] = [];
  let session: Session | undefined;
  let link: WindowLink | undefined;
  for (let i = 0; i < fields.length; ) {
    const k = fields[i++];
    if (k !== "S" && k !== "W" && k !== "P") return undefined;
    const end = i + base[k].length + extra[k].length;
    if (end > fields.length) return undefined;
    const id = parseResourceId(fields[i]);
    if (id === undefined) return undefined;
    const row = { id, extra: fields.slice(i + base[k].length, end) };
    if (k === "S") {
      const name = readFreeText(fields[i + 1]);
      if (name === undefined) return undefined;
      session = { ...row, name, windows: [] };
      sessions.push(session);
      link = undefined;
    } else if (k === "W") {
      const index = parseUint(fields[i + 1]),
        active = readFlag(fields[i + 2]);
      if (!session || index === undefined || active === undefined)
        return undefined;
      link = { ...row, index, active, panes: [] };
      session.windows.push(link);
    } else {
      const active = readFlag(fields[i + 1]);
      if (!link || active === undefined) return undefined;
      link.panes.push({ ...row, active });
    }
    i = end;
  }
  return sessions;
}
