import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  assertTombstoneSettled,
  tombstoneSessionSyncSession,
  updateSessionSyncMetadata,
  type SessionSyncLifecycleEnv,
} from './session-sync-hosted-lifecycle';

const input = {
  kiloUserId: 'user-1',
  organizationId: null,
  kiloSessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
};

function binding() {
  return {
    sessionID: input.kiloSessionId,
    tenant: { type: 'user' as const, id: input.kiloUserId },
    creatorID: input.kiloUserId,
    producerEpoch: 2,
    hostedAllocationID: 'alloc-a',
    sourceID: null,
    retentionPolicy: 'hosted_explicit' as const,
    cloudAgentSessionId: input.cloudAgentSessionId,
    createdOnPlatform: null,
    title: null,
    deleted: true,
    deletedAt: 1,
  };
}

type MintTokens = NonNullable<SessionSyncLifecycleEnv['STS']>['mintTokens'];

const RPC_RECEIVER_MISSING = 'The RPC receiver does not implement the method "mintTokens"';

/**
 * A strict Workers service binding. Its method runs only when the receiver is the binding itself,
 * and the method handle cannot be re-bound: workerd answers the receiver error for a bound copy
 * even though `Function.prototype.bind` keeps the stub as `this`. `mints` counts accepted calls.
 */
function strictSts(): NonNullable<SessionSyncLifecycleEnv['STS']> & { mints: number } {
  const binding = {
    mints: 0,
    async mintTokens(this: unknown, request: MintRequest): Promise<MintResult> {
      if (this !== binding) throw new TypeError(RPC_RECEIVER_MISSING);
      binding.mints += 1;
      const expiresAt = Math.floor(Date.now() / 1000) + 600;
      return {
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued',
          audience,
          scope,
          token: 'sts-token',
          jti: 'jti',
          expiresAt,
        })),
      };
    },
  };
  Object.defineProperty(binding.mintTokens, 'bind', {
    value: () => async () => {
      throw new TypeError(RPC_RECEIVER_MISSING);
    },
  });
  return binding;
}

/** Session Sync answering one hosted session for a delete or a metadata patch. */
function sessionSync() {
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ session: binding() }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  );
  return { fetch } as unknown as Fetcher;
}

function configuredEnv(
  answer: { status?: number; body?: unknown },
  mint?: MintTokens
): SessionSyncLifecycleEnv {
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json' },
      })
  );
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: {
      mintTokens:
        mint ??
        (async () => ({
          status: 'ok' as const,
          tokens: [
            {
              status: 'issued' as const,
              audience: 'session-sync',
              scope: 'session-sync:hosted-lifecycle.write',
              token: 'sts-token',
              jti: 'jti',
              expiresAt: Math.floor(Date.now() / 1000) + 600,
            },
          ],
        })),
    },
    SESSION_SYNC: { fetch } as unknown as Fetcher,
  };
}

describe('session-sync tombstone dependency handling', () => {
  it('fails a configured deployment whose token mint is transiently unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = configuredEnv({}, async () => {
      throw new Error('sts unavailable');
    });
    await expect(tombstoneSessionSyncSession({ env, ...input })).resolves.toBe('failed');
    // The durable deletion journal must retry instead of committing an orphan tombstone.
    expect(() => assertTombstoneSettled('failed')).toThrow('session_sync_tombstone_failed');
    vi.restoreAllMocks();
  });

  it('treats only an unconfigured deployment as unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(tombstoneSessionSyncSession({ env: {}, ...input })).resolves.toBe('unavailable');
    expect(() => assertTombstoneSettled('unavailable')).not.toThrow();
    // A deployment with a binding but no STS broker is also unconfigured, not failed.
    await expect(
      tombstoneSessionSyncSession({
        env: { SESSION_SYNC: configuredEnv({}).SESSION_SYNC },
        ...input,
      })
    ).resolves.toBe('unavailable');
    vi.restoreAllMocks();
  });

  it('reports a deleted tombstone and treats a missing session as already clean', async () => {
    const deleted = await tombstoneSessionSyncSession({
      env: configuredEnv({ body: { session: binding() } }),
      ...input,
    });
    expect(deleted).toBe('deleted');

    const missing = await tombstoneSessionSyncSession({
      env: configuredEnv({
        status: 404,
        body: { error: { code: 'session_not_found', message: 'missing' } },
      }),
      ...input,
    });
    expect(missing).toBe('missing');
  });

  it('reports a service refusal as failed so a retry finishes it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      tombstoneSessionSyncSession({
        env: configuredEnv({
          status: 409,
          body: { error: { code: 'source_conflict', message: 'binding moved' } },
        }),
        ...input,
      })
    ).resolves.toBe('failed');
    vi.restoreAllMocks();
  });
});

describe('session-sync lifecycle minting', () => {
  it('tombstones through the STS binding itself', async () => {
    const sts = strictSts();
    await expect(
      tombstoneSessionSyncSession({
        env: {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: sts,
          SESSION_SYNC: sessionSync(),
        },
        ...input,
      })
    ).resolves.toBe('deleted');
    expect(sts.mints).toBe(1);
  });

  it('patches the metadata through the STS binding itself', async () => {
    const sts = strictSts();
    await expect(
      updateSessionSyncMetadata({
        env: {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: sts,
          SESSION_SYNC: sessionSync(),
        },
        ...input,
        title: 'Renamed',
      })
    ).resolves.toBe(true);
    expect(sts.mints).toBe(1);
  });
});
