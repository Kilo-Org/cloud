import { describe, expect, it, vi } from 'vitest';
import {
  closeWebSocketQuietly,
  sendableCloseCode,
  sendableCloseReason,
} from './websocket-close.js';

function fakeSocket(close: (code?: number, reason?: string) => void = () => {}) {
  return { close } as unknown as WebSocket;
}

describe('sendableCloseCode', () => {
  it.each([
    [1000, 1000],
    [1001, 1001],
    [1003, 1003],
    [1007, 1007],
    [1011, 1011],
    [1014, 1014],
    [3000, 3000],
    [4999, 4999],
    [1004, 1000],
    [1005, 1000],
    [1006, 1000],
    [1015, 1000],
    [2999, 1000],
    [5000, 1000],
  ])('maps %i to %i', (code, expected) => {
    expect(sendableCloseCode(code)).toBe(expected);
  });
});

describe('sendableCloseReason', () => {
  it('keeps a reason inside the frame limit and cuts a longer one to 123 bytes', () => {
    expect(sendableCloseReason('heartbeat timeout')).toBe('heartbeat timeout');
    expect(sendableCloseReason('é'.repeat(100))).toBe('é'.repeat(61));
    // A four-byte character that would cross the limit is dropped whole, never split.
    expect(sendableCloseReason('a'.repeat(120) + '😀')).toBe('a'.repeat(120));
  });
});

describe('closeWebSocketQuietly', () => {
  it.each([1004, 1005, 1006, 1015, 2999, 5000])('closes with 1000 for unsendable code %i', code => {
    const close = vi.fn();
    closeWebSocketQuietly(fakeSocket(close), code, 'done');
    expect(close).toHaveBeenCalledExactlyOnceWith(1000, 'done');
  });

  it('sends a normalized code and a cut reason', () => {
    const close = vi.fn();
    closeWebSocketQuietly(fakeSocket(close), 1006, 'a'.repeat(200));
    expect(close).toHaveBeenCalledExactlyOnceWith(1000, 'a'.repeat(123));
  });

  it('swallows a close on a socket that is already gone', () => {
    const close = vi.fn(() => {
      throw new Error('InvalidStateError');
    });
    expect(() => closeWebSocketQuietly(fakeSocket(close), 1011, 'error')).not.toThrow();
    expect(close).toHaveBeenCalledOnce();
  });
});
