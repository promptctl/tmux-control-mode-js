// examples/web-multiplexer/web/components/CaptureControls.tsx
//
// What every recording demo shows of its capture: the phase badge, the
// Record / Stop / New recording controls, the notes on how a recording ended
// and which panes went unseeded, and the stage a demo shows before it has a
// recording to review.
//
// [LAW:one-source-of-truth] The five recording views read one capture
//   lifecycle (`RecordingCapture`), so they show it through one component.

import type { ReactNode } from "react";
import { observer } from "mobx-react-lite";
import { Badge, Button, Group, Text } from "@mantine/core";
import type {
  CaptureEnd,
  CapturePhase,
  RecordingCapture,
  UnseededPane,
} from "../recording-capture.ts";

/** `m:ss.t` — minutes:seconds.tenths. */
export function formatTime(ms: number): string {
  const totalSec = ms / 1000;
  const min = Math.floor(totalSec / 60);
  const sec = Math.floor(totalSec % 60);
  const tenths = Math.floor((ms % 1000) / 100);
  return `${min}:${sec.toString().padStart(2, "0")}.${tenths}`;
}

const PHASE_BADGE: Record<
  CapturePhase<unknown>["kind"],
  { readonly color: string; readonly label: string }
> = {
  idle: { color: "gray", label: "ready to record" },
  seeding: { color: "grape", label: "capturing scrollback…" },
  recording: { color: "red", label: "● recording" },
  review: { color: "green", label: "review" },
  failed: { color: "red", label: "capture failed" },
};

/** The capture's badge, controls and notes, for a view's header row. */
export const CaptureControls = observer(function CaptureControls({
  capture,
  ready,
}: {
  capture: RecordingCapture<unknown>;
  ready: boolean;
}) {
  const phase = capture.phase;
  return (
    <>
      <PhaseBadge phase={phase} ready={ready} />
      {phase.kind === "recording" ? (
        <Group gap="xs">
          <Button size="xs" color="red" onClick={() => capture.stopRecording()}>
            Stop ⏹
          </Button>
          <Badge variant="light" color="gray">
            {formatTime(phase.elapsedMs)}
          </Badge>
        </Group>
      ) : (
        <Group gap="xs">
          <Button
            size="xs"
            color="red"
            disabled={!ready || phase.kind === "seeding"}
            onClick={() => capture.startRecording()}
          >
            Record ●
          </Button>
          {(phase.kind === "review" || phase.kind === "failed") && (
            <Button size="xs" variant="default" onClick={() => capture.reset()}>
              New recording
            </Button>
          )}
        </Group>
      )}
      <CaptureNotes phase={phase} />
    </>
  );
});

function PhaseBadge({
  phase,
  ready,
}: {
  phase: CapturePhase<unknown>;
  ready: boolean;
}) {
  if (!ready)
    return (
      <Badge variant="light" color="yellow">
        bridge connecting
      </Badge>
    );
  const s = PHASE_BADGE[phase.kind];
  return (
    <Badge
      variant={phase.kind === "recording" ? "filled" : "light"}
      color={s.color}
    >
      {s.label}
    </Badge>
  );
}

/** Why the capture failed, how its recording ended, and the panes it holds no
 *  seed for. [LAW:no-silent-failure] */
function CaptureNotes({ phase }: { phase: CapturePhase<unknown> }) {
  switch (phase.kind) {
    case "idle":
    case "seeding":
      return null;
    case "failed":
      return <Note>{phase.reason}</Note>;
    case "recording":
      return <UnseededNote unseeded={phase.unseeded} />;
    case "review":
      return (
        <>
          <EndNote ended={phase.frozen.ended} />
          <UnseededNote unseeded={phase.frozen.unseeded} />
        </>
      );
  }
}

function EndNote({ ended }: { ended: CaptureEnd }) {
  switch (ended.kind) {
    case "stopped":
      return null;
    case "limit":
      return <Note>recording hit the size cap and auto-stopped</Note>;
    case "feed-ended":
      return (
        <Note>
          recording ended where the firehose did ({ended.reason}): nothing after
          it was captured
        </Note>
      );
  }
}

function UnseededNote({ unseeded }: { unseeded: readonly UnseededPane[] }) {
  if (unseeded.length === 0) return null;
  return (
    <Note>
      {unseeded.length} pane{unseeded.length === 1 ? "" : "s"} not seeded:{" "}
      {unseeded.map((p) => `%${p.paneId} (${p.reason})`).join(", ")}
    </Note>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <Text size="xs" c="orange">
      {children}
    </Text>
  );
}

/**
 * What a view shows in place of its review: a prompt before recording, the
 * live counter while recording, the reason a capture failed. In review it
 * shows `review()`.
 */
export const CaptureStage = observer(function CaptureStage({
  capture,
  ready,
  idle,
  recording,
  review,
}: {
  capture: RecordingCapture<unknown>;
  ready: boolean;
  /** The prompt before anything is recorded. */
  idle: ReactNode;
  /** What to do while recording, after the live counter. */
  recording: ReactNode;
  review: () => ReactNode;
}) {
  if (!ready) return <Centered>Connecting to bridge…</Centered>;
  const phase = capture.phase;
  switch (phase.kind) {
    case "idle":
      return <Centered>{idle}</Centered>;
    case "seeding":
      return <Centered>Capturing every pane&apos;s scrollback…</Centered>;
    case "recording":
      return (
        <Centered>
          ● Recording {formatTime(phase.elapsedMs)} — {recording}
        </Centered>
      );
    case "failed":
      return <Centered>The capture failed: {phase.reason}</Centered>;
    case "review":
      return review();
  }
});

export function Centered({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        padding: "0 var(--mantine-spacing-md)",
      }}
    >
      <Text c="dimmed" size="sm">
        {children}
      </Text>
    </div>
  );
}
