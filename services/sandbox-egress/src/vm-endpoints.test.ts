import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  type AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import {
  createVmEndpointServer,
  isPrivilegedSourcePort,
  type UnprivilegedVmEndpointEvent,
} from './vm-endpoints.js';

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

async function serve(
  granted: boolean,
  options: {
    now?: () => number;
    onUnprivilegedPort?: (event: UnprivilegedVmEndpointEvent) => void;
    isPrivilegedPort?: (port: number | undefined) => boolean;
    useDefaultPortCheck?: boolean;
    requirePrivilegedSourcePort?: boolean;
  } = {}
) {
  const launch = vi.fn(async (_grant: AwsStackProxyGrant) => Response.json({ argv: ['wrapper'] }));
  const stopped = vi.fn(async (_grant: AwsStackProxyGrant) => {});
  const gitSign = vi.fn(
    async (_grant: AwsStackProxyGrant, _handle: string, _commitBytes: Uint8Array<ArrayBuffer>) =>
      new Response('-----BEGIN SSH SIGNATURE-----\narmor\n-----END SSH SIGNATURE-----\n', {
        status: 200,
      })
  );
  const otherGrant: AwsStackProxyGrant = { ...grant, address: '127.0.0.2' };
  const lookup = vi.fn((source: string | undefined) => {
    if (!granted) return undefined;
    if (source?.endsWith('127.0.0.1')) return grant;
    if (source?.endsWith('127.0.0.2')) return otherGrant;
    return undefined;
  });
  const server = createVmEndpointServer({
    now: options.now,
    onUnprivilegedPort: options.onUnprivilegedPort ?? (() => {}),
    isPrivilegedPort: options.useDefaultPortCheck
      ? undefined
      : (options.isPrivilegedPort ?? (() => true)),
    requirePrivilegedSourcePort: options.requirePrivilegedSourcePort,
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
  const callFrom = (localAddress: string, path: string, method = 'GET') =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: address.port, path, method, localAddress },
        res => {
          res.resume();
          res.once('end', () => resolve(res.statusCode ?? 0));
        }
      );
      req.once('error', reject);
      req.end();
    });
  return { server, call, callFrom, port: address.port, launch, stopped, gitSign };
}

describe('stack proxy VM endpoints', () => {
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

  it('bounds concurrent launch handlers per source without blocking other sources', async () => {
    const f = await serve(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.launch.mockImplementation(async (g: AwsStackProxyGrant) => {
      if (g.address === '127.0.0.1') await gate;
      return Response.json({ argv: ['wrapper'] });
    });
    try {
      const pending = [f.call('/launch'), f.call('/launch'), f.call('/launch'), f.call('/launch')];
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(4));
      expect((await f.call('/launch')).status).toBe(429);
      expect(f.launch).toHaveBeenCalledTimes(4);
      expect(await f.callFrom('127.0.0.2', '/launch')).toBe(200);
      release();
      for (const p of pending) expect((await p).status).toBe(200);
      expect((await f.call('/launch')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('bounds concurrent stopped handlers per source and releases slots on completion', async () => {
    const f = await serve(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.stopped.mockImplementation(async () => {
      await gate;
    });
    try {
      const pending = [
        f.call('/stopped', 'POST'),
        f.call('/stopped', 'POST'),
        f.call('/stopped', 'POST'),
        f.call('/stopped', 'POST'),
      ];
      await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledTimes(4));
      expect((await f.call('/stopped', 'POST')).status).toBe(429);
      expect(f.stopped).toHaveBeenCalledTimes(4);
      release();
      for (const p of pending) expect((await p).status).toBe(204);
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
    } finally {
      f.server.close();
    }
  });

  it('bounds concurrent ca.pem handlers for a busy source without blocking others', async () => {
    const f = await serve(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.launch.mockImplementation(async (g: AwsStackProxyGrant) => {
      if (g.address === '127.0.0.1') await gate;
      return Response.json({ argv: ['wrapper'] });
    });
    try {
      const pending = [f.call('/launch'), f.call('/launch'), f.call('/launch'), f.call('/launch')];
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(4));
      expect((await f.call('/ca.pem')).status).toBe(429);
      expect(await f.callFrom('127.0.0.2', '/ca.pem')).toBe(200);
      release();
      for (const p of pending) expect((await p).status).toBe(200);
      expect((await f.call('/ca.pem')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('releases in-flight slots when launch or stopped handlers reject', async () => {
    const f = await serve(true);
    try {
      for (let i = 0; i < 4; i++) {
        f.launch.mockRejectedValueOnce(new Error('launch failed'));
        expect((await f.call('/launch')).status).toBe(503);
      }
      expect((await f.call('/launch')).status).toBe(200);
      for (let i = 0; i < 4; i++) {
        f.stopped.mockRejectedValueOnce(new Error('stopped failed'));
        expect((await f.call('/stopped', 'POST')).status).toBe(503);
      }
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
    } finally {
      f.server.close();
    }
  });

  it('does not gain rate credit when the rate-limit clock moves backwards', async () => {
    let current = 10_000;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 20; i++) expect((await f.call('/launch')).status).toBe(200);
      current = 0;
      const limited = await f.call('/launch');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('1');
      current = 11_000;
      expect((await f.call('/launch')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('rate-limits launch bursts per source and recovers as credit refills', async () => {
    let current = 0;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 20; i++) expect((await f.call('/launch')).status).toBe(200);
      const limited = await f.call('/launch');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
      expect(await f.callFrom('127.0.0.2', '/launch')).toBe(200);
      current += 1_000;
      expect((await f.call('/launch')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('rate-limits stopped and ca.pem bursts per source', async () => {
    let current = 0;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 5; i++) expect((await f.call('/stopped', 'POST')).status).toBe(204);
      const limitedStop = await f.call('/stopped', 'POST');
      expect(limitedStop.status).toBe(429);
      expect(limitedStop.headers.get('retry-after')).toBeTruthy();
      current += 10_000;
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
      for (let i = 0; i < 30; i++) expect((await f.call('/ca.pem')).status).toBe(200);
      const limitedCa = await f.call('/ca.pem');
      expect(limitedCa.status).toBe(429);
      expect(limitedCa.headers.get('retry-after')).toBeTruthy();
    } finally {
      f.server.close();
    }
  });

  it('caps active TCP connections per source below the global connection limit', async () => {
    const f = await serve(true);
    const sockets: ReturnType<typeof connect>[] = [];
    let closed = 0;
    const open = (localAddress: string) =>
      new Promise<ReturnType<typeof connect>>(resolve => {
        const socket = connect({ host: '127.0.0.1', port: f.port, localAddress });
        sockets.push(socket);
        socket.once('close', () => {
          closed += 1;
        });
        // Server-capped sockets are destroyed without ever connecting; settle either way
        // without leaving a losing once() promise to reject later.
        socket.once('connect', () => resolve(socket));
        socket.once('close', () => resolve(socket));
        socket.once('error', () => resolve(socket));
        socket.on('error', () => {});
      });
    const stillOpen = async (socket: ReturnType<typeof connect>) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return !socket.destroyed;
    };
    try {
      for (let i = 0; i < 20; i++) await open('127.0.0.1');
      await vi.waitFor(() => expect(closed).toBeGreaterThanOrEqual(4), { timeout: 2_000 });
      expect(sockets.length - closed).toBeLessThan(20);
      const other = await open('127.0.0.2');
      expect(await stillOpen(other)).toBe(true);
      for (const socket of sockets) socket.destroy();
      await vi.waitFor(() => expect(closed).toBe(sockets.length), { timeout: 2_000 });
      const reopened = await open('127.0.0.1');
      expect(await stillOpen(reopened)).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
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

  it('classifies privileged TCP source ports strictly within 1..1023', () => {
    expect(isPrivilegedSourcePort(1)).toBe(true);
    expect(isPrivilegedSourcePort(512)).toBe(true);
    expect(isPrivilegedSourcePort(1023)).toBe(true);
    expect(isPrivilegedSourcePort(0)).toBe(false);
    expect(isPrivilegedSourcePort(1024)).toBe(false);
    expect(isPrivilegedSourcePort(54321)).toBe(false);
    expect(isPrivilegedSourcePort(-1)).toBe(false);
    expect(isPrivilegedSourcePort(512.5)).toBe(false);
    expect(isPrivilegedSourcePort(undefined)).toBe(false);
  });

  it('rejects unprivileged /launch and /stopped when the rollout flag is enabled without consuming limits', async () => {
    const events: UnprivilegedVmEndpointEvent[] = [];
    let privileged = false;
    let current = 0;
    const f = await serve(true, {
      now: () => current,
      isPrivilegedPort: () => privileged,
      onUnprivilegedPort: event => events.push(event),
      requirePrivilegedSourcePort: true,
    });
    try {
      for (let i = 0; i < 25; i++) {
        expect((await f.call('/launch')).status).toBe(403);
      }
      for (let i = 0; i < 10; i++) {
        expect((await f.call('/stopped', 'POST')).status).toBe(403);
      }
      expect(f.launch).not.toHaveBeenCalled();
      expect(f.stopped).not.toHaveBeenCalled();
      expect(events.map(e => e.path)).toEqual(['/launch', '/stopped']);
      expect(events.every(e => e.grant.instanceId === grant.instanceId)).toBe(true);
      current = 10_000;
      expect((await f.call('/launch')).status).toBe(403);
      expect(events.filter(e => e.path === '/launch')).toHaveLength(2);
      expect((await f.call('/ca.pem')).status).toBe(200);
      expect((await f.call('/launch', 'POST')).status).toBe(405);

      privileged = true;
      for (let i = 0; i < 20; i++) {
        expect((await f.call('/launch')).status).toBe(200);
      }
      for (let i = 0; i < 5; i++) {
        expect((await f.call('/stopped', 'POST')).status).toBe(204);
      }
    } finally {
      f.server.close();
    }
  });

  it('serves /launch and /stopped from ephemeral source ports while the rollout flag is off', async () => {
    const events: UnprivilegedVmEndpointEvent[] = [];
    const f = await serve(true, {
      useDefaultPortCheck: true,
      onUnprivilegedPort: event => events.push(event),
    });
    try {
      expect((await f.call('/ca.pem')).status).toBe(200);
      expect((await f.call('/launch')).status).toBe(200);
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
      expect(f.launch).toHaveBeenCalledWith(grant, expect.anything());
      expect(f.stopped).toHaveBeenCalledWith(grant, expect.anything());
      expect(events.map(e => e.path)).toEqual(['/launch', '/stopped']);
      expect(
        events.every(e => e.grant.instanceId === grant.instanceId && (e.remotePort ?? 0) >= 1024)
      ).toBe(true);
    } finally {
      f.server.close();
    }
  });

  it('rejects real ephemeral source ports when the rollout flag is enabled', async () => {
    const events: UnprivilegedVmEndpointEvent[] = [];
    const f = await serve(true, {
      useDefaultPortCheck: true,
      requirePrivilegedSourcePort: true,
      onUnprivilegedPort: event => events.push(event),
    });
    try {
      expect((await f.call('/launch')).status).toBe(403);
      expect((await f.call('/stopped', 'POST')).status).toBe(403);
      expect(f.launch).not.toHaveBeenCalled();
      expect(f.stopped).not.toHaveBeenCalled();
      expect(events.map(e => e.path)).toEqual(['/launch', '/stopped']);
      expect(
        events.every(e => e.grant.instanceId === grant.instanceId && (e.remotePort ?? 0) >= 1024)
      ).toBe(true);
      expect((await f.call('/ca.pem')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('bounds unprivileged telemetry samples per source and endpoint while the rollout flag is off', async () => {
    const events: UnprivilegedVmEndpointEvent[] = [];
    let current = 0;
    const f = await serve(true, {
      now: () => current,
      isPrivilegedPort: () => false,
      onUnprivilegedPort: event => events.push(event),
    });
    try {
      for (let i = 0; i < 20; i++) {
        expect((await f.call('/launch')).status).toBe(200);
      }
      for (let i = 0; i < 5; i++) {
        expect((await f.call('/launch')).status).toBe(429);
      }
      for (let i = 0; i < 5; i++) {
        expect((await f.call('/stopped', 'POST')).status).toBe(204);
      }
      for (let i = 0; i < 5; i++) {
        expect((await f.call('/stopped', 'POST')).status).toBe(429);
      }
      expect(events.filter(e => e.path === '/launch')).toHaveLength(1);
      expect(events.filter(e => e.path === '/stopped')).toHaveLength(1);
      current = 10_000;
      expect((await f.call('/launch')).status).toBe(200);
      expect(events.filter(e => e.path === '/launch')).toHaveLength(2);
    } finally {
      f.server.close();
    }
  });
});
