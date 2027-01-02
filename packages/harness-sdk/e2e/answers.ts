import { Stream } from 'effect';
import type { AskOptions } from '../src/core/ask.js';
import { promptedOf } from '../src/core/compact.js';
import type { SessionHandle } from '../src/core/handle.js';
import type { ModelUsage } from '../src/core/model.js';

/** What one question answered, and what it was charged. */
interface Answer {
  readonly said: string;
  readonly usage: ModelUsage | undefined;
  readonly prompted: number;
}

/** Folds a session's answer stream into its words and its counts. */
const ask = (session: SessionHandle, text: string, options?: AskOptions) =>
  Stream.runFold(
    session.ask(text, options),
    (): Answer => ({ said: '', usage: undefined, prompted: 0 }),
    (held, event) =>
      event.kind === 'delta'
        ? { ...held, said: held.said + event.text }
        : event.kind === 'done'
          ? { ...held, usage: event.usage, prompted: promptedOf(event.usage) }
          : held
  );

export type { Answer };
export { ask };
