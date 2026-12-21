import { describe, expect, test } from '@jest/globals';
import {
  MAX_SSE_EVENT_BYTES,
  createSseFrameLimitState,
  findSseFrameLimitExceeded,
} from '@kilocode/web-shared/lib/ai-gateway/response-limits';

describe('findSseFrameLimitExceeded', () => {
  test('counts CRLF terminators against the raw-byte line limit', () => {
    const line = `data: ${'a'.repeat(MAX_SSE_EVENT_BYTES - 'data: '.length - 2)}`;

    expect(findSseFrameLimitExceeded(createSseFrameLimitState(), `${line}\r\n`)).toBe(-1);
    expect(findSseFrameLimitExceeded(createSseFrameLimitState(), `${line}a\r\n`)).not.toBe(-1);
  });

  test('counts CRLF terminators of short lines against the event-frame limit', () => {
    const frame = 'a\r\n'.repeat(MAX_SSE_EVENT_BYTES / 3 + 1);

    expect(findSseFrameLimitExceeded(createSseFrameLimitState(), frame)).not.toBe(-1);
  });

  test('resets the frame on a blank CRLF line but not on a CRLF comment', () => {
    const dataLine = `data: ${'a'.repeat(600_000)}\r\n`;

    expect(
      findSseFrameLimitExceeded(createSseFrameLimitState(), `${dataLine}: keepalive\r\n${dataLine}`)
    ).not.toBe(-1);
    expect(
      findSseFrameLimitExceeded(createSseFrameLimitState(), `${dataLine}\r\n${dataLine}`)
    ).toBe(-1);
  });
});
