import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import {
  UTS_LOGOUT_TOKEN_JWT_TYPE,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
} from '@kilocode/uts-contracts';
import { SignJWT, generateKeyPair } from 'jose';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createUtsDb } from '../../src/db/client';
import {
  BACKCHANNEL_LOGOUT_MAX_AGE_HOURS,
  BACKCHANNEL_LOGOUT_MAX_AGE_MS,
  BACKCHANNEL_LOGOUT_MAX_ATTEMPTS,
  BACKCHANNEL_LOGOUT_RETENTION_DAYS,
  type BackchannelLogoutOutboxAccess,
  type ClaimedBackchannelLogout,
  backchannelLogoutBackoffSeconds,
  enqueueBackchannelLogoutsForFamilies,
  isRetryableBackchannelLogoutFailure,
  pruneBackchannelLogoutOutbox,
  settleBackchannelLogout,
  sweepBackchannelLogouts,
} from '../../src/oauth/backchannel-logout-outbox';

const ISSUER = 'https://uts.kiloapps.io';
const CLIENT_ID = 'https://rp.example.com/client.json';
const LOGOUT_URI = 'https://rp.example.com/oidc/backchannel-logout';

const config = {
  environment: 'production' as const,
  endpoints: { issuer: ISSUER, jwksUri: `${ISSUER}/jwks` },
} as never;

function dohAnswer(name: string, type: 'A' | 'AAAA', addresses: string[]): Response {
  const recordType = type === 'A' ? 1 : 28;
  return Response.json({
    Status: 0,
    TC: false,
    Question: [{ name: `${name}.`, type: recordType }],
    Answer: addresses.map(data => ({ type: recordType, data })),
  });
}

function dnsAwareFetch(
  post: (url: string) => Response | Promise<Response>,
  addresses: string[] = [[93, 184, 216, 34].join('.')]
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === 'cloudflare-dns.com') {
      const name = parsed.searchParams.get('name') ?? '';
      const type = parsed.searchParams.get('type') === 'AAAA' ? 'AAAA' : 'A';
      return dohAnswer(name, type, type === 'A' ? addresses : []);
    }
    return post(url);
  }) as typeof fetch;
}

describe('OIDC OP Back-Channel Logout durable outbox sweeper', () => {
  it('derives delivery and retention windows from exported constants matching the delete guard', async () => {
    expect(BACKCHANNEL_LOGOUT_MAX_AGE_HOURS).toBe(24);
    expect(BACKCHANNEL_LOGOUT_RETENTION_DAYS).toBe(7);
    expect(BACKCHANNEL_LOGOUT_MAX_AGE_MS).toBe(BACKCHANNEL_LOGOUT_MAX_AGE_HOURS * 60 * 60 * 1000);

    const queries: Array<{ text: string; values: unknown[] }> = [];
    const client = {
      query: async (
        input: string | { text: string; values?: unknown[] },
        maybeValues?: unknown[]
      ) => {
        const text = typeof input === 'string' ? input : input.text;
        const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
        queries.push({ text, values });
        return { rows: [], fields: [], rowCount: 0, command: 'DELETE' };
      },
    };
    const db = createUtsDb(client as unknown as pg.Client);
    await pruneBackchannelLogoutOutbox(db);

    expect(queries).toHaveLength(1);
    const { text, values } = queries[0];
    expect(text).toMatch(/make_interval\(days => \$\d+\)/);
    expect(text).toMatch(/make_interval\(hours => \$\d+\)/);
    expect(text).not.toMatch(/interval\s+'/);
    expect(values).toContain(BACKCHANNEL_LOGOUT_RETENTION_DAYS);
    expect(values).toContain(BACKCHANNEL_LOGOUT_MAX_AGE_HOURS);

    const guardSql = readFileSync(
      fileURLToPath(
        new URL('../../drizzle/0159_backchannel_logout_outbox_access.sql', import.meta.url)
      ),
      'utf8'
    );
    expect(guardSql).toContain(`interval '${BACKCHANNEL_LOGOUT_RETENTION_DAYS} days'`);
    expect(guardSql).toContain(`interval '${BACKCHANNEL_LOGOUT_MAX_AGE_HOURS} hours'`);
  });

  it('binds the canonical OIDC scope constants when enqueueing backchannel logouts', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const client = {
      query: async (
        input: string | { text: string; values?: unknown[] },
        maybeValues?: unknown[]
      ) => {
        const text = typeof input === 'string' ? input : input.text;
        const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
        queries.push({ text, values });
        return { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
      },
    };
    const db = createUtsDb(client as unknown as pg.Client);

    await expect(
      enqueueBackchannelLogoutsForFamilies(db, ['11111111-1111-4111-8111-111111111111'])
    ).resolves.toBe(0);

    expect(queries).toHaveLength(1);
    const { text, values } = queries[0];
    expect(text).not.toContain('uts:openid');
    expect(values).toContain(UTS_OPENID_SCOPE);
    expect(values).toContain(UTS_OPENID_EMAIL_SCOPE);
  });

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
    expect(backchannelLogoutBackoffSeconds(4)).toBe(480);
    expect(backchannelLogoutBackoffSeconds(5)).toBe(960);
  });

  it('refuses inactive or URI-changed clients without sending, isolates settle errors, and enforces in-round deadlines', async () => {
    const nowMs = 1_800_000_000_000;
    let currentMs = nowMs;
    const settledReasons: Array<{ id: string; status: string; reason?: string }> = [];
    const claimedOptionsSeen: unknown[] = [];
    const fetchUrls: string[] = [];

    const rows: ClaimedBackchannelLogout[] = [
      {
        id: 'row-inactive',
        claimId: 'claim-1',
        clientId: CLIENT_ID,
        subject: 'u1',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        attempts: 0,
        createdAt: new Date(nowMs),
        clientActive: false,
        currentLogoutUri: null,
      },
      {
        id: 'row-changed',
        claimId: 'claim-1',
        clientId: CLIENT_ID,
        subject: 'u2',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        attempts: 0,
        createdAt: new Date(nowMs),
        clientActive: true,
        currentLogoutUri: 'https://rp.example.com/new-logout',
      },
      {
        id: 'row-settle-throws',
        claimId: 'claim-1',
        clientId: CLIENT_ID,
        subject: 'u3',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        attempts: 0,
        createdAt: new Date(nowMs),
        clientActive: true,
        currentLogoutUri: LOGOUT_URI,
      },
      {
        id: 'row-ok',
        claimId: 'claim-1',
        clientId: CLIENT_ID,
        subject: 'u4',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        attempts: 0,
        createdAt: new Date(nowMs),
        clientActive: true,
        currentLogoutUri: LOGOUT_URI,
      },
      {
        id: 'row-after-deadline',
        claimId: 'claim-1',
        clientId: CLIENT_ID,
        subject: 'u5',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
        attempts: 0,
        createdAt: new Date(nowMs),
        clientActive: true,
        currentLogoutUri: LOGOUT_URI,
      },
    ];

    const releasedIds: string[] = [];
    let claimedOnce = false;
    const outbox: BackchannelLogoutOutboxAccess = async work =>
      work({
        claim: async (_limit, _now, options) => {
          claimedOptionsSeen.push(options);
          if (claimedOnce) return [];
          claimedOnce = true;
          return rows;
        },
        settle: async (claimed, outcome) => {
          if (claimed.id === 'row-settle-throws') throw new Error('transient settle boom');
          settledReasons.push({
            id: claimed.id,
            status: outcome.status,
            ...(outcome.status === 'sent' ? {} : { reason: outcome.reason }),
          });
          // Advance clock past the sweep deadline after slice 1 settles so slice 2 does not start.
          if (claimed.id === 'row-ok') currentMs += 30_000;
          return { status: outcome.status === 'sent' ? 'sent' : 'failed' };
        },
        release: async unprocessed => {
          releasedIds.push(...unprocessed.map(r => r.id));
        },
        prune: async () => 0,
      });

    const summary = await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken: async () => ({ status: 'signed', token: 'eyJ.e30.sig' }),
      fetchImpl: dnsAwareFetch(url => {
        fetchUrls.push(url);
        return new Response(null, { status: 200 });
      }),
      now: () => new Date(currentMs),
      sids: [rows[0].sid],
      deadlineMs: 25_000,
    });

    expect(claimedOptionsSeen).toEqual([{ sids: [rows[0].sid] }]);
    // Only row-settle-throws and row-ok invoked HTTP fetch; inactive, changed, and post-deadline did not.
    expect(fetchUrls).toHaveLength(2);
    expect(settledReasons).toEqual([
      { id: 'row-inactive', status: 'refused', reason: 'client_inactive' },
      { id: 'row-changed', status: 'refused', reason: 'logout_uri_changed' },
      { id: 'row-ok', status: 'sent' },
    ]);
    expect(releasedIds).toEqual(['row-after-deadline']);
    expect(summary).toEqual({ claimed: 4, sent: 1, retried: 0, failed: 2, pruned: 0 });
  });

  it('signs and sends no Logout Token for a client that asks for an unserved algorithm', async () => {
    const settled: unknown[] = [];
    let rounds = 0;
    const outbox: BackchannelLogoutOutboxAccess = async work =>
      work({
        claim: async () =>
          rounds++ > 0
            ? []
            : [
                {
                  id: 'row-unserved',
                  claimId: 'claim-1',
                  clientId: CLIENT_ID,
                  subject: 'u1',
                  sid: crypto.randomUUID(),
                  backchannelLogoutUri: LOGOUT_URI,
                  attempts: 0,
                  createdAt: new Date(),
                  clientActive: true,
                  currentLogoutUri: LOGOUT_URI,
                  idTokenAlgUnserved: true,
                },
              ],
        settle: async (_claimed, outcome) => {
          settled.push(outcome);
          return { status: 'failed' };
        },
        prune: async () => 0,
      });
    const unexpected = async () => {
      throw new Error('unexpected Logout Token');
    };
    await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken: unexpected,
      fetchImpl: unexpected,
    });
    expect(settled).toEqual([
      { clientId: CLIENT_ID, status: 'refused', reason: 'id_token_alg_unserved' },
    ]);
  });

  it('permanently fails a queued logout target whose DNS resolves to a non-public address', async () => {
    const settled: unknown[] = [];
    let rounds = 0;
    const outbox: BackchannelLogoutOutboxAccess = async work =>
      work({
        claim: async () =>
          rounds++ > 0
            ? []
            : [
                {
                  id: 'row-private-resolution',
                  claimId: 'claim-1',
                  clientId: CLIENT_ID,
                  subject: 'u1',
                  sid: crypto.randomUUID(),
                  backchannelLogoutUri: LOGOUT_URI,
                  attempts: 0,
                  createdAt: new Date(),
                  clientActive: true,
                  currentLogoutUri: LOGOUT_URI,
                },
              ],
        settle: async (_claimed, outcome) => {
          settled.push(outcome);
          return { status: 'failed' };
        },
        prune: async () => 0,
      });
    const signLogoutToken = async () => {
      throw new Error('unexpected Logout Token');
    };
    const post = async () => {
      throw new Error('unexpected outbound POST');
    };
    await sweepBackchannelLogouts({
      outbox,
      config,
      signLogoutToken,
      fetchImpl: dnsAwareFetch(post, ['127.0.0.1']),
    });
    expect(settled).toEqual([
      { clientId: CLIENT_ID, status: 'refused', reason: 'names a private host' },
    ]);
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

    const fetcher = dnsAwareFetch(url => {
      if (url === LOGOUT_URI) {
        retryRowCalls += 1;
        return new Response(null, { status: retryRowCalls === 1 ? 503 : 200 });
      }
      return new Response(null, { status: 400 });
    });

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

  it('writes an issuance audit event in settleBackchannelLogout only when a Logout Token was signed', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const client = {
      query: async (
        input: string | { text: string; values?: unknown[] },
        maybeValues?: unknown[]
      ) => {
        const text = typeof input === 'string' ? input : input.text;
        const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
        queries.push({ text, values });
        return {
          rows: /returning status/i.test(text) ? [{ status: 'sent' }] : [],
          fields: [],
          rowCount: 1,
          command: 'SELECT',
        };
      },
    };
    const db = createUtsDb(client as unknown as pg.Client);
    const now = new Date('2026-01-02T03:04:05.000Z');
    const claimed: ClaimedBackchannelLogout = {
      id: crypto.randomUUID(),
      claimId: crypto.randomUUID(),
      clientId: CLIENT_ID,
      subject: 'user-audit-1',
      sid: crypto.randomUUID(),
      backchannelLogoutUri: LOGOUT_URI,
      attempts: 0,
      createdAt: now,
      signedResponseAlg: 'ES384',
    };

    // Signed and sent -> writes ai.kilo.uts.backchannel_logout.issued with outcome success.
    const sentJti = crypto.randomUUID();
    await settleBackchannelLogout(
      db,
      claimed,
      { clientId: CLIENT_ID, status: 'sent', httpStatus: 204, tokenJti: sentJti },
      now,
      'production'
    );
    const sentAudit = queries.find(q => /insert into\s+(?:"uts"\.)?"audit_events"/i.test(q.text));
    expect(sentAudit).toBeDefined();
    expect(sentAudit!.values).toContain('ai.kilo.uts.backchannel_logout.issued');
    expect(sentAudit!.values).toContain('user-audit-1');
    const sentEnvelope = JSON.parse(
      String(sentAudit!.values.find(v => typeof v === 'string' && v.startsWith('{')))
    ) as { data: { outcome: string; attributes: Record<string, unknown> } };
    expect(sentEnvelope.data.outcome).toBe('success');
    expect(sentEnvelope.data.attributes).toEqual({
      clientId: CLIENT_ID,
      sid: claimed.sid,
      jti: sentJti,
      attempt: 1,
      alg: 'ES384',
      httpStatus: 204,
    });

    // Signed then HTTP 503 -> still writes issuance audit with outcome failure and reason.
    queries.length = 0;
    const failedJti = crypto.randomUUID();
    await settleBackchannelLogout(
      db,
      claimed,
      { clientId: CLIENT_ID, status: 'failed', reason: 'http_503', tokenJti: failedJti },
      now,
      'production'
    );
    const failedAudit = queries.find(q => /insert into\s+(?:"uts"\.)?"audit_events"/i.test(q.text));
    expect(failedAudit).toBeDefined();
    const failedEnvelope = JSON.parse(
      String(failedAudit!.values.find(v => typeof v === 'string' && v.startsWith('{')))
    ) as { data: { outcome: string; outcomeDetail?: string; attributes: Record<string, unknown> } };
    expect(failedEnvelope.data.outcome).toBe('failure');
    expect(failedEnvelope.data.outcomeDetail).toBe('http_503');
    expect(failedEnvelope.data.attributes).toMatchObject({
      jti: failedJti,
      reason: 'http_503',
    });

    // Refused or pre-sign failed (no tokenJti) -> writes no issuance audit row.
    queries.length = 0;
    await settleBackchannelLogout(
      db,
      claimed,
      { clientId: CLIENT_ID, status: 'failed', reason: 'unavailable' },
      now,
      'production'
    );
    await settleBackchannelLogout(
      db,
      claimed,
      { clientId: CLIENT_ID, status: 'refused', reason: 'client_inactive' },
      now,
      'production'
    );
    expect(queries.some(q => /insert into\s+(?:"uts"\.)?"audit_events"/i.test(q.text))).toBe(false);
  });
});
