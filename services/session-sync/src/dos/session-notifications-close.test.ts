import { describe, expect, it } from 'vitest';

import { sendableCloseCode, sendableCloseReason } from './SessionNotificationsDO';

describe('notification close frames', () => {
  it.each([
    [1000, 1000],
    [1001, 1001],
    [1003, 1003],
    [1007, 1007],
    [1011, 1011],
    [1014, 1014],
    [4001, 4001],
    [4999, 4999],
    [1004, 1000],
    [1005, 1000],
    [1006, 1000],
    [1015, 1000],
    [2999, 1000],
    [5000, 1000],
  ])('maps %i to a sendable close code %i', (code, expected) => {
    expect(sendableCloseCode(code)).toBe(expected);
  });

  it('keeps a short reason and cuts a long one to 123 bytes on a character boundary', () => {
    expect(sendableCloseReason('Ticket expired')).toBe('Ticket expired');

    const kept = sendableCloseReason('é'.repeat(100));
    expect(new TextEncoder().encode(kept).byteLength).toBe(122);
    expect(kept).toBe('é'.repeat(61));

    // A four-byte character that would cross the limit is dropped whole, never split.
    expect(sendableCloseReason('a'.repeat(120) + '😀')).toBe('a'.repeat(120));
  });
});
