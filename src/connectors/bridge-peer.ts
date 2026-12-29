// An opaque handle allocated by the bridge roster. Transport code keeps
// the handle and passes it back to identify the same peer on each operation.

export interface Peer {
  /** Stable id for diagnostics. Membership is checked by object identity. */
  readonly id: number;
}
