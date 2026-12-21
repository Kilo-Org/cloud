import { env } from 'cloudflare:workers';
import { createSessionSyncInternalClient } from '@kilocode/worker-utils/session-sync-internal-client';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://session-sync.test';

function fixture(): Fetcher {
  return (env as unknown as { SESSION_SYNC_CLIENT_FIXTURE: Fetcher }).SESSION_SYNC_CLIENT_FIXTURE;
}

function client() {
  const binding = fixture();
  return createSessionSyncInternalClient({
    origin: ORIGIN,
    token: 'fixture-token',
    fetch: binding.fetch.bind(binding) as typeof fetch,
  });
}

const principal = { userID: 'user-1', tenant: { type: 'user' as const, id: 'user-1' } };

describe('Session Sync internal client in workerd', () => {
  it('completes a valid request over a service binding', async () => {
    await expect(
      client().precreateHostedSession('ses_fixture', {
        version: 1,
        principal,
        allocationID: 'alloc-1',
      })
    ).resolves.toMatchObject({ ok: true, value: { created: true, adopted: false } });
  });

  it('returns transport_error for a redirect and never requests the redirect target', async () => {
    const binding = fixture();
    await binding.fetch(`${ORIGIN}/fixture/reset`);

    const result = await client().precreateHostedSession('ses_redirected', {
      version: 1,
      principal,
      allocationID: 'alloc-1',
    });
    expect(result).toEqual({
      ok: false,
      status: 302,
      code: 'transport_error',
      message: 'The Session Sync request was redirected',
    });

    const hits: unknown = await (await binding.fetch(`${ORIGIN}/fixture/hits`)).json();
    expect(hits).toEqual({ hits: 0 });
  });
});
