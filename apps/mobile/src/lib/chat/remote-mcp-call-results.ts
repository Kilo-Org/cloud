import { type RemoteMcpCallAnswered } from '@kilocode/harness-sdk/plugins/remote-mcp';

/**
 * The whole answer a call received, kept for the row that draws it.
 *
 * A transcript holds the text the model read; a view renders the server's own
 * content and structured result, which the harness hands over here because the
 * text does not carry them. What is kept is bounded twice — by how many answers
 * and by how many characters they hold — because this is the one place in the
 * app that holds a server's own payload after the call is over. A reopened
 * transcript draws its views from the text alone, so nothing waits on an answer
 * that has been evicted.
 */

const MAX_ANSWERS = 50;
const MAX_CHARS = 1_000_000;

const kept = new Map<
  string,
  { readonly answered: RemoteMcpCallAnswered; readonly chars: number }
>();
let keptChars = 0;

const OVERSIZED = new Error('oversized');

/**
 * An answer that cannot be measured is still kept and counted as one character,
 * so it is bounded by the answer count rather than evicted as oversized.
 */
// oxlint-disable anti-slop/no-runtime-typeof -- JSON.stringify hands the replacer arbitrary decoded result values, so sizing them has no static shape to narrow against
function charsOf(answered: RemoteMcpCallAnswered): number {
  let lowerBound = 0;
  try {
    return JSON.stringify(answered, function replacer(this: unknown, key: string, value: unknown) {
      if (typeof value === 'string') {
        lowerBound += value.length + 2;
      } else if (value !== null && typeof value === 'object') {
        lowerBound += 1;
      } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
        lowerBound += 1;
      }
      const emitted =
        value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';
      if (emitted && key !== '' && !Array.isArray(this)) {
        lowerBound += key.length + 3;
      }
      if (lowerBound > MAX_CHARS) {
        throw OVERSIZED;
      }
      return value;
    }).length;
  } catch (error) {
    return error === OVERSIZED ? Number.POSITIVE_INFINITY : 1;
  }
}
// oxlint-enable anti-slop/no-runtime-typeof

function forget(callId: string): void {
  const held = kept.get(callId);
  if (held !== undefined) {
    keptChars -= held.chars;
    kept.delete(callId);
  }
}

/**
 * Keeps one answer, evicting the oldest until the collected answers fit. An
 * answer that is over the cap on its own is not kept at all: the bound is what
 * keeps a server's payload out of the app's memory, and one payload larger than
 * all the others is exactly what it is for.
 */
export function rememberCallResult(answered: RemoteMcpCallAnswered): void {
  forget(answered.callId);
  const chars = charsOf(answered);
  if (chars > MAX_CHARS) {
    return;
  }
  kept.set(answered.callId, { answered, chars });
  keptChars += chars;
  for (const callId of kept.keys()) {
    const fits = kept.size <= MAX_ANSWERS && keptChars <= MAX_CHARS;
    if (fits) {
      return;
    }
    if (callId !== answered.callId) {
      forget(callId);
    }
  }
}

/** What a call answered, for the view that renders it; the text alone when it is gone. */
export function mcpCallResultOf(callId: string): RemoteMcpCallAnswered | undefined {
  return kept.get(callId)?.answered;
}

/** Drops every answer, as a sign-out or a changed server list does. */
export function forgetCallResults(): void {
  kept.clear();
  keptChars = 0;
}
