import { afterEach, describe, expect, it, vi } from 'vitest';
import { PREVIEW_TUNNEL_DATA_MAX_BYTES } from '../shared/preview-tunnel-protocol.js';
import { AckWait, PREVIEW_TUNNEL_RECENT_IDS, RecentIds, TunnelState } from './tunnel-state.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('RecentIds', () => {
  it('keeps at most its bound and forgets the oldest id first', () => {
    const recent = new RecentIds(PREVIEW_TUNNEL_RECENT_IDS);
    for (let id = 1; id <= PREVIEW_TUNNEL_RECENT_IDS + 10; id += 1) recent.add(id);
    expect(recent.size).toBe(PREVIEW_TUNNEL_RECENT_IDS);
    expect(recent.has(10)).toBe(false);
    expect(recent.has(11)).toBe(true);
    expect(recent.has(PREVIEW_TUNNEL_RECENT_IDS + 10)).toBe(true);
  });

  it('does not count an id twice', () => {
    const recent = new RecentIds(2);
    recent.add(1);
    recent.add(1);
    recent.add(2);
    expect(recent.has(1)).toBe(true);
    expect(recent.size).toBe(2);
  });
});

describe('TunnelState.sendEncoded', () => {
  it('sends an already encoded frame as-is', () => {
    const sent: Array<string | Uint8Array> = [];
    const socket = {
      send(data: string | Uint8Array) {
        sent.push(data);
      },
    } as unknown as WebSocket;
    const state = new TunnelState(socket, 1);
    const bytes = new Uint8Array([3, 0, 0, 0, 1]);
    expect(state.sendEncoded(bytes)).toBe(true);
    expect(sent).toEqual([bytes]);
  });
});

describe('TunnelState.send', () => {
  it('returns false when a frame cannot be encoded', () => {
    const sent: Array<string | Uint8Array> = [];
    const socket = {
      send(data: string | Uint8Array) {
        sent.push(data);
      },
    } as unknown as WebSocket;
    const state = new TunnelState(socket, 1);
    const frame = {
      type: 'data',
      stream: 1,
      bytes: new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES + 1),
    } as const;
    expect(state.send(frame)).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('AckWait', () => {
  it('returns an earlier ack at once', async () => {
    const ack = new AckWait();
    ack.ack();
    ack.fail();
    expect(await ack.wait(1_000)).toBe('acked');
  });

  it('wakes on a failure', async () => {
    const ack = new AckWait();
    const waiting = ack.wait(1_000);
    ack.fail();
    expect(await waiting).toBe('failed');
  });

  it('times out without a frame', async () => {
    vi.useFakeTimers();
    const ack = new AckWait();
    const waiting = ack.wait(3_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await waiting).toBe('timeout');
  });
});
