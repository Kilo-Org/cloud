import { describe, expect, it } from 'vitest';

import { app } from '../src/app';
import type { SessionSyncDO } from '../src/dos/SessionSyncDO';
import type { Env } from '../src/env';
import { grant, newSessionID, personal, testEnv } from './helpers';

/** A binding whose session object fails every call with the supplied error. */
function failingSessionEnv(fail: () => never): Env {
  const stub = { getState: fail } as unknown as DurableObjectStub<SessionSyncDO>;
  return {
    ...testEnv,
    SESSION_SYNC_DO: {
      idFromName: (name: string) => name,
      get: () => stub,
    } as unknown as DurableObjectNamespace<SessionSyncDO>,
  };
}

describe('native Durable Object retries', () => {
  it('returns the same empty creator index page on repeated reads', async () => {
    const stub = testEnv.SESSION_SYNC_TENANT_DO.getByName(
      JSON.stringify(['user', `empty-index-${crypto.randomUUID()}`])
    );
    const first = await stub.listCreatedSessions({ limit: 10 });
    expect(first).toEqual({ ok: true, value: { items: [], next: null } });
    expect(await stub.listCreatedSessions({ limit: 10 })).toEqual(first);
  });

  it('returns the same populated creator index page on repeated reads', async () => {
    const principal = personal(`index-${crypto.randomUUID()}`);
    const stub = testEnv.SESSION_SYNC_TENANT_DO.getByName(
      JSON.stringify(['user', principal.tenant.id])
    );
    const sessions = [newSessionID(), newSessionID()];
    for (const sessionID of sessions) {
      expect((await stub.trackCreatedSession({ principal, sessionID })).ok).toBe(true);
    }
    const first = await stub.listCreatedSessions({ limit: 10 });
    const second = await stub.listCreatedSessions({ limit: 10 });
    expect(second).toEqual(first);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.items.map(item => item.sessionID).sort()).toEqual([...sessions].sort());
    expect(first.value.next).toBeNull();
  });

  it('reports created on the first registration and not on the second', async () => {
    const principal = personal(`register-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = testEnv.SESSION_SYNC_DO.getByName(
      JSON.stringify([principal.tenant.type, principal.tenant.id, sessionID])
    );
    const input = {
      principal,
      sessionID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    };
    const first = await stub.register(input);
    const second = await stub.register(input);
    expect(first.ok && first.value.created).toBe(true);
    expect(second.ok && second.value.created).toBe(false);
  });

  it('does not retry a retryable Durable Object failure at the application layer', async () => {
    const principal = personal(`retryable-${crypto.randomUUID()}`);
    let attempts = 0;
    const failure = Object.assign(new Error('connection dropped'), { retryable: true });
    const response = await app.request(
      `https://session-sync.test/v1/sessions/${newSessionID()}`,
      { headers: { authorization: `Bearer ${await grant(principal)}` } },
      failingSessionEnv(() => {
        attempts++;
        throw failure;
      })
    );
    expect(attempts).toBe(1);
    expect(response.status).toBe(500);
  });

  it('answers an overloaded Durable Object failure after one attempt', async () => {
    const principal = personal(`overloaded-${crypto.randomUUID()}`);
    let attempts = 0;
    const failure = Object.assign(new Error('Durable Object is overloaded.'), {
      retryable: true,
      overloaded: true,
    });
    const response = await app.request(
      `https://session-sync.test/v1/sessions/${newSessionID()}`,
      { headers: { authorization: `Bearer ${await grant(principal)}` } },
      failingSessionEnv(() => {
        attempts++;
        throw failure;
      })
    );
    expect(attempts).toBe(1);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: 'service_overloaded' },
    });
  });

  it('rejects a stub retry budget outside the platform range', () => {
    expect(() =>
      testEnv.SESSION_SYNC_DO.getByName('invalid-retries', { retry: { maxRetries: 11 } })
    ).toThrow(RangeError);
    expect(() =>
      testEnv.SESSION_SYNC_DO.getByName('invalid-retry-window', { retry: { timeoutMs: 499 } })
    ).toThrow(RangeError);
  });
});
