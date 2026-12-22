import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import { batch, client, grant, member, newSessionID, personal, testEnv } from '../helpers';

afterEach(() => vi.restoreAllMocks());

it.each([undefined, 'synthetic-invalid-credential'])(
  'limits exchange by IP before credential verification with a retry deadline: %s',
  async token => {
    const ip = '192.0.2.1';
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    // Miniflare resets counters at minute boundaries, even during a short request loop.
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: false });
    const getBundle = vi.fn(async () => {
      throw new Error('Credential verification must not start');
    });
    const response = await app.request(
      'https://session-sync.test/v1/auth/exchange',
      {
        method: 'POST',
        headers: {
          'CF-Connecting-IP': ip,
          'Content-Type': 'application/json',
          ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ version: 1 }),
      },
      {
        ...testEnv,
        EXCHANGE_IP_LIMITER: { limit },
        STS: { getBundle },
      }
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(await response.json()).toMatchObject({
      error: { code: 'rate_limited', retryAt: now + 60_000 },
    });
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: ip });
    expect(getBundle).not.toHaveBeenCalled();
  }
);

it('limits registration before dispatching to the session object', async () => {
  const response = await app.request(
    'https://session-sync.test/v1/sessions/ses_limited',
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${await grant(personal('limited-user'))}` },
    },
    { ...testEnv, USER_REQUEST_LIMITER: { limit: async () => ({ success: false }) } }
  );
  expect(response.status).toBe(429);
  expect(response.headers.get('Retry-After')).toBe('60');
});

it('limits blob PUTs separately from ordinary authenticated requests', async () => {
  const response = await app.request(
    `https://session-sync.test/v1/sessions/ses_limited/blobs/${'a'.repeat(64)}`,
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${await grant(personal('limited-blob-user'))}` },
    },
    {
      ...testEnv,
      USER_REQUEST_LIMITER: { limit: async () => ({ success: true }) },
      USER_BLOB_LIMITER: { limit: async () => ({ success: false }) },
    }
  );
  expect(response.status).toBe(429);
  expect(response.headers.get('Retry-After')).toBe('60');
});

it('returns the session budget denial with the existing retry contract', async () => {
  const principal = personal(`session-limit-${crypto.randomUUID()}`);
  const id = newSessionID();
  const api = client(principal);
  expect((await api.register(id, crypto.randomUUID())).status).toBe(201);
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: id });
  await runInDurableObject(stub, instance => {
    const exposed = instance as unknown as { dataRateLimit: { tokens: number; updatedAt: number } };
    exposed.dataRateLimit.tokens = -1200;
    exposed.dataRateLimit.updatedAt = Date.now();
  });
  const response = await api.state(id);
  expect(response.status).toBe(429);
  expect(response.headers.get('Retry-After')).toBe('60');
  expect(await response.json()).toMatchObject({
    error: { code: 'rate_limited', retryAt: expect.any(Number) },
  });
});

it('calls the user block binding once per ten admitted batch requests', async () => {
  // Count purchases within one prepaid window.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const principal = personal(`batch-limit-${crypto.randomUUID()}`);
  const id = newSessionID();
  const sourceID = crypto.randomUUID();
  const api = client(principal);
  expect((await api.register(id, sourceID)).status).toBe(201);
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: id });
  await runInDurableObject(stub, instance => {
    const exposed = instance as unknown as { env: Env; chargedBlocks: number };
    exposed.chargedBlocks = 0;
    exposed.env = {
      ...exposed.env,
      USER_DATA_BLOCK_LIMITER: {
        limit: async () => {
          exposed.chargedBlocks++;
          return { success: true };
        },
      },
    };
  });
  for (let index = 0; index < 30; index++) {
    const response = await api.apply(
      id,
      batch(sourceID, index, index + 1, [{ op: 'put', kind: 'message', id: 'm', value: index }])
    );
    expect(response.status).toBe(200);
  }
  await runInDurableObject(stub, instance => {
    // Inspect the counter installed above on the real object instance.
    const exposed = instance as unknown as { chargedBlocks: number };
    expect(exposed.chargedBlocks).toBe(3);
  });
});

it('fails fast when the data block limiter hangs, releases reserved batch capacity, and recovers', async () => {
  const principal = personal(`hung-data-limit-${crypto.randomUUID()}`);
  const id = newSessionID();
  const sourceID = crypto.randomUUID();
  const api = client(principal);
  expect((await api.register(id, sourceID)).status).toBe(201);
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: id });
  const hung = vi.fn<RateLimit['limit']>(() => new Promise<never>(() => {}));
  await runInDurableObject(stub, instance => {
    const exposed = instance as unknown as { env: Env };
    exposed.env = { ...exposed.env, USER_DATA_BLOCK_LIMITER: { limit: hung } };
  });
  const responses = await Promise.all(
    Array.from({ length: 3 }, (_, index) =>
      api.apply(
        id,
        batch(sourceID, index, index + 1, [
          { op: 'put', kind: 'message', id: `m${index}`, value: index },
        ])
      )
    )
  );
  expect(hung).toHaveBeenCalledTimes(1);
  for (const response of responses) {
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('3');
    expect(await response.json()).toMatchObject({
      error: { code: 'service_overloaded' },
    });
  }
  await runInDurableObject(stub, instance => {
    const exposed = instance as unknown as { pendingBatchBytes: number; pendingBatches: number };
    expect(exposed.pendingBatchBytes).toBe(0);
    expect(exposed.pendingBatches).toBe(0);
  });
  await runInDurableObject(stub, instance => {
    const exposed = instance as unknown as { env: Env };
    exposed.env = {
      ...exposed.env,
      USER_DATA_BLOCK_LIMITER: { limit: async () => ({ success: true }) },
    };
  });
  const recovered = await api.apply(
    id,
    batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'recovered', value: 0 }])
  );
  expect(recovered.status).toBe(200);
}, 8_000);

it('keeps another user with prepaid credits unblocked while a purchase hangs', async () => {
  const organizationID = crypto.randomUUID();
  const owner = member(`owner-${crypto.randomUUID()}`, organizationID);
  const other = member(`other-${crypto.randomUUID()}`, organizationID);
  const id = newSessionID();
  const api = client(owner);
  expect((await api.register(id, crypto.randomUUID())).status).toBe(201);
  const stub = getSessionSyncDOStub(testEnv, { tenant: owner.tenant, sessionID: id });
  const outcomes = await runInDurableObject(stub, async instance => {
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const exposed = instance as unknown as {
      env: Env;
      dataRateLimit: {
        credits: Map<string, number>;
        windowEnd: number;
        tokens: number;
        updatedAt: number;
      };
    };
    exposed.env = {
      ...exposed.env,
      USER_DATA_BLOCK_LIMITER: {
        limit: () => {
          calls++;
          started.resolve();
          return new Promise<never>(() => {});
        },
      },
    };
    exposed.dataRateLimit.credits.set(owner.userID, 5);
    exposed.dataRateLimit.windowEnd = Date.now() + 600_000;
    exposed.dataRateLimit.tokens = 1200;
    exposed.dataRateLimit.updatedAt = Date.now();
    let hungSettled = false;
    const hungRequest = instance.getState({ principal: other, sessionID: id });
    void hungRequest.then(
      () => {
        hungSettled = true;
      },
      () => {
        hungSettled = true;
      }
    );
    await started.promise;
    const ownerState = await instance.getState({ principal: owner, sessionID: id });
    expect(hungSettled).toBe(false);
    const hungState = await hungRequest;
    return { calls, ownerState, hungState };
  });
  expect(outcomes.ownerState.ok).toBe(true);
  expect(outcomes.calls).toBe(1);
  expect(outcomes.hungState).toMatchObject({
    ok: false,
    error: { code: 'service_overloaded', details: { retryAt: expect.any(Number) } },
  });
}, 8_000);

it('keeps one user within its aggregate prepaid ceiling across many session objects', async () => {
  const principal = personal(`aggregate-limit-${crypto.randomUUID()}`);
  const api = client(principal);
  const ids = Array.from({ length: 8 }, newSessionID);
  const blockLimit = 3;
  let successfulCharges = 0;
  const limiter: RateLimit = {
    limit: async ({ key }) => {
      expect(key).toBe(principal.userID);
      if (successfulCharges === blockLimit) return { success: false };
      successfulCharges++;
      return { success: true };
    },
  };
  for (const sessionID of ids) {
    expect((await api.register(sessionID, crypto.randomUUID())).status).toBe(201);
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, instance => {
      // Replace only the binding; admission still runs in each real session object.
      const exposed = instance as unknown as { env: Env };
      exposed.env = { ...exposed.env, USER_DATA_BLOCK_LIMITER: limiter };
    });
  }
  let admitted = 0;
  const check = async (response: Response) => {
    if (response.status === 200) {
      admitted++;
    } else {
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(await response.json()).toMatchObject({
        error: { code: 'rate_limited', retryAt: expect.any(Number) },
      });
    }
    expect(admitted).toBeLessThanOrEqual(10 * successfulCharges);
  };
  // A fresh session cannot admit even its first request without charging the user.
  for (const id of ids) await check(await api.state(id));
  expect(admitted).toBe(blockLimit);
  expect(successfulCharges).toBe(blockLimit);
  // Spread further requests over all sessions, consuming purchased credits only.
  // Window expiry may discard unused credits, but must never increase admission.
  for (let round = 0; round < 10; round++) {
    for (const response of await Promise.all(ids.map(id => api.state(id)))) await check(response);
  }
  expect(admitted).toBeLessThanOrEqual(10 * blockLimit);
  for (const id of ids) {
    const response = await api.state(id);
    expect(response.status).toBe(429);
    await check(response);
  }
}, 15_000);
