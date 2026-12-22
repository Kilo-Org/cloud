import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const STOP_HEADER = 'x-kilo-stop-token';
const stopProof = new Uint8Array(32).fill(0x2a);
let allocationCounter = 0;

function freshGrant(base: AwsStackProxyGrant = grant): AwsStackProxyGrant {
  allocationCounter += 1;
  return {
    ...base,
    allocationId: `00000000-0000-4000-8000-${String(allocationCounter).padStart(12, '0')}`,
    allocationRef: `allocation-${allocationCounter}`,
  };
}

async function serve(
  granted: boolean,
  options: {
    now?: () => number;
    consumedLaunchDir?: string;
    maxConsumedLaunches?: number;
    isAllocationActive?: (instanceId: string, allocationId: string) => boolean;
    consumeLaunch?: (grant: AwsStackProxyGrant, signal: AbortSignal) => Promise<boolean>;
  } = {}
) {
  const launch = vi.fn(async (_grant: AwsStackProxyGrant, _signal: AbortSignal) =>
    Response.json({ argv: ['wrapper'] })
  );
  const stopped = vi.fn(async (_grant: AwsStackProxyGrant) => {});
  const gitSign = vi.fn(
    async (_grant: AwsStackProxyGrant, _handle: string, _commitBytes: Uint8Array<ArrayBuffer>) =>
      new Response('-----BEGIN SSH SIGNATURE-----\narmor\n-----END SSH SIGNATURE-----\n', {
        status: 200,
      })
  );
  const otherGrant: AwsStackProxyGrant = { ...freshGrant(grant), address: '127.0.0.2' };
  const activeGrants = new Map<string, AwsStackProxyGrant>();
  if (granted) {
    activeGrants.set('127.0.0.1', grant);
    activeGrants.set('127.0.0.2', otherGrant);
  }
  const lookup = vi.fn((source: string | undefined) => {
    if (!granted) return undefined;
    if (source?.endsWith('127.0.0.1')) return activeGrants.get('127.0.0.1');
    if (source?.endsWith('127.0.0.2')) return activeGrants.get('127.0.0.2');
    return undefined;
  });
  const server = createVmEndpointServer({
    now: options.now,
    lookup,
    certificateAuthority: () => '-----BEGIN CERTIFICATE-----\n',
    launch,
    stopped,
    stopMac: stopProof,
    consumedLaunchDir: options.consumedLaunchDir,
    maxConsumedLaunches: options.maxConsumedLaunches,
    isAllocationActive: options.isAllocationActive,
    consumeLaunch: options.consumeLaunch,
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
  const callFromResponse = (
    localAddress: string,
    path: string,
    method = 'GET',
    headers: Record<string, string> = {}
  ) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: address.port, path, method, localAddress, headers },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.from(chunk)));
          res.once('end', () => {
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (typeof value === 'string') responseHeaders.set(name, value);
              else if (Array.isArray(value))
                for (const item of value) responseHeaders.append(name, item);
            }
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 0,
                headers: responseHeaders,
              })
            );
          });
        }
      );
      req.once('error', reject);
      req.end();
    });
  const callFrom = (localAddress: string, path: string, method = 'GET') =>
    callFromResponse(localAddress, path, method).then(response => response.status);
  const setGrant = (next: AwsStackProxyGrant) => activeGrants.set(next.address, next);
  const launchProof = async () => {
    const response = await call('/launch');
    expect(response.status).toBe(200);
    const proof = response.headers.get(STOP_HEADER);
    expect(proof).toBeTruthy();
    return proof!;
  };
  return {
    server,
    call,
    callFrom,
    callFromResponse,
    setGrant,
    launchProof,
    port: address.port,
    launch,
    stopped,
    gitSign,
  };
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

  it('serves the launch document once and records a clean stop for the source grant', async () => {
    const f = await serve(true);
    try {
      const launch = await f.call('/launch');
      expect(launch.status).toBe(200);
      expect(launch.headers.get('cache-control')).toBe('no-store');
      const proof = launch.headers.get(STOP_HEADER);
      expect(proof).toMatch(/^v1\.[A-Za-z0-9_-]{43}$/);
      expect(await launch.json()).toEqual({ argv: ['wrapper'] });
      expect(f.launch).toHaveBeenCalledWith(grant, expect.anything());
      expect(
        (await f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof! } })).status
      ).toBe(204);
      expect(f.stopped).toHaveBeenCalledWith(grant, expect.anything());
      expect((await f.call('/launch')).status).toBe(410);
      expect(f.launch).toHaveBeenCalledOnce();
      expect((await f.call('/stopped', 'POST')).status).toBe(401);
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

  it('serializes concurrent launch handlers and delivers one launch per source allocation', async () => {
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
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1));
      expect((await f.call('/launch')).status).toBe(429);
      expect(f.launch).toHaveBeenCalledTimes(1);
      expect(await f.callFrom('127.0.0.2', '/launch')).toBe(200);
      release();
      const statuses = (await Promise.all(pending)).map(response => response.status);
      expect(statuses.sort()).toEqual([200, 410, 410, 410]);
      expect(f.launch).toHaveBeenCalledTimes(2);
      expect((await f.call('/launch')).status).toBe(410);
    } finally {
      f.server.close();
    }
  });

  it('bounds concurrent stopped handlers per source and releases slots on completion', async () => {
    const f = await serve(true);
    const proof = await f.launchProof();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.stopped.mockImplementation(async () => {
      await gate;
    });
    const stop = () => f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } });
    try {
      const pending = [stop(), stop(), stop(), stop()];
      await vi.waitFor(() => expect(f.stopped).toHaveBeenCalledTimes(4));
      expect((await stop()).status).toBe(429);
      expect(f.stopped).toHaveBeenCalledTimes(4);
      release();
      for (const p of pending) expect((await p).status).toBe(204);
      expect((await stop()).status).toBe(204);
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
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1));
      expect((await f.call('/ca.pem')).status).toBe(429);
      expect(await f.callFrom('127.0.0.2', '/ca.pem')).toBe(200);
      release();
      const statuses = (await Promise.all(pending)).map(response => response.status);
      expect(statuses.sort()).toEqual([200, 410, 410, 410]);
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
      const proof = await f.launchProof();
      for (let i = 0; i < 4; i++) {
        f.stopped.mockRejectedValueOnce(new Error('stopped failed'));
        expect(
          (await f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } })).status
        ).toBe(503);
      }
      expect((await f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } })).status).toBe(
        204
      );
    } finally {
      f.server.close();
    }
  });

  it('does not gain rate credit when the rate-limit clock moves backwards', async () => {
    let current = 10_000;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 20; i++) {
        f.setGrant(freshGrant());
        expect((await f.call('/launch')).status).toBe(200);
      }
      current = 0;
      f.setGrant(freshGrant());
      const limited = await f.call('/launch');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('1');
      current = 11_000;
      f.setGrant(freshGrant());
      expect((await f.call('/launch')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('rate-limits launch bursts per source and recovers as credit refills', async () => {
    let current = 0;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 20; i++) {
        f.setGrant(freshGrant());
        expect((await f.call('/launch')).status).toBe(200);
      }
      f.setGrant(freshGrant());
      const limited = await f.call('/launch');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
      expect(await f.callFrom('127.0.0.2', '/launch')).toBe(200);
      current += 1_000;
      f.setGrant(freshGrant());
      expect((await f.call('/launch')).status).toBe(200);
    } finally {
      f.server.close();
    }
  });

  it('rate-limits stopped and ca.pem bursts per source', async () => {
    let current = 0;
    const f = await serve(true, { now: () => current });
    const proof = await f.launchProof();
    const stop = () => f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } });
    try {
      for (let i = 0; i < 5; i++) expect((await stop()).status).toBe(204);
      const limitedStop = await stop();
      expect(limitedStop.status).toBe(429);
      expect(limitedStop.headers.get('retry-after')).toBeTruthy();
      current += 10_000;
      expect((await stop()).status).toBe(204);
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

  it('persists consumed launch allocations across restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vm-endpoints-'));
    try {
      const first = await serve(true, { consumedLaunchDir: directory });
      try {
        expect((await first.call('/launch')).status).toBe(200);
        expect((await first.call('/launch')).status).toBe(410);
        expect(first.launch).toHaveBeenCalledOnce();
      } finally {
        await new Promise(resolve => first.server.close(resolve));
      }
      const second = await serve(true, { consumedLaunchDir: directory });
      try {
        expect((await second.call('/launch')).status).toBe(410);
        expect(second.launch).not.toHaveBeenCalled();
      } finally {
        await new Promise(resolve => second.server.close(resolve));
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not consume a launch slot on non-200, failure, or an aborted request', async () => {
    const f = await serve(true);
    try {
      f.launch.mockResolvedValueOnce(new Response(null, { status: 404 }));
      expect((await f.call('/launch')).status).toBe(404);
      f.launch.mockRejectedValueOnce(new Error('s3 failed'));
      expect((await f.call('/launch')).status).toBe(503);
      let aborted = false;
      f.launch.mockImplementationOnce(async (_g: AwsStackProxyGrant, signal: AbortSignal) => {
        await new Promise<void>(resolve => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true }
          );
        });
        return Response.json({ argv: ['wrapper'] });
      });
      const req = httpRequest({ host: '127.0.0.1', port: f.port, path: '/launch', method: 'GET' });
      req.on('error', () => {});
      req.end();
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(3));
      req.destroy();
      await vi.waitFor(() => expect(aborted).toBe(true));
      expect((await f.call('/launch')).status).toBe(200);
      expect(f.launch).toHaveBeenCalledTimes(4);
      expect((await f.call('/launch')).status).toBe(410);
    } finally {
      f.server.close();
    }
  });

  it('requires a per-allocation stop token and does not charge the bucket for bad tokens', async () => {
    const f = await serve(true);
    try {
      const launch = await f.call('/launch');
      expect(launch.status).toBe(200);
      const proof = launch.headers.get(STOP_HEADER)!;
      for (let i = 0; i < 3; i++) expect((await f.call('/stopped', 'POST')).status).toBe(401);
      for (let i = 0; i < 2; i++)
        expect(
          (await f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: 'short' } })).status
        ).toBe(401);
      expect(
        (
          await f.call('/stopped', 'POST', {
            headers: { [STOP_HEADER]: `v1.${Buffer.alloc(32, 0x55).toString('base64url')}` },
          })
        ).status
      ).toBe(403);
      const otherLaunch = await f.callFromResponse('127.0.0.2', '/launch');
      expect(otherLaunch.status).toBe(200);
      const otherProof = otherLaunch.headers.get(STOP_HEADER)!;
      expect(
        (
          await f.call('/stopped', 'POST', {
            headers: { [STOP_HEADER]: otherProof },
          })
        ).status
      ).toBe(403);
      expect(f.stopped).not.toHaveBeenCalled();
      const stop = () => f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } });
      for (let i = 0; i < 5; i++) expect((await stop()).status).toBe(204);
      expect(f.stopped).toHaveBeenCalledTimes(5);
      expect((await stop()).status).toBe(429);
    } finally {
      f.server.close();
    }
  });

  it('bounds consumed launches without evicting an active allocation', async () => {
    const active = new Set<string>([grant.allocationId]);
    const f = await serve(true, {
      maxConsumedLaunches: 2,
      isAllocationActive: (_instanceId, allocationId) => active.has(allocationId),
    });
    const second = freshGrant();
    const third = freshGrant();
    try {
      expect((await f.call('/launch')).status).toBe(200);
      f.setGrant(second);
      expect((await f.call('/launch')).status).toBe(200);
      f.setGrant(third);
      expect((await f.call('/launch')).status).toBe(200);
      f.setGrant(grant);
      expect((await f.call('/launch')).status).toBe(410);
      expect(f.launch).toHaveBeenCalledTimes(3);
    } finally {
      f.server.close();
    }
  });

  it('keeps a delivered launch consumed across proxy instances', async () => {
    const used = new Set<string>();
    const consumeLaunch = vi.fn(async (g: AwsStackProxyGrant) => {
      const key = `${g.instanceId}:${g.allocationId}`;
      if (used.has(key)) return false;
      used.add(key);
      return true;
    });
    const first = await serve(true, { consumeLaunch });
    try {
      expect((await first.call('/launch')).status).toBe(200);
      expect(consumeLaunch).toHaveBeenCalledOnce();
    } finally {
      await new Promise(resolve => first.server.close(resolve));
    }
    const second = await serve(true, { consumeLaunch });
    try {
      const response = await second.call('/launch');
      expect(response.status).toBe(410);
      expect(await response.text()).toBe('');
      expect(second.launch).toHaveBeenCalledTimes(1);
      expect(consumeLaunch).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise(resolve => second.server.close(resolve));
    }
  });

  it('does not deliver a launch when durable persistence fails', async () => {
    const consumeLaunch = vi
      .fn(async (_g: AwsStackProxyGrant, _signal: AbortSignal) => true)
      .mockRejectedValueOnce(new Error('store failed'));
    const f = await serve(true, { consumeLaunch });
    try {
      expect((await f.call('/launch')).status).toBe(503);
      expect(f.launch).toHaveBeenCalledTimes(1);
      expect((await f.call('/launch')).status).toBe(200);
      expect(f.launch).toHaveBeenCalledTimes(2);
    } finally {
      f.server.close();
    }
  });

  it('delivers a launch when local marker persistence fails after durable consumption', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vm-endpoints-'));
    const directory = join(root, 'launch-consumed');
    await mkdir(directory);
    const used = new Set<string>();
    const consumeLaunch = vi.fn(async (g: AwsStackProxyGrant) => {
      if (used.has(g.allocationId)) return false;
      used.add(g.allocationId);
      await rm(directory, { recursive: true, force: true });
      await writeFile(directory, 'not a directory');
      return true;
    });
    const f = await serve(true, { consumedLaunchDir: directory, consumeLaunch });
    try {
      const first = await f.call('/launch');
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ argv: ['wrapper'] });
      expect((await f.call('/launch')).status).toBe(410);
      expect(f.launch).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise(resolve => f.server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('delivers a launch when consumed launch capacity is exhausted after durable consumption', async () => {
    const active = new Set<string>([grant.allocationId]);
    const used = new Set<string>();
    const consumeLaunch = vi.fn(async (g: AwsStackProxyGrant) => {
      if (used.has(g.allocationId)) return false;
      used.add(g.allocationId);
      return true;
    });
    const f = await serve(true, {
      maxConsumedLaunches: 1,
      isAllocationActive: (_instanceId, allocationId) => active.has(allocationId),
      consumeLaunch,
    });
    const second = freshGrant();
    try {
      expect((await f.call('/launch')).status).toBe(200);
      f.setGrant(second);
      const delivered = await f.call('/launch');
      expect(delivered.status).toBe(200);
      expect(await delivered.json()).toEqual({ argv: ['wrapper'] });
      expect((await f.call('/launch')).status).toBe(410);
      expect(f.launch).toHaveBeenCalledTimes(3);
    } finally {
      f.server.close();
    }
  });

  it('does not deliver a launch when the request aborts during durable persistence', async () => {
    let abortRequest = () => {};
    let used = false;
    const consumeLaunch = vi.fn(async (_g: AwsStackProxyGrant, signal: AbortSignal) => {
      if (used) return false;
      used = true;
      abortRequest();
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return true;
    });
    const f = await serve(true, { consumeLaunch });
    try {
      const req = httpRequest({ host: '127.0.0.1', port: f.port, path: '/launch', method: 'GET' });
      req.on('error', () => {});
      abortRequest = () => req.destroy();
      req.end();
      await vi.waitFor(() => expect(consumeLaunch).toHaveBeenCalledOnce());
      expect((await f.call('/launch')).status).toBe(410);
      expect(f.launch).toHaveBeenCalledTimes(2);
      expect(consumeLaunch).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise(resolve => f.server.close(resolve));
    }
  });

  it('retries consumed marker loading after a filesystem error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vm-endpoints-'));
    const directory = join(root, 'launch-consumed');
    try {
      await writeFile(directory, 'not a directory');
      const f = await serve(true, { consumedLaunchDir: directory });
      try {
        expect((await f.call('/launch')).status).toBe(503);
        expect(f.launch).not.toHaveBeenCalled();
        await rm(directory);
        await mkdir(directory);
        expect((await f.call('/launch')).status).toBe(200);
      } finally {
        await new Promise(resolve => f.server.close(resolve));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses launch delivery while a consumed marker cannot be read', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vm-endpoints-'));
    const name = `${createHash('sha256')
      .update(`${grant.instanceId}\0${grant.allocationId}`)
      .digest('hex')}.json`;
    try {
      await writeFile(join(directory, name), '{');
      const f = await serve(true, { consumedLaunchDir: directory });
      try {
        expect((await f.call('/launch')).status).toBe(503);
        expect(f.launch).not.toHaveBeenCalled();
        await writeFile(
          join(directory, name),
          JSON.stringify({ instanceId: grant.instanceId, allocationId: grant.allocationId })
        );
        expect((await f.call('/launch')).status).toBe(410);
        expect(f.launch).not.toHaveBeenCalled();
      } finally {
        await new Promise(resolve => f.server.close(resolve));
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bounds stop attempts before checking the stop header', async () => {
    let current = 0;
    const f = await serve(true, { now: () => current });
    try {
      for (let i = 0; i < 20; i++) expect((await f.call('/stopped', 'POST')).status).toBe(401);
      const limited = await f.call('/stopped', 'POST');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
      current += 10_000;
      const proof = await f.launchProof();
      expect((await f.call('/stopped', 'POST', { headers: { [STOP_HEADER]: proof } })).status).toBe(
        204
      );
    } finally {
      f.server.close();
    }
  });
});
