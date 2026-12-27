import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

import { app } from './app';
import { getSessionSyncDOStub } from './dos/SessionSyncDO';
import type { Env } from './env';
import type { Principal } from './protocol';
import { batch, client, grant, newSessionID, personal, testEnv } from '../test/helpers';

const overloads = [
  () => Object.assign(new Error('Synthetic overload'), { overloaded: true, retryable: true }),
  () => new Error('Durable Object is overloaded. Requests queued for too long.'),
  () =>
    new Error(
      'Your account is generating too much load on Durable Objects. Please back off and try again later.'
    ),
];

describe('overload backpressure at the Worker RPC boundary', () => {
  for (const [index, makeError] of overloads.entries()) {
    for (const [method, suffix] of [
      ['GET', ''],
      ['PUT', ''],
      ['POST', '/batches'],
    ] as const) {
      it(`returns a retry deadline for ${method} and overload class ${index}`, async () => {
        const principal = personal(crypto.randomUUID());
        const failure = vi.fn(async () => {
          throw makeError();
        });
        const namespace = testEnv.SESSION_SYNC_DO;
        const local = {
          ...testEnv,
          SESSION_SYNC_DO: {
            idFromName: namespace.idFromName.bind(namespace),
            get: () => ({ getState: failure, register: failure, applyBatch: failure }),
          } as unknown as Env['SESSION_SYNC_DO'],
        };
        const before = Date.now();
        const response = await app.fetch(
          new Request(`https://session-sync.test/v1/sessions/${newSessionID()}${suffix}`, {
            method,
            headers: {
              authorization: `Bearer ${await grant(principal)}`,
              'content-type': 'application/json',
            },
            body:
              method === 'GET'
                ? undefined
                : JSON.stringify({ version: 1, sourceID: crypto.randomUUID() }),
          }),
          local
        );
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('3');
        const body = await response.json<{ error: { code: string; retryAt: number } }>();
        expect(body.error.code).toBe('service_overloaded');
        expect(body.error.retryAt).toBeGreaterThanOrEqual(before + 3000);
        expect(failure).toHaveBeenCalledTimes(1);
      });
    }
  }

  it('classifies a stub lookup overload without retrying the lookup', async () => {
    const principal = personal(crypto.randomUUID());
    const get = vi.fn(() => {
      throw overloads[0]();
    });
    const namespace = testEnv.SESSION_SYNC_DO;
    const response = await app.fetch(
      new Request(`https://session-sync.test/v1/sessions/${newSessionID()}`, {
        headers: { authorization: `Bearer ${await grant(principal)}` },
      }),
      {
        ...testEnv,
        SESSION_SYNC_DO: { idFromName: namespace.idFromName.bind(namespace), get },
      } as unknown as Env
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('3');
    expect(await response.json()).toMatchObject({
      error: { code: 'service_overloaded', retryAt: expect.any(Number) },
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('preserves fail-closed tenant admission with an overload deadline', async () => {
    const principal = personal(crypto.randomUUID());
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, instance => {
      const exposed = instance as unknown as { env: Env };
      const namespace = exposed.env.SESSION_SYNC_TENANT_DO;
      const unavailable = async () => {
        throw Object.assign(new Error('Synthetic tenant overload'), { overloaded: true });
      };
      exposed.env = {
        ...exposed.env,
        SESSION_SYNC_TENANT_DO: {
          idFromName: namespace.idFromName.bind(namespace),
          get: () => ({
            trackCreatedSession: unavailable,
            forgetCreatedSession: unavailable,
            reserve: unavailable,
            release: unavailable,
          }),
        } as unknown as Env['SESSION_SYNC_TENANT_DO'],
      };
    });
    const api = client(principal);
    const response = await api.register(sessionID, crypto.randomUUID());
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('3');
    expect(await response.json()).toMatchObject({
      error: { code: 'service_overloaded', retryAt: expect.any(Number) },
    });
    expect((await api.state(sessionID)).status).toBe(404);
  });

  it('uses the short overload deadline for a full write queue', async () => {
    const principal = personal(crypto.randomUUID());
    const api = client(principal);
    const sessionID = newSessionID();
    const source = crypto.randomUUID();
    expect((await api.register(sessionID, source)).status).toBe(201);
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, instance => {
      const queue = instance as unknown as { pendingBatches: number };
      queue.pendingBatches = 8;
    });
    try {
      const response = await api.apply(sessionID, batch(source, 0, 1, []));
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('3');
      expect(await response.json()).toMatchObject({
        error: { code: 'service_overloaded', retryAt: expect.any(Number) },
      });
    } finally {
      await runInDurableObject(stub, instance => {
        const queue = instance as unknown as { pendingBatches: number };
        queue.pendingBatches = 0;
      });
    }
    expect((await api.apply(sessionID, batch(source, 0, 1, []))).status).toBe(200);
  });
});

const transientDurableObjectFailures = [
  () => new Error('Durable Object reset because its code was updated.'),
  () =>
    new Error(
      "The Durable Object's code has been updated, this version can no longer access storage."
    ),
  () => new Error('Network connection lost.'),
  () => new Error('broken'),
  () => Object.assign(new Error('Durable Object is broken.'), { retryable: true }),
];

describe('transient Durable Object failures at the Worker RPC boundary', () => {
  for (const [index, makeError] of transientDurableObjectFailures.entries()) {
    it(`returns a retryable 503 for transient DO failure class ${index}`, async () => {
      const principal = personal(crypto.randomUUID());
      const failure = vi.fn(async () => {
        throw makeError();
      });
      const namespace = testEnv.SESSION_SYNC_DO;
      const local = {
        ...testEnv,
        SESSION_SYNC_DO: {
          idFromName: namespace.idFromName.bind(namespace),
          get: () => ({ getState: failure }),
        } as unknown as Env['SESSION_SYNC_DO'],
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const response = await app.fetch(
          new Request(`https://session-sync.test/v1/sessions/${newSessionID()}`, {
            headers: { authorization: `Bearer ${await grant(principal)}` },
          }),
          local
        );
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('3');
        expect(await response.json()).toMatchObject({
          error: { code: 'service_overloaded', retryAt: expect.any(Number) },
        });
        expect(failure).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith({
          event: 'session_sync_do_unavailable',
          operation: 'getState',
          stage: 'rpc',
          outcome: 'transient_failure',
        });
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain('Durable Object');
        expect(logged).not.toContain('Network connection lost');
        expect(logged).not.toContain('broken');
        expect(logged).not.toContain(principal.userID);
      } finally {
        warn.mockRestore();
      }
    });
  }

  it('keeps an unexpected DO failure as an internal error 500', async () => {
    const principal = personal(crypto.randomUUID());
    const failure = vi.fn(async () => {
      throw new Error('synthetic private failure');
    });
    const namespace = testEnv.SESSION_SYNC_DO;
    const local = {
      ...testEnv,
      SESSION_SYNC_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({ getState: failure }),
      } as unknown as Env['SESSION_SYNC_DO'],
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${newSessionID()}`, {
          headers: { authorization: `Bearer ${await grant(principal)}` },
        }),
        local
      );
      expect(response.status).toBe(500);
      expect(response.headers.get('Retry-After')).toBeNull();
      expect(await response.json()).toEqual({
        error: { code: 'internal_error', message: 'Internal error' },
      });
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).not.toContain('synthetic private failure');
      expect(logged).not.toContain(principal.userID);
    } finally {
      error.mockRestore();
    }
  });
});

describe('idempotent batch retry at the Worker RPC boundary', () => {
  async function postBatch(principal: Principal, env: Env, sessionID: string): Promise<Response> {
    return app.fetch(
      new Request(`https://session-sync.test/v1/sessions/${sessionID}/batches`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await grant(principal)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(batch(crypto.randomUUID(), 0, 1, [])),
      }),
      env
    );
  }

  it('retries a transient batch failure once on a fresh stub and returns 200', async () => {
    const principal = personal(crypto.randomUUID());
    const sessionID = newSessionID();
    const receipt = {
      version: 1,
      sessionID,
      batchID: crypto.randomUUID(),
      after: 0,
      through: 1,
      revision: 1,
      changes: 0,
      digest: 'a'.repeat(64),
      committedAt: 1,
    };
    let attempts = 0;
    const perStub: number[] = [];
    const get = vi.fn(() => {
      const index = perStub.length;
      perStub.push(0);
      return {
        applyBatch: vi.fn(async () => {
          perStub[index]++;
          attempts++;
          if (attempts === 1) throw new Error('Network connection lost.');
          return { ok: true, value: receipt };
        }),
      };
    });
    const namespace = testEnv.SESSION_SYNC_DO;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await postBatch(
        principal,
        {
          ...testEnv,
          SESSION_SYNC_DO: {
            idFromName: namespace.idFromName.bind(namespace),
            get,
          } as unknown as Env['SESSION_SYNC_DO'],
        },
        sessionID
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(receipt);
      expect(attempts).toBe(2);
      expect(get).toHaveBeenCalledTimes(2);
      expect(perStub).toEqual([1, 1]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('bounds the batch retry to one attempt and then overloads', async () => {
    const principal = personal(crypto.randomUUID());
    let attempts = 0;
    const get = vi.fn(() => ({
      applyBatch: vi.fn(async () => {
        attempts++;
        throw new Error('Durable Object reset because its code was updated.');
      }),
    }));
    const namespace = testEnv.SESSION_SYNC_DO;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await postBatch(
        principal,
        {
          ...testEnv,
          SESSION_SYNC_DO: {
            idFromName: namespace.idFromName.bind(namespace),
            get,
          } as unknown as Env['SESSION_SYNC_DO'],
        },
        newSessionID()
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('3');
      expect(await response.json()).toMatchObject({
        error: { code: 'service_overloaded', retryAt: expect.any(Number) },
      });
      expect(attempts).toBe(2);
      expect(get).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith({
        event: 'session_sync_do_unavailable',
        operation: 'applyBatch',
        stage: 'rpc',
        outcome: 'transient_failure',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('never retries an overloaded batch and returns 503 immediately', async () => {
    const principal = personal(crypto.randomUUID());
    let attempts = 0;
    const get = vi.fn(() => ({
      applyBatch: vi.fn(async () => {
        attempts++;
        throw new Error('Durable Object is overloaded. Requests queued for too long.');
      }),
    }));
    const namespace = testEnv.SESSION_SYNC_DO;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await postBatch(
        principal,
        {
          ...testEnv,
          SESSION_SYNC_DO: {
            idFromName: namespace.idFromName.bind(namespace),
            get,
          } as unknown as Env['SESSION_SYNC_DO'],
        },
        newSessionID()
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('3');
      expect(await response.json()).toMatchObject({
        error: { code: 'service_overloaded', retryAt: expect.any(Number) },
      });
      expect(attempts).toBe(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith({
        event: 'session_sync_do_unavailable',
        operation: 'applyBatch',
        stage: 'rpc',
        outcome: 'queue_timeout',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['rpc', 'rpc_lookup'] as const)(
    'records no failure diagnostics when a %s retry recovers on attempt 2',
    async stage => {
      const principal = personal(crypto.randomUUID());
      const sessionID = newSessionID();
      const receipt = {
        version: 1,
        sessionID,
        batchID: crypto.randomUUID(),
        after: 0,
        through: 1,
        revision: 1,
        changes: 0,
        digest: 'a'.repeat(64),
        committedAt: 1,
      };
      const writeDataPoint = vi.fn();
      const namespace = testEnv.SESSION_SYNC_DO;
      let lookups = 0;
      let calls = 0;
      const get = vi.fn(() => {
        lookups++;
        if (stage === 'rpc_lookup' && lookups === 1) throw new Error('Network connection lost.');
        return {
          applyBatch: vi.fn(async () => {
            calls++;
            if (stage === 'rpc' && calls === 1)
              throw new Error('Durable Object reset because its code was updated.');
            return { ok: true, value: receipt };
          }),
        };
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      try {
        const response = await postBatch(
          principal,
          {
            ...testEnv,
            SESSION_SYNC_METRICS: { writeDataPoint },
            SESSION_SYNC_DO: {
              idFromName: namespace.idFromName.bind(namespace),
              get,
            } as unknown as Env['SESSION_SYNC_DO'],
          },
          sessionID
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(receipt);
        expect(lookups).toBe(2);
        expect(warn).not.toHaveBeenCalled();
        expect(
          writeDataPoint.mock.calls
            .map(([point]) => point)
            .filter(point => point.blobs[3] === 'error')
        ).toEqual([]);
      } finally {
        warn.mockRestore();
        random.mockRestore();
      }
    }
  );

  it.each(['rpc', 'rpc_lookup'] as const)(
    'records one failure diagnostic when a %s retry exhausts both attempts',
    async stage => {
      const principal = personal(crypto.randomUUID());
      const writeDataPoint = vi.fn();
      const namespace = testEnv.SESSION_SYNC_DO;
      let current = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => current);
      let lookups = 0;
      const get = vi.fn(() => {
        lookups++;
        if (stage === 'rpc_lookup') {
          current += 2_000;
          throw new Error('Network connection lost.');
        }
        return {
          applyBatch: vi.fn(async () => {
            current += 2_000;
            throw new Error('Durable Object reset because its code was updated.');
          }),
        };
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const response = await postBatch(
          principal,
          {
            ...testEnv,
            SESSION_SYNC_METRICS: { writeDataPoint },
            SESSION_SYNC_DO: {
              idFromName: namespace.idFromName.bind(namespace),
              get,
            } as unknown as Env['SESSION_SYNC_DO'],
          },
          newSessionID()
        );
        expect(response.status).toBe(503);
        expect(lookups).toBe(2);
        const failures = writeDataPoint.mock.calls
          .map(([point]) => point)
          .filter(point => point.blobs[3] === 'error');
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
          indexes: ['diagnostic_v1'],
          blobs: ['diagnostic_v1', 'applyBatch', stage, 'error', 'unknown', 'user'],
        });
        expect(failures[0].doubles.slice(1)).toEqual([1, 0, 0, 0, 0, 1]);
      } finally {
        warn.mockRestore();
        clock.mockRestore();
      }
    }
  );
});
