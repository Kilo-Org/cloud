import { createIs } from 'typia';
import type { ModelRequest, ModelUsage, StopReason } from '../../../core/model.js';

/**
 * What one streamed event says, when it says anything.
 *
 * A signature arrives on its own event, after the thinking and with no text,
 * because that is how a provider streams it.
 *
 * `redacted` is thinking the provider encrypted rather than showed. It has no
 * text at all, and it is a kind of its own so that nothing can render its bytes
 * as words by mistake.
 *
 * The first three are a `ModelEvent` as they stand, so a part reaches the caller
 * unchanged and no conversion sits on the per-token path.
 *
 * The last three are not, and cannot be. A tool call arrives in pieces on every
 * shape — the name first, then the arguments a fragment at a time — and no
 * shape sends the same pieces as another. So each shape reports the pieces it
 * has and the gateway collects them into one `toolCall`, which is the only form
 * anything above the transport ever sees. See `openCall` in the gateway.
 *
 * `callEnd` closes whatever call is open. Two shapes send an event that means
 * exactly that; the third closes a call by starting the next one or by ending
 * the stream, so it sends none and the gateway closes it either way.
 */
type WirePart =
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'reasoning'; readonly text: string; readonly signature?: string }
  | { readonly kind: 'redacted'; readonly data: string }
  | {
      readonly kind: 'callStart';
      readonly id: string;
      readonly name: string;
      /** Identifies interleaved remote tool calls within one response. */
      readonly key?: string;
      /**
       * Arguments the opening frame already carried. One shape puts the name
       * and the first fragment on the same frame, and a reader that returns one
       * part per frame has nowhere else to put it.
       */
      readonly text?: string;
    }
  | {
      readonly kind: 'callArguments';
      readonly text: string;
      readonly key?: string;
      readonly name?: string;
    }
  | { readonly kind: 'callEnd'; readonly key?: string; readonly emptyArguments?: string };

/**
 * One gateway shape. A wire maps a request onto a body and maps the reply back.
 * `toBody` throws when a shape cannot carry what it was given; the caller wraps
 * it.
 *
 * A stream event is an edge, so every reader below validates what it finds.
 * One event carries text, or reasoning, or token counts, or a stop reason, or
 * nothing at all.
 */
interface WireFrame {
  usage: Partial<ModelUsage> | undefined;
  stop: StopReason | undefined;
  model: string | undefined;
  part: WirePart | undefined;
}

interface Wire {
  readonly path: string;
  readonly toBody: (request: ModelRequest) => unknown;
  readonly toDelta: (event: unknown) => WirePart | undefined;
  /** Remote providers may interleave multiple tool fragments in one frame. */
  readonly toParts?: (event: unknown) => readonly WirePart[] | undefined;
  readonly isFailure?: (event: unknown) => boolean;
  readonly toUsage: (event: unknown) => Partial<ModelUsage> | undefined;
  readonly toModel?: (event: unknown) => string | undefined;
  /** Absent until the event that says why the model stopped. */
  readonly toStop: (event: unknown) => StopReason | undefined;
  /**
   * Optional single-pass reader. It writes every field of `frame` on every
   * call so nothing from an earlier frame can survive, and avoids the
   * per-shape validators when one combined check succeeded.
   */
  readonly readFrame?: (event: unknown, frame: WireFrame) => void;
}

/**
 * Reads a stop reason a shape reports by name. A name the table does not hold
 * is `unknown` rather than nothing: the model did stop, and this package
 * simply has no word for why. No name at all is nothing, because that frame
 * was not the one that said.
 */
const stopFrom =
  (reasons: Readonly<Record<string, StopReason>>) =>
  (named: string | null | undefined): StopReason | undefined =>
    named === null || named === undefined ? undefined : (reasons[named] ?? 'unknown');

/**
 * A failure the provider reported after the answer started.
 *
 * All three shapes mark one the same way, with an `error` object on the frame,
 * so it is read once here rather than per shape. Anthropic's streaming
 * reference says so outright: the API may send an error in the event stream,
 * such as an `overloaded_error` that would have been a 529 had the call not
 * been streamed. Letting the frame pass ends the stream on `done` and stores a
 * fragment as a whole answer.
 *
 * The responses shape is the exception: it carries the failure one level down,
 * as `response.error` on a `response.failed` frame, or as a bare
 * `{ type: 'response.failed', response: { status: 'failed' } }` frame, and some
 * providers send a bare `{ type: 'error', message }` frame instead of an error
 * object. All of these shapes are read here.
 *
 * Only an `error` object counts. That shape reports `error: null` inside
 * `response` on every call that worked, and null is not an object, so a reply
 * that succeeded does not match.
 */
type FailureEvent =
  | { error: { message?: string; type?: string } }
  | { response: { error: { message?: string; code?: string } } }
  | { type: 'error'; message: string }
  | { type: 'response.failed'; response: { status: 'failed' } };

const isFailure = createIs<FailureEvent>();

export type { Wire, WireFrame, WirePart };
export { isFailure, stopFrom };
