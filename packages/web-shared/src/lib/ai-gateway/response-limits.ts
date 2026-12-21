/** Upper bound on a non-streamed upstream response body, in bytes. */
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** Upper bound on the raw bytes of a single SSE line and of one unfinished SSE event. */
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;
/** Upper bound on a decoded upstream chunk processed per SSE slice, in bytes. */
export const SSE_DECODE_CHUNK_BYTES = 16 * 1024;

/** An upstream body read that stopped because it exceeded a gateway byte limit. */
export class ResponseBodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`The upstream response body exceeded the gateway's ${limit}-byte limit.`);
    this.name = 'ResponseBodyTooLargeError';
    this.limit = limit;
  }
}

export function utf8ByteLength(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdfff) return 2;
  return 3;
}

export type SseFrameLimitState = {
  afterCR: boolean;
  lineBytes: number;
  frameBytes: number;
  lineIsComment: boolean;
  lineHasPayload: boolean;
};

export function createSseFrameLimitState(): SseFrameLimitState {
  return {
    afterCR: false,
    lineBytes: 0,
    frameBytes: 0,
    lineIsComment: false,
    lineHasPayload: false,
  };
}

/**
 * Advances the line and event-frame raw-byte counters over `text`, including CR/LF terminators.
 * Returns the index of the first character that pushes a line or non-comment frame beyond
 * `MAX_SSE_EVENT_BYTES`, or -1 otherwise.
 */
export function findSseFrameLimitExceeded(state: SseFrameLimitState, text: string): number {
  const overLimit = () =>
    state.lineBytes > MAX_SSE_EVENT_BYTES || state.frameBytes > MAX_SSE_EVENT_BYTES;
  const finishLine = () => {
    if (!state.lineHasPayload && !state.lineIsComment) state.frameBytes = 0;
    state.lineBytes = 0;
    state.lineIsComment = false;
    state.lineHasPayload = false;
  };

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // A CR ends its line; any following byte other than LF starts a new line.
    if (code !== 10 && state.afterCR) {
      state.afterCR = false;
      finishLine();
    }
    if (code === 10) {
      state.lineBytes += 1;
      if (!state.lineIsComment) state.frameBytes += 1;
      state.afterCR = false;
      if (overLimit()) return i;
      finishLine();
      continue;
    }
    if (code === 13) {
      state.lineBytes += 1;
      if (!state.lineIsComment) state.frameBytes += 1;
      if (overLimit()) return i;
      state.afterCR = true;
      continue;
    }
    if (state.lineBytes === 0 && code === 58) state.lineIsComment = true;
    state.lineHasPayload = true;
    const bytes = utf8ByteLength(code);
    state.lineBytes += bytes;
    if (!state.lineIsComment) state.frameBytes += bytes;
    if (overLimit()) return i;
  }
  return -1;
}
