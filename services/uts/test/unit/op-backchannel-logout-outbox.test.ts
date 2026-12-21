import { UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { SignJWT, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  BACKCHANNEL_LOGOUT_MAX_ATTEMPTS,
  type BackchannelLogoutOutboxAccess,
  type ClaimedBackchannelLogout,
  backchannelLogoutBackoffSeconds,
  isRetryableBackchannelLogoutFailure,
  sweepBackchannelLogouts,
} from '../../src/oauth/backchannel-logout-outbox';

const ISSUER = 'https://uts.kiloapps.io';
const CLIENT_ID = 'https://rp.example.com/client.json';
const LOGOUT_URI = 'https://rp.example.com/oidc/backchannel-logout';

const config = {
  environment: 'production' as const,
  endpoints: { issuer: ISSUER, jwksUri: `${ISSUER}/jwks` },
} as never;

describe('OIDC OP Back-Channel Logout durable outbox sweeper', () => {
  it('classifies retryable vs permanent failures and computes exponential backoff', () => {
    expect(
      isRetryableBackchannelLogoutFailure({ clientId: CLIENT_ID, status: 'sent', httpStatus: 200 })
    ).toBe(false);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'refused',
        reason: 'names a private host',
      })
    ).toBe(false);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'http_400',
      })
    ).toBe(false);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'http_404',
      })
    ).toBe(false);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'http_500',
      })
    ).toBe(true);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'http_503',
      })
    ).toBe(true);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'http_429',
      })
    ).toBe(true);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'network_error',
      })
    ).toBe(true);
    expect(
      isRetryableBackchannelLogoutFailure({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'unavailable',
      })
    ).toBe(true);

    expect(backchannelLogoutBackoffSeconds(1)).toBe(60);
    expect(backchannelLogoutBackoffSeconds(2)).toBe(120);
    expect(backchannelLogoutBackoffSeconds(3)).toBe(240);
    expect(backchannelLogoutBackoffSeconds(6)).toBe(1920);
  });

  it('retries transient 503 failures with backoff, succeeds on retry, and permanently fails 400/SSRF rows', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const nowMs = 1_800_000_000_000;
    let currentMs = nowMs;

    type Row = {
      id: string;
      clientId: string;
      subject: string;
      sid: string;
      backchannelLogoutUri: string;
      status: 'pending' | 'sent' | 'failed';
      attempts: number;
      nextAttemptAt: number;
      createdAt: number;
      lastError: string | null;
    };

    const rows: Row[] = [
      {
        id: crypto.randomUUID(),
        clientId: CLIENT_ID,
        subject: 'user-retry',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowMs,
        createdAt: nowMs,
        lastError: null,
      },
      {
        id: crypto.randomUUID(),
        clientId: 'https://bad.example.com/client.json',
        subject: 'user-400',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: 'https://bad.example.com/logout',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowMs,
        createdAt: nowMs,
        lastError: null,
      },
      {
        id: crypto.randomUUID(),
        clientId: 'https://ssrf.example.com/client.json',
        subject: 'user-ssrf',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: 'https://127.0.0.1/logout',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowMs,
        createdAt: nowMs,
        lastError: null,
      },
    ];

    let retryRowCalls = 0;
    let prunedCalls = 0;
    const outbox: BackchannelLogoutOutboxAccess = async work =>
      work({
        claim: async (limit, now) => {
          const due = rows
            .filter(r => r.status === 'pending' && r.nextAttemptAt <= now.getTime())
            .slice(0, limit);
          return due.map<ClaimedBackchannelLogout>(r => ({
            id: r.id,
            claimId: crypto.randomUUID(),
            clientId: r.clientId,
            subject: r.subject,
            sid: r.sid,
            backchannelLogoutUri: r.backchannelLogoutUri,
            attempts: r.attempts,
            createdAt: new Date(r.createdAt),
          }));
        },
        settle: async (claimed, outcome, now) => {
          const row = rows.find(r => r.id === claimed.id)!;
          row.attempts += 1;
          if (outcome.status === 'sent') {
            row.status = 'sent';
            row.lastError = null;
            return { status: 'sent' };
          }
          if (
            row.attempts < BACKCHANNEL_LOGOUT_MAX_ATTEMPTS &&
            isRetryableBackchannelLogoutFailure(outcome)
          ) {
            row.nextAttemptAt =
              now.getTime() + backchannelLogoutBackoffSeconds(row.attempts) * 1000;
            row.lastError = outcome.reason;
            return { status: 'pending' };
          }
          row.status = 'failed';
          row.lastError = outcome.reason;
          return { status: 'failed' };
        },
        prune: async () => {
          prunedCalls += 1;
          return 0;
        },
      });

    const fetcher = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === LOGOUT_URI) {
        retryRowCalls += 1;
        return new Response(null, { status: retryRowCalls === 1 ? 503 : 200 });
      }
      return new Response(null, { status: 400 });
    }) as typeof fetch;

    const signLogoutToken = async (claims: Record<string, unknown>) => ({
      status: 'signed' as const,
      token: await new SignJWT(claims)
        .setProtectedHeader({
          alg: 'EdDSA',
          typ: UTS_LOGOUT_TOKEN_JWT_TYPE,
          kid: 'uts-token-00-k',
        })
        .sign(pair.privateKey),
    });

    // Pass 1: row 0 gets 503 -> pending with 60s backoff; row 1 gets 400 -> failed; row 2 -> SSRF failed.
    const pass1 = await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken: claims => signLogoutToken(claims as unknown as Record<string, unknown>),
      fetchImpl: fetcher,
      now: () => new Date(currentMs),
      prune: true,
    });
    expect(pass1).toEqual({ claimed: 3, sent: 0, retried: 1, failed: 2, pruned: 0 });
    expect(prunedCalls).toBe(1);
    expect(rows[0].status).toBe('pending');
    expect(rows[0].attempts).toBe(1);
    expect(rows[0].nextAttemptAt).toBe(nowMs + 60_000);
    expect(rows[1].status).toBe('failed');
    expect(rows[2].status).toBe('failed');

    // Before backoff elapses: nothing claimed.
    currentMs = nowMs + 30_000;
    const early = await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken: claims => signLogoutToken(claims as unknown as Record<string, unknown>),
      fetchImpl: fetcher,
      now: () => new Date(currentMs),
    });
    expect(early.claimed).toBe(0);

    // After 60s backoff: row 0 is retried and succeeds (200 -> sent).
    currentMs = nowMs + 60_000;
    const pass2 = await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken: claims => signLogoutToken(claims as unknown as Record<string, unknown>),
      fetchImpl: fetcher,
      now: () => new Date(currentMs),
    });
    expect(pass2).toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0, pruned: 0 });
    expect(rows[0].status).toBe('sent');
    expect(rows[0].attempts).toBe(2);
  });
});
