import { createParser } from 'eventsource-parser';
import { ModelError } from '../../core/model.js';

/** The largest SSE line or frame this reader will buffer before failing. */
const maxSseFrameChars = 4 * 1024 * 1024;

interface SseScan {
  readonly max: number;
  readonly fail: () => never;
  frameChars: number;
  lineEmpty: boolean;
  afterCr: boolean;
  lf: number;
  cr: number;
}

type SseSink = (data: string) => void;
type SseFeed = (chunk: string, onData: SseSink) => void;

const nextBreak = (lf: number, cr: number, length: number): number => {
  if (lf === -1) {
    return cr === -1 ? length : cr;
  }
  if (cr === -1) {
    return lf;
  }
  return Math.min(lf, cr);
};

const advanceBreaks = (state: SseScan, chunk: string, next: number): void => {
  if (state.lf === next) {
    state.lf = chunk.indexOf('\n', next + 1);
  }
  if (state.cr === next) {
    state.cr = chunk.indexOf('\r', next + 1);
  }
};

const endLine = (state: SseScan): void => {
  if (state.lineEmpty) {
    state.frameChars = 0;
  } else {
    state.frameChars += 1;
    if (state.frameChars > state.max) {
      state.fail();
    }
  }
  state.lineEmpty = true;
};

const addChars = (state: SseScan, count: number): void => {
  if (count === 0) {
    return;
  }
  state.afterCr = false;
  state.lineEmpty = false;
  state.frameChars += count;
  if (state.frameChars > state.max) {
    state.fail();
  }
};

const stepBreak = (state: SseScan, char: number | undefined): void => {
  if (char === 10 && state.afterCr) {
    state.afterCr = false;
    return;
  }
  endLine(state);
  state.afterCr = char === 13;
};

const scan = (state: SseScan, chunk: string): void => {
  state.lf = chunk.indexOf('\n');
  state.cr = chunk.indexOf('\r');
  for (let index = 0; index < chunk.length;) {
    const next = nextBreak(state.lf, state.cr, chunk.length);
    addChars(state, next - index);
    if (next === chunk.length) {
      break;
    }
    stepBreak(state, chunk.codePointAt(next));
    index = next + 1;
    advanceBreaks(state, chunk, next);
  }
};

/**
 * Reads server-sent events. `eventsource-parser` holds the framing: a chunk may
 * stop in the middle of an event, a data field may run over several lines, and
 * a comment carries nothing.
 *
 * The feed holds state, so make one per stream. `[DONE]` is not part of the
 * event stream standard; it is how OpenAI marks the end, and it carries nothing.
 *
 * A provider that never sends a newline can make the parser hold an unbounded
 * line, and one that never sends a blank line can make it hold an unbounded
 * frame. Counting the characters since the last blank line bounds both and
 * fails the stream before feeding more than the limit.
 */
const sseFeed = (maxFrameChars = maxSseFrameChars): SseFeed => {
  const fail = (): never => {
    throw new ModelError({
      reason: 'stream',
      cause: `SSE frame exceeded ${maxFrameChars} characters`,
    });
  };
  const state: SseScan = {
    max: maxFrameChars,
    fail,
    frameChars: 0,
    lineEmpty: true,
    afterCr: false,
    lf: -1,
    cr: -1,
  };
  const target: { sink: SseSink | undefined } = { sink: undefined };
  const parser = createParser({
    onEvent: event => {
      const { data } = event;
      if (data !== '' && data !== '[DONE]') {
        target.sink?.(data);
      }
    },
  });
  return (chunk, onData) => {
    target.sink = onData;
    try {
      scan(state, chunk);
      parser.feed(chunk);
    } finally {
      target.sink = undefined;
    }
  };
};

const sseReader = (maxFrameChars = maxSseFrameChars): ((chunk: string) => readonly string[]) => {
  let events: string[] = [];
  const feed = sseFeed(maxFrameChars);
  const collect = (data: string): void => {
    events.push(data);
  };
  return chunk => {
    events = [];
    feed(chunk, collect);
    return events;
  };
};

export { sseFeed, sseReader };
export type { SseFeed };
