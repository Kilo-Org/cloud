import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { PREVIEW_TOO_MANY_STREAMS_TEXT } from '../../src/preview-tunnel/failures.js';
import {
  PREVIEW_TUNNEL_LIMITS,
  type PreviewTunnel,
} from '../../src/preview-tunnel/preview-tunnel-do.js';

import {
  encodePreviewTunnelFrame,
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_MAX_HTTP_STREAMS,
  PREVIEW_TUNNEL_WINDOW_BYTES,
} from '../../src/shared/preview-tunnel-protocol.js';
import {
  connectTunnelPeer,
  previewRequest,
  setTunnelLimits,
} from './helpers/preview-tunnel-peer.js';
import { waitFor } from './wait-for.js';
import {
  connectedTunnel,
  expectFailure,
  registerPreviewTunnelHttpCleanup,
  roundTrip,
} from './helpers/preview-tunnel-http-test-helpers.js';

registerPreviewTunnelHttpCleanup();

describe('PreviewTunnel stream admission', () => {
  it('counts completed unread responses across repeated tunnel replacement', async () => {
    const { stub, peer, allocationId } = await connectedTunnel();
    await setTunnelLimits(stub, { http: { capacity: 2, maxWaiters: 0, waitMs: 1_000 } });
    const held: Response[] = [];
    for (let index = 0; index < 2; index += 1) {
      const pending = runInDurableObject(stub, async (instance: PreviewTunnel) => {
        const response = await instance.fetch(previewRequest('/unread', { allocationId }));
        held.push(response);
        return response.status;
      });
      const open = await peer.takeType('open');
      peer.send({ type: 'head', stream: open.stream, head: { status: 200, headers: [] } });
      expect(await pending).toBe(200);
      // Complete inside the DO so transport buffering cannot consume the held body.
      await runInDurableObject(stub, async (instance: PreviewTunnel, state) => {
        const socket = state.getWebSockets('tunnel')[0];
        if (socket === undefined) throw new Error('Expected the admitted tunnel');
        const bytes = new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES).fill(index + 1);
        for (let sent = 0; sent < PREVIEW_TUNNEL_WINDOW_BYTES; sent += bytes.length) {
          await instance.webSocketMessage(
            socket,
            encodePreviewTunnelFrame({ type: 'data', stream: open.stream, bytes }).buffer
          );
        }
        await instance.webSocketMessage(
          socket,
          encodePreviewTunnelFrame({ type: 'end', stream: open.stream }).buffer
        );
      });
    }
    let replacement = peer;
    for (let index = 0; index < 3; index += 1) {
      replacement = await connectTunnelPeer(stub, allocationId);
      await expectFailure(
        await stub.fetch(previewRequest('/blocked', { allocationId })),
        503,
        PREVIEW_TOO_MANY_STREAMS_TEXT
      );
      expect(replacement.opens).toBe(0);
    }
    await runInDurableObject(stub, async () => {
      const actual = new Uint8Array(await held[0].arrayBuffer());
      expect(actual).toEqual(new Uint8Array(PREVIEW_TUNNEL_WINDOW_BYTES).fill(1));
    });
    await roundTrip(stub, replacement, allocationId);
    await runInDurableObject(stub, async () => {
      await held[1].body?.cancel();
    });
  });

  it('answers busy when the slots and the wait queue are full', async () => {
    const { stub, peer, allocationId } = await connectedTunnel();
    await setTunnelLimits(stub, {
      http: { capacity: 1, maxWaiters: 0, waitMs: 1_000 },
    });
    const first = stub.fetch(previewRequest('/first', { allocationId }));
    const open = await peer.takeType('open');
    const busy = await stub.fetch(previewRequest('/second', { allocationId }));
    expect(busy.headers.get('Retry-After')).toBe('1');
    await expectFailure(busy, 503, PREVIEW_TOO_MANY_STREAMS_TEXT);
    peer.respond(open.stream, 200, 'first');
    expect(await (await first).text()).toBe('first');
  });

  it('lets a request wait for a slot, and answers busy when the wait ends', async () => {
    const { stub, peer, allocationId } = await connectedTunnel();
    await setTunnelLimits(stub, {
      http: { capacity: 1, maxWaiters: 4, waitMs: 300 },
    });
    const first = stub.fetch(previewRequest('/first', { allocationId }));
    const firstOpen = await peer.takeType('open');
    const timedOut = await stub.fetch(previewRequest('/late', { allocationId }));
    await expectFailure(timedOut, 503, PREVIEW_TOO_MANY_STREAMS_TEXT);

    await setTunnelLimits(stub, {
      http: { capacity: 1, maxWaiters: 4, waitMs: 5_000 },
    });
    const waiting = stub.fetch(previewRequest('/waiting', { allocationId }));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(peer.opens).toBe(1);
    peer.respond(firstOpen.stream, 200, 'first');
    expect(await (await first).text()).toBe('first');
    const waitingOpen = await peer.takeType('open');
    expect(waitingOpen.open.path).toBe('/waiting');
    peer.respond(waitingOpen.stream, 200, 'waited');
    expect(await (await waiting).text()).toBe('waited');
  });

  it('serves 200 concurrent requests with at most 128 open streams', async () => {
    const { stub, peer, allocationId } = await connectedTunnel();
    expect(PREVIEW_TUNNEL_LIMITS.http.capacity).toBe(PREVIEW_TUNNEL_MAX_HTTP_STREAMS);
    const total = 200;
    const responses = Array.from({ length: total }, (_, index) =>
      stub.fetch(previewRequest(`/module/${index}.js`, { allocationId }))
    );
    // Hold every head until the cap is reached: the other requests must wait.
    const held: number[] = [];
    for (let index = 0; index < PREVIEW_TUNNEL_MAX_HTTP_STREAMS; index += 1) {
      held.push((await peer.takeType('open', undefined, 15_000)).stream);
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(peer.opens).toBe(PREVIEW_TUNNEL_MAX_HTTP_STREAMS);

    let answered = 0;
    const answerAll = (async () => {
      for (const stream of held) peer.respond(stream, 200, `m${stream}`);
      answered = held.length;
      while (answered < total) {
        const open = await peer.takeType('open', undefined, 15_000);
        peer.respond(open.stream, 200, `m${open.stream}`);
        answered += 1;
      }
    })();
    const bodies = await Promise.all(
      responses.map(async pending => {
        const response = await pending;
        expect(response.status).toBe(200);
        return response.text();
      })
    );
    await answerAll;
    expect(bodies.every(body => body.startsWith('m'))).toBe(true);
    expect(peer.opens).toBe(total);
    await waitFor(() => expect(peer.closeInfo()).toBeNull());
  });
});
