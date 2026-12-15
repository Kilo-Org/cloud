import { once } from 'node:events';
import { connect as netConnect, type Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  type AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { createVmEndpointServer } from './vm-endpoints.js';

const grant: AwsStackProxyGrant = {
  address: '127.0.0.1',
  instanceId: 'i-0123456789abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  audit: true,
  interceptedHosts: [],
};
const handle = 'header.payload.signature';

async function serve(granted: boolean) {
  const launch = vi.fn(async (_grant: AwsStackProxyGrant) => Response.json({ argv: ['wrapper'] }));
  const stopped = vi.fn(async (_grant: AwsStackProxyGrant) => {});
  const gitSign = vi.fn(
    async (_grant: AwsStackProxyGrant, _handle: string, _commitBytes: Uint8Array<ArrayBuffer>) =>
      new Response('-----BEGIN SSH SIGNATURE-----\narmor\n-----END SSH SIGNATURE-----\n', {
        status: 200,
      })
  );
  const lookup = vi.fn((source: string | undefined) =>
    granted && source?.endsWith('127.0.0.1') ? grant : undefined
  );
  const server = createVmEndpointServer({
    lookup,
    certificateAuthority: () => '-----BEGIN CERTIFICATE-----\n',
    launch,
    stopped,
    gitSign,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  const call = (
    path: string,
    method = 'GET',
    init: { body?: BodyInit; headers?: Record<string, string> } = {}
  ) => fetch(`http://127.0.0.1:${address.port}${path}`, { method, ...init });
  return { server, call, launch, stopped, gitSign };
}

describe('stack proxy VM endpoints', () => {
  it('bounds stalled connections per source so one source cannot block another source', async () => {
    const server = createVmEndpointServer({
      lookup: () => undefined,
      certificateAuthority: () => 'ca',
      launch: async () => new Response(null, { status: 500 }),
      stopped: async () => {},
      gitSign: async () => new Response(null, { status: 500 }),
      maxConnections: 4,
      maxConnectionsPerSource: 2,
    });
    server.listen(0);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const sockets: Socket[] = [];
    const loopback = (last: number) => [127, 0, 0, last].join('.');
    const firstSource = loopback(1);
    // Bind the client source explicitly: the destination alone does not
    // select which loopback source address the socket originates from.
    const openStalled = async (localAddress: string) => {
      const socket = netConnect({ host: firstSource, port: address.port, localAddress });
      sockets.push(socket);
      socket.on('error', () => {});
      await once(socket, 'connect');
      return socket;
    };
    const closedWithin = async (socket: Socket, ms: number) => {
      if (socket.closed || socket.destroyed) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          once(socket, 'close').then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    try {
      await openStalled(firstSource);
      await openStalled(firstSource);
      const excess = await openStalled(firstSource);
      expect(await closedWithin(excess, 2_000)).toBe(true);
      const other = await openStalled(loopback(2));
      expect(await closedWithin(other, 250)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
    }
  });

  it('serves the CA to any source and denies grant endpoints without a grant', async () => {
    const f = await serve(false);
    try {
      const ca = await f.call('/ca.pem');
      expect(ca.status).toBe(200);
      expect(await ca.text()).toContain('BEGIN CERTIFICATE');
      expect((await f.call('/launch')).status).toBe(403);
      expect((await f.call('/stopped', 'POST')).status).toBe(403);
      expect((await f.call('/other')).status).toBe(404);
      expect(f.launch).not.toHaveBeenCalled();
      expect(f.stopped).not.toHaveBeenCalled();
    } finally {
      f.server.close();
    }
  });

  it('serves the launch document and records a clean stop for the source grant', async () => {
    const f = await serve(true);
    try {
      const launch = await f.call('/launch');
      expect(launch.status).toBe(200);
      expect(launch.headers.get('cache-control')).toBe('no-store');
      expect(await launch.json()).toEqual({ argv: ['wrapper'] });
      expect(f.launch).toHaveBeenCalledWith(grant, expect.anything());
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
      expect(f.stopped).toHaveBeenCalledWith(grant, expect.anything());
      expect((await f.call('/stopped')).status).toBe(405);
      expect((await f.call('/launch', 'POST')).status).toBe(405);
    } finally {
      f.server.close();
    }
  });

  it('forwards one signed commit for the source grant and the presented bearer', async () => {
    const f = await serve(true);
    try {
      const body = 'tree ' + 'a'.repeat(40) + '\n\nmessage\n';
      const response = await f.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}`, 'content-type': 'application/octet-stream' },
        body,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('BEGIN SSH SIGNATURE');
      expect(f.gitSign).toHaveBeenCalledOnce();
      const [forwardedGrant, forwardedHandle, bytes] = f.gitSign.mock.calls[0];
      expect(forwardedGrant).toEqual(grant);
      expect(forwardedHandle).toBe(handle);
      expect(new TextDecoder().decode(bytes)).toBe(body);
    } finally {
      f.server.close();
    }
  });

  it('refuses a signing request without a grant, without a bearer, or with a foreign method', async () => {
    const denied = await serve(false);
    try {
      const response = await denied.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}` },
        body: 'commit',
      });
      expect(response.status).toBe(403);
      expect(denied.gitSign).not.toHaveBeenCalled();
    } finally {
      denied.server.close();
    }
    const granted = await serve(true);
    try {
      expect((await granted.call('/git-sign', 'POST', { body: 'commit' })).status).toBe(401);
      expect(
        (await granted.call('/git-sign', 'GET', { headers: { authorization: `Bearer ${handle}` } }))
          .status
      ).toBe(405);
      expect(
        (
          await granted.call('/git-sign', 'POST', {
            headers: { authorization: 'Basic abc' },
            body: 'commit',
          })
        ).status
      ).toBe(401);
      expect(granted.gitSign).not.toHaveBeenCalled();
    } finally {
      granted.server.close();
    }
  });

  it('refuses a declared body over the commit cap without reading it', async () => {
    const f = await serve(true);
    try {
      const response = await f.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}` },
        body: new Uint8Array(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES + 1),
      });
      expect(response.status).toBe(413);
      expect(f.gitSign).not.toHaveBeenCalled();
    } finally {
      f.server.close();
    }
  });

  it('bounds concurrent signing body reads per source and refuses the excess body', async () => {
    const f = await serve(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.gitSign.mockImplementation(async () => {
      await gate;
      return new Response(null, { status: 200 });
    });
    const request = () =>
      f.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}` },
        body: 'commit',
      });
    try {
      const first = request();
      const second = request();
      await vi.waitFor(() => expect(f.gitSign).toHaveBeenCalledTimes(2));
      const over = await f.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}` },
      });
      expect(over.status).toBe(429);
      expect(f.gitSign).toHaveBeenCalledTimes(2);
      release();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('refuses an empty body and maps a link refusal to its status', async () => {
    const f = await serve(true);
    try {
      expect(
        (await f.call('/git-sign', 'POST', { headers: { authorization: `Bearer ${handle}` } }))
          .status
      ).toBe(400);
      f.gitSign.mockResolvedValueOnce(new Response(null, { status: 429 }));
      const denied = await f.call('/git-sign', 'POST', {
        headers: { authorization: `Bearer ${handle}` },
        body: 'commit',
      });
      expect(denied.status).toBe(429);
    } finally {
      f.server.close();
    }
  });
});
