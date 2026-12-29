// src/window-terminal/react/index.tsx
//
// `@promptctl/tmux-control-mode-js/window-terminal/react` — `<WindowTerminal>`,
// a thin React shell over `mountWindowTerminal`.
//
// [LAW:one-source-of-truth] The terminal owns every behaviour; this only maps
//   React's lifecycle onto it. Identity (connection, window, history) mounts a
//   new terminal; each setting (sizing, xterm) goes through `update` alone,
//   so a new value for one never touches the other (which may have been set
//   through the ref); the addons are read at mount; the callbacks and the
//   forwarded ref are read through refs, so a new function each render
//   neither remounts nor resubscribes.

import { forwardRef, useEffect, useRef, type ForwardedRef } from "react";
import {
  mountWindowTerminal,
  type Sizing,
  type WindowTerminal as Terminal,
  type WindowTerminalError,
  type WindowTerminalOptions,
  type WindowTerminalState,
  type XtermAddons,
  type XtermOptions,
} from "../index.js";
import { DEFAULT_SIZING } from "../options.js";

export interface WindowTerminalProps {
  readonly connection: WindowTerminalOptions["connection"];
  readonly window: WindowTerminalOptions["window"];
  readonly history?: number;
  readonly sizing?: Sizing;
  readonly xterm?: XtermOptions;
  /** Read when the terminal mounts; a new factory does not remount it. */
  readonly addons?: XtermAddons;
  readonly onState?: (state: WindowTerminalState) => void;
  readonly onError?: (error: WindowTerminalError) => void;
  readonly className?: string;
}

function assign<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref !== null) ref.current = value;
}

export const WindowTerminal = forwardRef<Terminal, WindowTerminalProps>(
  function WindowTerminal(props, ref) {
    const host = useRef<HTMLDivElement>(null);
    const terminal = useRef<Terminal | null>(null);
    const activeError = useRef<{
      callback: WindowTerminalProps["onError"];
    } | null>(null);
    const latest = useRef(props);
    latest.current = props;
    const { connection, window, history, sizing, xterm } = props;

    useEffect(() => {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const element = host.current!;
      const t = mountWindowTerminal(element, {
        connection,
        window,
        history,
        sizing: latest.current.sizing,
        xterm: latest.current.xterm,
        addons: latest.current.addons,
      });
      terminal.current = t;
      const offState = t.onState((s) => latest.current.onState?.(s));
      const error: { callback: WindowTerminalProps["onError"] } = {
        callback: undefined,
      };
      activeError.current = error;
      t.onError((e) => error.callback?.(e));
      return () => {
        offState();
        // The terminal detaches error listeners after reporting size cleanup.
        // This mount keeps its own callback through that final outcome.
        activeError.current = null;
        t.dispose();
        terminal.current = null;
      };
    }, [connection, window, history]);

    const { onError } = props;
    useEffect(() => {
      if (activeError.current !== null) activeError.current.callback = onError;
    }, [onError, connection, window, history]);

    // The ref has its own lifetime: a new ref gets the terminal and the old
    // one is cleared, as React does for a DOM ref, without remounting. React
    // runs every cleanup before any setup, so a remount clears, then assigns.
    useEffect(() => {
      assign(ref, terminal.current);
      return () => assign(ref, null);
    }, [ref, connection, window, history]);

    // A prop is the whole setting: one taken away is the default.
    useEffect(() => {
      terminal.current?.update({ sizing: sizing ?? DEFAULT_SIZING });
    }, [sizing]);
    useEffect(() => {
      terminal.current?.update({ xterm: xterm ?? {} });
    }, [xterm]);

    return <div ref={host} className={props.className} />;
  },
);
