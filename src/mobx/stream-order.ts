// src/mobx/stream-order.ts
// The order the model applies what it hears in: the order tmux wrote it.

import { runInAction } from "mobx";
import { throwAll } from "../errors.js";

/**
 * The one path by which the model applies what its connection delivers to
 * it: notifications, reports, and the answers to its own lines. Each is
 * applied, in a MobX action, once everything heard before it has been. While
 * a group of the model's lines is partly answered, what arrives waits for
 * the group's last answer, so a reaction sees the whole group or none of it,
 * with what tmux wrote between its answers applied in its place.
 */
// [LAW:single-enforcer] The one queue what tmux writes to the model's feeds
//   and seam passes through, so no write overtakes one tmux wrote before it.
//   A screen draws its pane's output, which the core delivers unheld, so it
//   follows the core's order instead: held, it would fall behind its output.
export class StreamOrder {
  private readonly waiting: (() => void)[] = [];
  // Answers still to come from the group partly answered.
  private unanswered = 0;
  private applying = false;

  /** Apply `apply` once everything heard before it has been applied. */
  hear(apply: () => void): void {
    this.waiting.push(apply);
    this.drain();
  }

  /**
   * A group of `size` lines, sent together: what each line's answer is
   * heard through, once per line. Made before the first line is sent, as a
   * connection may answer a line inside its send. The group holds from its
   * first answer, never before: what tmux wrote before that is applied as
   * it comes.
   */
  // A connection answers its lines in the order they were sent and each
  // exactly once, so one group's answers all come before the next's.
  group(size: number): (apply: () => void) => void {
    let answered = 0;
    return (apply) => {
      answered += 1;
      this.unanswered += answered === 1 ? size - 1 : -1;
      this.hear(apply);
    };
  }

  // [LAW:no-silent-failure] An apply that throws costs the applies after it
  //   nothing, and its error is raised to the caller of `hear` once they
  //   have run: the connection's delivery reports it.
  // [LAW:no-ambient-temporal-coupling] The applies run in an action of the
  //   drain's own, whoever calls it: inside the action of the read that
  //   brought them, or alone once the model has stopped listening.
  private drain(): void {
    // An apply that hears something leaves it to the drain already running.
    if (this.applying) return;
    this.applying = true;
    const errors: unknown[] = [];
    runInAction(() => {
      while (this.unanswered === 0) {
        const apply = this.waiting.shift();
        if (apply === undefined) break;
        try {
          apply();
        } catch (error) {
          errors.push(error);
        }
      }
    });
    this.applying = false;
    throwAll(errors, "the model's applies threw");
  }
}
