import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

import { sendableCloseCode, sendableCloseReason } from '@kilocode/worker-utils/websocket-close';
import { getSessionNotificationsDOStub } from './SessionNotificationsDO';
import { testEnv } from '../../test/helpers';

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

  it('closes notification sockets with sanitized frames and tolerates dead transports', async () => {
    const userID = crypto.randomUUID();
    const stub = getSessionNotificationsDOStub(testEnv, userID);
    await runInDurableObject(stub, instance => {
      const close = (
        instance as unknown as {
          close(ws: WebSocket, state: unknown, code: number, reason: string): void;
        }
      ).close.bind(instance);
      const makeState = () => ({
        ticket: {},
        rateAt: 0,
        rateCount: 0,
        closed: false,
      });

      const ws = {
        serializeAttachment: vi.fn(),
        close: vi.fn(),
      } as unknown as WebSocket;
      close(ws, makeState(), 1005, 'a'.repeat(120) + '😀');
      expect(ws.close).toHaveBeenCalledWith(1000, 'a'.repeat(120));

      const deadState = makeState();
      const deadWs = {
        serializeAttachment: vi.fn(),
        close: vi.fn(() => {
          throw new Error('Already closed');
        }),
      } as unknown as WebSocket;
      expect(() => close(deadWs, deadState, 1011, 'Transport unavailable')).not.toThrow();
      expect(deadWs.close).toHaveBeenCalledWith(1011, 'Transport unavailable');
      expect(deadState.closed).toBe(true);
    });
  });
});
