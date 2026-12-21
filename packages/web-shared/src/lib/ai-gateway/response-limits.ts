/** Upper bound on a non-streamed upstream response body, in bytes. */
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** Upper bound on a single SSE line and on one unfinished SSE event, in bytes. */
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;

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
};

export function createSseFrameLimitState(): SseFrameLimitState {
  return { afterCR: false, lineBytes: 0, frameBytes: 0, lineIsComment: false };
}

/**
 * Advances the line and event-frame byte counters over `text`. Returns the index of the first
 * character that pushes a line or non-comment frame beyond `MAX_SSE_EVENT_BYTES`, or -1 otherwise.
 */
export function findSseFrameLimitExceeded(state: SseFrameLimitState, text: string): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (state.afterCR) {
        state.afterCR = false;
        continue;
      }
      if (state.lineBytes === 0) state.frameBytes = 0;
      state.lineBytes = 0;
      state.lineIsComment = false;
      continue;
    }
    if (state.afterCR) state.afterCR = false;
    if (code === 13) {
      if (state.lineBytes === 0) state.frameBytes = 0;
      state.lineBytes = 0;
      state.lineIsComment = false;
      state.afterCR = true;
      continue;
    }
    if (state.lineBytes === 0 && code === 58) state.lineIsComment = true;
    const bytes = utf8ByteLength(code);
    state.lineBytes += bytes;
    if (!state.lineIsComment) state.frameBytes += bytes;
    if (state.lineBytes > MAX_SSE_EVENT_BYTES || state.frameBytes > MAX_SSE_EVENT_BYTES) {
      return i;
    }
  }
  return -1;
}
