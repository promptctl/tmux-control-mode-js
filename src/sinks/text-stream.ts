import { activePaneIds, decoderSink, finishPane } from "./decoder.js";
import type { BytesSink } from "../pane-output.js";

/**
 * Create a streaming UTF-8 decoder sink. Use a fresh sink for each attachment.
 *
 * One decoder per pane keeps characters intact across chunk boundaries even
 * when output from multiple panes interleaves. Each write passes its decoded
 * text to the handler, including empty strings. A gap discards the affected
 * decoder state. A pane's normal end emits any residual text for that pane.
 * The sink's end passes the remaining residual text together in one call,
 * including an empty string if there is none.
 *
 * The handler runs synchronously and must follow the `BytesSink` contract.
 *
 * @see BytesSink for the underlying sink contract.
 */
export function createTextStreamSink(
  handler: (text: string) => void,
): BytesSink {
  // [LAW:no-shared-mutable-globals] Each attachment owns its decoder history.
  const panes = new Map<number, TextDecoder>();
  let ended = false;
  return decoderSink({
    [activePaneIds]: () => panes.keys(),

    [finishPane](paneId): void {
      const decoder = panes.get(paneId);
      if (decoder === undefined) return;
      panes.delete(paneId);
      const tail = decoder.decode();
      if (tail.length > 0) handler(tail);
    },

    write({ paneId, data }): void {
      if (ended) return;
      let decoder = panes.get(paneId);
      if (decoder === undefined) {
        decoder = new TextDecoder();
        panes.set(paneId, decoder);
      }
      handler(decoder.decode(data, { stream: true }));
    },

    gap(paneId): void {
      if (paneId === undefined) panes.clear();
      else panes.delete(paneId);
    },

    end(): void {
      if (ended) return;
      ended = true;
      let tail = "";
      for (const decoder of panes.values()) tail += decoder.decode();
      panes.clear();
      handler(tail);
    },
  });
}
