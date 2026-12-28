import * as worker from '@kilocode/worker-utils/websocket-close';
import { describe, expect, it, vi } from 'vitest';
import * as shared from './websocket-close.js';

const codes = [
  1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1011, 1014, 1015, 2999, 3000, 4999, 5000,
];
const reasons = ['', 'heartbeat timeout', 'é'.repeat(100), 'a'.repeat(120) + '😀', 'a'.repeat(200)];

function fakeSocket(close: (code?: number, reason?: string) => void = () => {}) {
  return { close } as unknown as WebSocket;
}

describe('websocket-close copies', () => {
  it('normalizes every close code the same way as the shared helper', () => {
    for (const code of codes)
      expect(shared.sendableCloseCode(code)).toBe(worker.sendableCloseCode(code));
  });

  it('truncates every reason the same way as the shared helper', () => {
    for (const reason of reasons)
      expect(shared.sendableCloseReason(reason)).toBe(worker.sendableCloseReason(reason));
  });

  it('closes sockets with the same sanitized frame and tolerates already-closed sockets', () => {
    for (const code of codes) {
      for (const reason of reasons) {
        const sharedClose = vi.fn();
        const workerClose = vi.fn();
        shared.closeWebSocketQuietly(fakeSocket(sharedClose), code, reason);
        worker.closeWebSocketQuietly(fakeSocket(workerClose), code, reason);
        expect(sharedClose.mock.calls).toEqual(workerClose.mock.calls);
      }
    }

    const throwing = () =>
      vi.fn(() => {
        throw new Error('InvalidStateError');
      });
    const sharedDead = throwing();
    const workerDead = throwing();
    expect(() => shared.closeWebSocketQuietly(fakeSocket(sharedDead), 1011, 'error')).not.toThrow();
    expect(() => worker.closeWebSocketQuietly(fakeSocket(workerDead), 1011, 'error')).not.toThrow();
    expect(sharedDead.mock.calls).toEqual(workerDead.mock.calls);
  });
});
