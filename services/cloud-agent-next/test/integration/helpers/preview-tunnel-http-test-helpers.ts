import { reset } from 'cloudflare:test';
import { afterEach, expect } from 'vitest';
import { previewRequest } from './preview-tunnel-peer.js';
import {
  connectTunnelPeer,
  newTunnelIdentity,
  previewTunnelStub,
  type PreviewTunnelStub,
  type TunnelPeer,
} from './preview-tunnel-peer.js';

export function registerPreviewTunnelHttpCleanup(): void {
  afterEach(async () => {
    await reset();
  });
}

export const encoder = new TextEncoder();

export async function connectedTunnel(): Promise<{
  stub: PreviewTunnelStub;
  peer: TunnelPeer;
  allocationId: string;
}> {
  const { sandboxId, allocationId } = newTunnelIdentity();
  const stub = previewTunnelStub(sandboxId, allocationId);
  const peer = await connectTunnelPeer(stub, allocationId);
  return { stub, peer, allocationId };
}

/** One GET through the tunnel, answered by the peer; proves the tunnel still works. */
export async function roundTrip(stub: PreviewTunnelStub, peer: TunnelPeer, allocationId: string) {
  const pending = stub.fetch(previewRequest('/still-open', { allocationId }));
  const open = await peer.takeType('open');
  expect(open.open.path).toBe('/still-open');
  peer.respond(open.stream, 200, 'ok');
  const response = await pending;
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('ok');
}

export async function expectFailure(
  response: Response,
  status: number,
  text: string
): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(text);
}
