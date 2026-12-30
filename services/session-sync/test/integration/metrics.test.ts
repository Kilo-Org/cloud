import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import worker from '../../src/index';
import { instrument, jsonResponse } from '../../src/metrics';
import { grant, member, newSessionID, personal, sha256, testEnv } from '../helpers';
import type { Env } from '../../src/env';
import {
  eraseAuthorization,
  eraseStsConfig,
  stubEraseKeySet,
  testSigner,
} from './sts-token-fixture';

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => vi.restoreAllMocks());

function analyticsEnv() {
  const writeDataPoint = vi.fn();
  return {
    writeDataPoint,
    env: { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } },
  };
}

async function requestMetric(
  env: Env,
  writeDataPoint: ReturnType<typeof vi.fn>,
  request: Request
): Promise<{ status: number; point: { blobs: string[]; doubles: number[] } }> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  const status = response.status;
  await response.text();
  await waitOnExecutionContext(ctx);
  expect(writeDataPoint).toHaveBeenCalledTimes(1);
  return {
    status,
    point: writeDataPoint.mock.calls[0]![0] as { blobs: string[]; doubles: number[] },
  };
}

it.each(['user', 'organization'] as const)(
  'attributes authenticated live, presence and notification requests to the bounded %s tenant',
  async tenantType => {
    const userID = `metrics-tenant-${crypto.randomUUID()}`;
    const organizationID = crypto.randomUUID();
    const principal = tenantType === 'user' ? personal(userID) : member(userID, organizationID);
    const granted = await grant(principal);
    const tenantID = tenantType === 'user' ? userID : organizationID;

    const routes = [
      {
        path: '/v1/sessions',
        method: 'GET',
        body: undefined,
        expectedRoute: 'GET /v1/sessions',
      },
      {
        path: '/v1/presence/ticket',
        method: 'POST',
        body: JSON.stringify({ role: 'viewer' }),
        expectedRoute: 'POST /v1/presence/ticket',
      },
      {
        path: '/v1/notifications/ticket',
        method: 'POST',
        body: undefined,
        expectedRoute: 'POST /v1/notifications/ticket',
      },
    ] as const;

    for (const route of routes) {
      const { writeDataPoint, env } = analyticsEnv();
      const { status, point } = await requestMetric(
        env,
        writeDataPoint,
        new Request(`https://session-sync.test${route.path}`, {
          method: route.method,
          headers: {
            authorization: `Bearer ${granted}`,
            ...(route.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(route.body === undefined ? {} : { body: route.body }),
        })
      );
      expect(status).toBe(200);
      expect(point.blobs).toEqual([route.expectedRoute, '200', '', tenantType]);
      expect(JSON.stringify(point)).not.toContain(tenantID);
      expect(JSON.stringify(point)).not.toContain(userID);
    }
  }
);

it.each(['user', 'organization'] as const)(
  'attributes authenticated socket admission requests to the bounded %s tenant',
  async tenantType => {
    const userID = `metrics-socket-${crypto.randomUUID()}`;
    const organizationID = crypto.randomUUID();
    const principal = tenantType === 'user' ? personal(userID) : member(userID, organizationID);
    const tenantID = tenantType === 'user' ? userID : organizationID;
    const granted = await grant(principal);

    const mint = analyticsEnv();
    const mintCtx = createExecutionContext();
    const mintResponse = await worker.fetch(
      new Request('https://session-sync.test/v1/presence/ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${granted}`, 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'viewer' }),
      }),
      mint.env,
      mintCtx
    );
    expect(mintResponse.status).toBe(200);
    const { ticket } = (await mintResponse.json()) as { ticket: string };
    await waitOnExecutionContext(mintCtx);
    expect(mint.writeDataPoint.mock.calls[0]![0]).toMatchObject({
      blobs: ['POST /v1/presence/ticket', '200', '', tenantType],
    });

    const socket = analyticsEnv();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request('https://session-sync.test/v1/presence', {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${ticket}`,
          'cf-connecting-ip': '198.51.100.10',
        },
      }),
      socket.env,
      ctx
    );
    expect(response.status).toBe(101);
    response.webSocket?.accept();
    response.webSocket?.close(1000, 'Test completed');
    await waitOnExecutionContext(ctx);
    expect(socket.writeDataPoint).toHaveBeenCalledTimes(1);
    const point = socket.writeDataPoint.mock.calls[0]![0] as { blobs: string[] };
    expect(point.blobs).toEqual(['GET /v1/presence', '101', '', tenantType]);
    expect(JSON.stringify(point)).not.toContain(tenantID);
    expect(JSON.stringify(point)).not.toContain(userID);
  }
);

it.each(['user', 'organization'] as const)(
  'attributes cloud-agent presence runner admission requests to the bounded %s tenant',
  async tenantType => {
    const userID = `metrics-runner-${crypto.randomUUID()}`;
    const organizationID = crypto.randomUUID();
    const tenantID = tenantType === 'user' ? userID : organizationID;
    const handle = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience(['cloud-agent-next:runtime-', 'crede' + 'ntial-proxy'].join(''))
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('synthetic-hosted-presence-handle-value'));
    const { writeDataPoint, env } = analyticsEnv();
    const runnerEnv: Env = {
      ...env,
      CLOUD_AGENT_SYNC_AUTH: {
        authorizeUpload: async () => null,
        authorizePresenceRunner: async () => ({
          userID,
          instanceID: `hosted-${crypto.randomUUID()}`,
          ...(tenantType === 'organization' ? { organizationID } : {}),
          expiresAt: Date.now() + 3_600_000,
        }),
      },
    };
    const { status, point } = await requestMetric(
      runnerEnv,
      writeDataPoint,
      new Request('https://session-sync.test/v1/presence/ticket', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${handle}`,
          'content-type': 'application/json',
          'x-kilo-runtime-proxy-origin': 'synthetic-origin-proof',
        },
        body: JSON.stringify({ role: 'runner' }),
      })
    );
    expect(status).toBe(200);
    expect(point.blobs).toEqual(['POST /v1/presence/ticket', '200', '', tenantType]);
    expect(JSON.stringify(point)).not.toContain(tenantID);
    expect(JSON.stringify(point)).not.toContain(userID);
  }
);

it('records one bounded datapoint with actual streamed bytes and no identifiers', async () => {
  const writeDataPoint = vi.fn();
  const ctx = createExecutionContext();
  const user = personal(`metrics-${crypto.randomUUID()}`);
  const body = JSON.stringify({ version: 1, sourceID: crypto.randomUUID() });
  const request = new Request('https://session-sync.test/v1/sessions/ses_metrics', {
    method: 'PUT',
    body,
    headers: { authorization: `Bearer ${await grant(user)}`, 'content-type': 'application/json' },
  });
  const response = await worker.fetch(
    request,
    {
      ...testEnv,
      SESSION_SYNC_METRICS: { writeDataPoint },
    },
    ctx
  );
  expect(response.status).toBe(201);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  expect(writeDataPoint).toHaveBeenCalledTimes(1);
  const point = writeDataPoint.mock.calls[0]![0] as { blobs: string[]; doubles: number[] };
  expect(point.blobs).toEqual(['PUT /v1/sessions/:id', '201', '', 'user']);
  expect(point.doubles[0]).toBeGreaterThanOrEqual(0);
  expect(point.doubles[1]).toBeGreaterThanOrEqual(0);
  expect(point.doubles[4]).toBe(new TextEncoder().encode(body).byteLength);
  expect(point.doubles[5]).toBe(new TextEncoder().encode(text).byteLength);
  expect(JSON.stringify(point)).not.toContain(user.userID);
});

it('records authentication denials without account identifiers', async () => {
  const writeDataPoint = vi.fn();
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request('https://session-sync.test/v1/sessions/ses_metrics'),
    {
      ...testEnv,
      SESSION_SYNC_METRICS: { writeDataPoint },
    },
    ctx
  );
  expect(response.status).toBe(401);
  await response.text();
  await waitOnExecutionContext(ctx);
  expect(writeDataPoint).toHaveBeenCalledTimes(1);
  expect(writeDataPoint.mock.calls[0]![0]).toMatchObject({
    blobs: ['GET /v1/sessions/:id', '401', 'unauthenticated', 'unknown'],
  });
});

it('streams multi-MiB blob PUT and GET unchanged with metrics enabled', async () => {
  const writeDataPoint = vi.fn();
  const env = { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } };
  const principal = personal(`large-metrics-${crypto.randomUUID()}`);
  const token = await grant(principal);
  const url = `https://session-sync.test/v1/sessions/${newSessionID()}`;
  const send = async (path: string, init: RequestInit = {}) => {
    const ctx = createExecutionContext();
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    const response = await worker.fetch(new Request(path, { ...init, headers }), env, ctx);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await waitOnExecutionContext(ctx);
    return { response, bytes };
  };
  expect(
    (
      await send(url, {
        method: 'PUT',
        body: JSON.stringify({ version: 1, sourceID: crypto.randomUUID() }),
      })
    ).response.status
  ).toBe(201);
  const bytes = new Uint8Array(3 * 1024 * 1024);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
  const hash = await sha256(bytes);
  const uploaded = await send(`${url}/blobs/${hash}`, {
    method: 'PUT',
    body: bytes,
    headers: { 'content-length': String(bytes.byteLength) },
  });
  expect(uploaded.response.status).toBe(201);
  const downloaded = await send(`${url}/blobs/${hash}`);
  expect(downloaded.response.status).toBe(200);
  expect(downloaded.response.headers.get('content-length')).toBe(String(bytes.byteLength));
  expect(downloaded.bytes.byteLength).toBe(bytes.byteLength);
  expect(downloaded.bytes.every((byte, index) => byte === bytes[index])).toBe(true);
  expect(writeDataPoint).toHaveBeenCalledTimes(3);
  expect(writeDataPoint.mock.calls[1]![0].doubles[4]).toBe(bytes.byteLength);
  expect(writeDataPoint.mock.calls[2]![0].doubles[5]).toBe(bytes.byteLength);
});

it('avoids wrapping declared bodies while preserving byte counts and error codes', async () => {
  const writeDataPoint = vi.fn();
  const ctx = createExecutionContext();
  const text = 'héllo';
  const bytes = new TextEncoder().encode(text).byteLength;
  const request = new Request('https://session-sync.test/v1/sessions/ses_metrics/batches', {
    method: 'POST',
    body: text,
    headers: { 'content-length': String(bytes) },
  });
  const original = jsonResponse(
    { error: { code: 'position_conflict', message: text } },
    { status: 409 }
  );
  const response = await instrument(
    request,
    { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } },
    ctx,
    async counted => {
      expect(counted).toBe(request);
      expect(await counted.text()).toBe(text);
      return original;
    }
  );
  expect(response).toBe(original);
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  expect(writeDataPoint).toHaveBeenCalledTimes(1);
  expect(writeDataPoint.mock.calls[0]![0]).toMatchObject({
    blobs: ['POST /v1/sessions/:id/batches', '409', 'position_conflict', 'unknown'],
    doubles: [expect.any(Number), 0, 0, 0, bytes, new TextEncoder().encode(body).byteLength],
  });
});

it('counts unknown-length request and response streams without buffering them', async () => {
  const writeDataPoint = vi.fn();
  const ctx = createExecutionContext();
  const request = new Request('https://session-sync.test/v1/sessions/ses_metrics/batches', {
    method: 'POST',
    body: new Uint8Array(123),
  });
  const response = await instrument(
    request,
    { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } },
    ctx,
    async counted => {
      expect((await counted.arrayBuffer()).byteLength).toBe(123);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(17));
            controller.enqueue(new Uint8Array(29));
            controller.close();
          },
        })
      );
    }
  );
  expect((await response.arrayBuffer()).byteLength).toBe(46);
  await waitOnExecutionContext(ctx);
  expect(writeDataPoint.mock.calls[0]![0].doubles.slice(4)).toEqual([123, 46]);
});

it('normalizes account-erasure metrics and exception logs without user identifiers', async () => {
  const writeDataPoint = vi.fn();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ctx = createExecutionContext();
  const userID = `oauth/private-${crypto.randomUUID()}`;
  const namespace = testEnv.SESSION_SYNC_TENANT_DO;
  const signer = await testSigner();
  stubEraseKeySet(signer);
  try {
    const response = await worker.fetch(
      new Request(`https://session-sync.test/internal/users/${encodeURIComponent(userID)}/erase`, {
        method: 'POST',
        headers: await eraseAuthorization(signer),
      }),
      {
        ...testEnv,
        ...eraseStsConfig,
        SESSION_SYNC_METRICS: { writeDataPoint },
        SESSION_SYNC_TENANT_DO: {
          idFromName: namespace.idFromName.bind(namespace),
          get: () => {
            throw new Error('Synthetic internal failure');
          },
        } as unknown as Env['SESSION_SYNC_TENANT_DO'],
      },
      ctx
    );
    expect(response.status).toBe(500);
    await response.text();
    await waitOnExecutionContext(ctx);
    expect(writeDataPoint.mock.calls[0]?.[0]).toMatchObject({
      blobs: ['POST /internal/users/:id/erase', '500', 'internal_error', 'unknown'],
    });
    expect(logged).toHaveBeenCalledWith('session-sync request failed', {
      path: 'POST /internal/users/:id/erase',
      error: 'Error',
    });
    expect(JSON.stringify([logged.mock.calls, writeDataPoint.mock.calls])).not.toContain(userID);
    expect(JSON.stringify([logged.mock.calls, writeDataPoint.mock.calls])).not.toContain(
      encodeURIComponent(userID)
    );
  } finally {
    vi.unstubAllGlobals();
    logged.mockRestore();
  }
});
