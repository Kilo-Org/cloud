import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_KNOWN_SERVICES,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_SERVICES,
  InternalReadProxyManageResultSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  type AuditEvent,
  type InternalReadProxyManageResult,
  type InternalReadProxyKnownService,
  type InternalReadProxyTokenSummary,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { auditShardStub, readConfig, tokenLedgerStub } from '../../src/env';
import { handleRequest, sweepActiveTokensAgainstUtsFeed, type HandlerDeps } from '../../src/index';
import { sha256Hex, type TokenLedgerDO } from '../../src/token-ledger';
import { fakeAuthDeps, withMintBindingFor } from './fake-auth';

const config = readConfig(env);

async function post(
  path: string,
  body: unknown,
  {
    subject = 'admin-1',
    headers = {},
    deps = {},
  }: {
    subject?: string;
    headers?: Record<string, string>;
    deps?: HandlerDeps;
  } = {}
): Promise<{ status: number; body: unknown }> {
  const authDeps = withMintBindingFor(fakeAuthDeps({}, subject), path, body);
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`https://internal-read-proxy.test${path}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fake-sts',
        [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    {
      ...env,
      DB_REPLICA: { connectionString: 'postgresql://fake' } as Hyperdrive,
    },

    ctx,
    { authDeps: () => authDeps, ...deps }
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: await res.json() };
}

/** A management call whose answer must match the management result contract. */
async function manage(
  path: string,
  body: unknown,
  subject?: string
): Promise<{ status: number; body: InternalReadProxyManageResult }> {
  const res = await post(path, body, subject === undefined ? {} : { subject });
  return { status: res.status, body: InternalReadProxyManageResultSchema.parse(res.body) };
}

function tokensOf(result: InternalReadProxyManageResult): InternalReadProxyTokenSummary[] {
  if (result.status !== 'listed') throw new Error(`expected listed, got ${result.status}`);
  return result.tokens;
}

/**
 * Runs `fn` while one service's ledger fails every token query (its token table is renamed away),
 * then restores the table.
 */
async function withBrokenLedger(
  service: InternalReadProxyKnownService,
  fn: () => Promise<void>
): Promise<void> {
  const stub = tokenLedgerStub(env, config, service);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('ALTER TABLE read_proxy_token RENAME TO read_proxy_token_hidden');
  });
  try {
    await fn();
  } finally {
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('ALTER TABLE read_proxy_token_hidden RENAME TO read_proxy_token');
    });
  }
}

async function mintDirect(
  service: InternalReadProxyKnownService,
  subject: string,
  nowMs = Date.now()
): Promise<{ token: string; tokenId: string }> {
  const res = await tokenLedgerStub(env, config, service).mint({
    subject,
    service,
    name: `${service} token`,
    ttlDays: 7,
    permissionGeneration: 1,
    ...(service === 'r2' ? { allowedBuckets: ['cloud-agent-runtime'] } : {}),
    nowMs,
  });
  if (res.status !== 'minted') throw new Error(`expected minted, got ${res.status}`);
  return { token: res.token, tokenId: res.summary.tokenId };
}

async function listFor(
  service: InternalReadProxyKnownService,
  subject: string
): Promise<InternalReadProxyTokenSummary[]> {
  const res = await tokenLedgerStub(env, config, service).list({ subject, service });
  if (res.status !== 'listed') throw new Error(`expected listed, got ${res.status}`);
  return res.tokens;
}

/** One raw data-plane db query response, so tests can read its headers. */
async function queryDb(token: string, subject: string, deps: HandlerDeps): Promise<Response> {
  const authDeps = fakeAuthDeps({}, subject);
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
    }),
    {
      ...env,
      DB_REPLICA: { connectionString: 'postgresql://fake' } as Hyperdrive,
    },
    ctx,
    { authDeps: () => authDeps, ...deps }
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const okQuery = () => ({
  status: 'ok' as const,
  columns: [{ name: 'n', dataTypeId: 23 }],
  rows: [[1]],
  rowCount: 1,
  truncated: false,
  durationMs: 4,
});

describe('internal-read-proxy multi-service ledgers', () => {
  it('keeps each service in its own ledger: tokens, listing, and authentication never cross', async () => {
    const subject = 'user-isolation';
    const axiom = await mintDirect('axiom', subject);
    expect(axiom.token.startsWith('kilo_irp_axiom_')).toBe(true);

    expect((await listFor('axiom', subject)).map(token => token.tokenId)).toEqual([axiom.tokenId]);
    expect(await listFor('db', subject)).toEqual([]);

    const tokenHash = await sha256Hex(axiom.token);
    expect(
      await tokenLedgerStub(env, config, 'db').authenticateAndConsumeRate({
        tokenHash,
        service: 'db',
      })
    ).toEqual({ status: 'unauthorized' });
    expect(
      await tokenLedgerStub(env, config, 'axiom').authenticateAndConsumeRate({
        tokenHash,
        service: 'db',
      })
    ).toEqual({ status: 'unauthorized' });
    expect(
      (
        await tokenLedgerStub(env, config, 'axiom').authenticateAndConsumeRate({
          tokenHash,
          service: 'axiom',
        })
      ).status
    ).toBe('ok');
  });

  it('refuses a write naming another service on a ledger already bound to one', async () => {
    const stub = env.TOKEN_LEDGER_DO.get(env.TOKEN_LEDGER_DO.idFromName('mismatch-ledger'));
    const minted = await stub.mint({
      subject: 'user-mismatch',
      service: 'axiom',
      name: 'Bound',
      ttlDays: 7,
      permissionGeneration: 1,
    });
    expect(minted.status).toBe('minted');
    await runInDurableObject(stub, async inst => {
      await expect(
        inst.mint({
          subject: 'user-mismatch',
          service: 'db',
          name: 'Wrong ledger',
          ttlDays: 7,
          permissionGeneration: 1,
        })
      ).rejects.toThrow(/cross-service stream mismatch/);
      await expect(
        inst.revokeSubject('r2', {
          operationId: crypto.randomUUID(),
          subject: 'user-mismatch',
          maxGeneration: 1,
          reason: 'permission_revoked',
        })
      ).rejects.toThrow(/cross-service stream mismatch/);
    });
    const listed = await stub.list({ subject: 'user-mismatch' });
    expect(listed.status === 'listed' ? listed.tokens.map(token => token.service) : []).toEqual([
      'axiom',
    ]);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.kv.get('ledger-service'))
    ).toBe('axiom');
  });

  for (const service of INTERNAL_READ_PROXY_KNOWN_SERVICES) {
    if (INTERNAL_READ_PROXY_SERVICES.some(enabled => enabled === service)) continue;
    it(`refuses to mint a token when ${service} is not enabled`, async () => {
      const res = await post(INTERNAL_READ_PROXY_PATHS.tokensMint, {
        service,
        name: 'Too early',
        permissionGeneration: 1,
      });
      expect(res).toEqual({
        status: 403,
        body: { status: 'forbidden', reason: 'service_not_enabled' },
      });
      expect(await listFor(service, 'admin-1')).toEqual([]);
    });
  }

  it('skips a row naming an unknown service in listing and the revocation sweep', async () => {
    const stub = env.TOKEN_LEDGER_DO.get(env.TOKEN_LEDGER_DO.idFromName('unknown-row-ledger'));
    const minted = await stub.mint({
      subject: 'user-unknown-row',
      service: 'r2',
      name: 'Known',
      ttlDays: 7,
      permissionGeneration: 1,
      allowedBuckets: ['cloud-agent-runtime'],
    });
    if (minted.status !== 'minted') throw new Error(`expected minted: ${minted.status}`);
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO read_proxy_token (token_id, token_hash, subject, service, name, last_four,
           permission_generation, created_at, expires_at)
         VALUES (?, ?, ?, 'unknown-legacy', 'Legacy', 'AAAA', 1, ?, ?)`,
        crypto.randomUUID(),
        'f'.repeat(64),
        'user-unknown-row',
        now,
        now + 24 * 60 * 60 * 1000
      );
    });

    const listed = await stub.list({ subject: 'user-unknown-row' });
    expect(listed.status === 'listed' ? listed.tokens.map(token => token.tokenId) : null).toEqual([
      minted.summary.tokenId,
    ]);
    const swept = await stub.listActiveTokensForRevocationSweep();
    expect(swept.map(token => token.tokenId)).toEqual([minted.summary.tokenId]);
  });

  it('lists across every service newest first, or one service when named', async () => {
    const subject = 'admin-list';
    const now = Date.now();
    const minted = await manage(
      INTERNAL_READ_PROXY_PATHS.tokensMint,
      { service: 'db', name: 'DB laptop', permissionGeneration: 1 },
      subject
    );
    expect(minted.status).toBe(201);
    const r2 = await mintDirect('r2', subject, now + 60_000);

    const all = await manage(INTERNAL_READ_PROXY_PATHS.tokensList, {}, subject);
    expect(all.status).toBe(200);
    const tokens = tokensOf(all.body);
    expect(tokens.map(token => token.service)).toEqual(['r2', 'db']);
    expect(tokens[0]?.tokenId).toBe(r2.tokenId);

    const onlyR2 = await manage(INTERNAL_READ_PROXY_PATHS.tokensList, { service: 'r2' }, subject);
    expect(tokensOf(onlyR2.body).map(token => token.tokenId)).toEqual([r2.tokenId]);
  });

  it('revokes a token by id from whichever service ledger holds it, and only for its owner', async () => {
    const subject = 'admin-revoke';
    const sentry = await mintDirect('sentry', subject);

    expect(
      await post(
        INTERNAL_READ_PROXY_PATHS.tokensRevoke,
        { tokenId: sentry.tokenId },
        { subject: 'someone-else' }
      )
    ).toEqual({ status: 404, body: { status: 'not_found' } });

    expect(
      await post(INTERNAL_READ_PROXY_PATHS.tokensRevoke, { tokenId: sentry.tokenId }, { subject })
    ).toEqual({ status: 200, body: { status: 'revoked', revokedCount: 1 } });
    const [revoked] = await listFor('sentry', subject);
    expect(revoked?.revokedAt).not.toBeNull();

    expect(
      await post(
        INTERNAL_READ_PROXY_PATHS.tokensRevoke,
        { tokenId: crypto.randomUUID() },
        { subject }
      )
    ).toEqual({ status: 404, body: { status: 'not_found' } });
  });

  it('revokes a caller’s tokens by id from whichever ledger holds them', async () => {
    const subject = 'admin-revoke-many';
    const db = await mintDirect('db', subject);
    const r2 = await mintDirect('r2', subject);
    const analytics = await mintDirect('analytics-engine', subject);

    expect(
      await post(INTERNAL_READ_PROXY_PATHS.tokensRevoke, { tokenId: r2.tokenId }, { subject })
    ).toEqual({ status: 200, body: { status: 'revoked', revokedCount: 1 } });
    expect((await listFor('r2', subject))[0]?.revokedAt).not.toBeNull();
    expect(
      await post(INTERNAL_READ_PROXY_PATHS.tokensRevoke, { tokenId: db.tokenId }, { subject })
    ).toEqual({ status: 200, body: { status: 'revoked', revokedCount: 1 } });
    expect(
      await post(
        INTERNAL_READ_PROXY_PATHS.tokensRevoke,
        { tokenId: analytics.tokenId },
        { subject }
      )
    ).toEqual({ status: 200, body: { status: 'revoked', revokedCount: 1 } });
  });

  it('revokes a subject in every service ledger, raises every floor, and replays idempotently', async () => {
    const subject = 'user-demoted-multi';
    const db = await mintDirect('db', subject);
    const r2 = await mintDirect('r2', subject);
    const request = {
      operationId: crypto.randomUUID(),
      subject,
      maxGeneration: 1,
      reason: 'admin_demoted',
    };

    expect(await post(INTERNAL_READ_PROXY_PATHS.subjectsRevoke, request)).toEqual({
      status: 200,
      body: { status: 'revoked', revokedCount: 2 },
    });
    for (const [service, tokenId] of [
      ['db', db.tokenId],
      ['r2', r2.tokenId],
    ] as const) {
      const [token] = await listFor(service, subject);
      expect(token?.tokenId).toBe(tokenId);
      expect(token?.revokedAt).not.toBeNull();
    }
    // A ledger that never held a token still refuses a stale-generation mint.
    expect(
      await tokenLedgerStub(env, config, 'axiom').mint({
        subject,
        service: 'axiom',
        name: 'Stale',
        ttlDays: 7,
        permissionGeneration: 1,
      })
    ).toEqual({ status: 'forbidden', reason: 'stale_permission_generation' });

    expect(await post(INTERNAL_READ_PROXY_PATHS.subjectsRevoke, request)).toEqual({
      status: 200,
      body: { status: 'revoked', revokedCount: 0 },
    });
  });

  it('warms the verifier on the subjectsRevoke path', async () => {
    const authDeps = fakeAuthDeps({}, 'admin-1');
    const warm = vi.mocked(authDeps.verifier.warm);
    const res = await post(
      INTERNAL_READ_PROXY_PATHS.subjectsRevoke,
      {
        operationId: crypto.randomUUID(),
        subject: 'user-warmed',
        maxGeneration: 1,
        reason: 'permission_revoked',
      },
      { deps: { authDeps: () => authDeps } }
    );
    expect(res.status).toBe(200);
    expect(warm).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenCalledWith({ waitUntil: expect.any(Function), issuers: 'sts' });
  });

  it('fails revoke-subject closed with 503 when any service ledger fails, then completes on retry', async () => {
    const subject = 'user-partial-revoke';
    const sentryLedger = tokenLedgerStub(env, config, 'sentry');
    await runInDurableObject(sentryLedger, (_instance, state) => {
      state.storage.kv.put('ledger-service', 'db');
    });
    await mintDirect('db', subject);
    const request = {
      operationId: crypto.randomUUID(),
      subject,
      maxGeneration: 1,
      reason: 'permission_revoked',
    };

    const failed = await manage(INTERNAL_READ_PROXY_PATHS.subjectsRevoke, request);
    expect(failed.status).toBe(503);
    expect(failed.body.status).toBe('unavailable');

    await runInDurableObject(sentryLedger, (_instance, state) => {
      state.storage.kv.put('ledger-service', 'sentry');
    });
    // The db ledger already applied this operation; the retry replays there and applies elsewhere.
    expect(await post(INTERNAL_READ_PROXY_PATHS.subjectsRevoke, request)).toEqual({
      status: 200,
      body: { status: 'revoked', revokedCount: 0 },
    });
    const [dbToken] = await listFor('db', subject);
    expect(dbToken?.revokedAt).not.toBeNull();
  });

  it('keeps searching other ledgers when one fails a revoke, and answers 503 instead of not_found', async () => {
    const subject = 'admin-revoke-failing-ledger';
    const r2 = await mintDirect('r2', subject);
    await withBrokenLedger('axiom', async () => {
      expect(
        await manage(INTERNAL_READ_PROXY_PATHS.tokensRevoke, { tokenId: r2.tokenId }, subject)
      ).toEqual({ status: 200, body: { status: 'revoked', revokedCount: 1 } });
      const missing = await manage(
        INTERNAL_READ_PROXY_PATHS.tokensRevoke,
        { tokenId: crypto.randomUUID() },
        subject
      );
      expect(missing.status).toBe(503);
      expect(missing.body.status).toBe('unavailable');
    });
  });

  it('answers 503 when the mint ledger fails', async () => {
    await withBrokenLedger('db', async () => {
      const res = await manage(INTERNAL_READ_PROXY_PATHS.tokensMint, {
        service: 'db',
        name: 'Broken ledger',
        permissionGeneration: 1,
      });
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('unavailable');
    });
  });

  it('keeps sweeping the remaining services when one ledger fails', async () => {
    const subject = 'user-sweep-failing-ledger';
    const r2 = await mintDirect('r2', subject);
    const revokedDeps = fakeAuthDeps({}, subject);
    vi.mocked(revokedDeps.verifier.checkBrowserSession).mockResolvedValue({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    await withBrokenLedger('db', async () => {
      const swept = await sweepActiveTokensAgainstUtsFeed(env, { authDeps: () => revokedDeps });
      expect(swept.revoked).toBeGreaterThanOrEqual(1);
    });
    const [token] = await listFor('r2', subject);
    expect(token?.tokenId).toBe(r2.tokenId);
    expect(token?.revokedAt).not.toBeNull();
  });
});

describe('internal-read-proxy data-plane routing', () => {
  it('refuses a token of another service on a db route before any ledger or backend call', async () => {
    const axiom = await mintDirect('axiom', 'user-wrong-route');
    const executeQuery = vi.fn();
    const res = await post(
      INTERNAL_READ_PROXY_PATHS.dbQuery,
      { sql: 'SELECT 1' },
      { headers: { authorization: `Bearer ${axiom.token}` }, deps: { executeQuery } }
    );
    expect(res).toEqual({ status: 401, body: { status: 'unauthorized' } });
    expect(executeQuery).not.toHaveBeenCalled();
    const [token] = await listFor('axiom', 'user-wrong-route');
    expect(token?.lastUsedAt).toBeNull();
  });

  it('keeps db audit events on the sql* attributes through the route registry', async () => {
    const subject = 'admin-1';
    const minted = await manage(INTERNAL_READ_PROXY_PATHS.tokensMint, {
      service: 'db',
      name: 'Audit shape',
      ttlDays: 1,
      permissionGeneration: 1,
    });
    if (minted.body.status !== 'minted') throw new Error(`expected minted: ${minted.body.status}`);
    const { token } = minted.body;
    const { tokenId } = minted.body.summary;
    const executeExplain = vi.fn(async () => ({
      status: 'ok' as const,
      plan: [{ Plan: {} }],
      durationMs: 3,
    }));

    const res = await post(
      INTERNAL_READ_PROXY_PATHS.dbExplain,
      { sql: "SELECT id FROM kilocode_users WHERE email = 'a@b.c'" },
      { subject, headers: { authorization: `Bearer ${token}` }, deps: { executeExplain } }
    );
    expect(res.status).toBe(200);
    expect(executeExplain).toHaveBeenCalledTimes(1);

    const events: AuditEvent[] = [];
    const sources = [
      tokenLedgerStub(env, config, 'db'),
      ...([0, 1, 2, 3] as const).map(shard => auditShardStub(env, config, shard)),
    ];
    for (const source of sources) {
      const rows = await runInDurableObject(source, (_instance, state) =>
        state.storage.sql.exec<{ event: string }>('SELECT event FROM audit_event').toArray()
      );
      for (const row of rows) {
        const event = AuditEventSchema.parse(JSON.parse(row.event));
        if (event.data.attributes.tokenId === tokenId) events.push(event);
      }
    }
    const admitted = events.find(e => e.type === 'ai.kilo.internal_read_proxy.query.admitted');
    const executed = events.find(e => e.type === 'ai.kilo.internal_read_proxy.query.executed');
    expect(Object.keys(admitted?.data.attributes ?? {})).toEqual([
      'service',
      'tokenId',
      'operation',
      'sqlSha256',
      'sqlLength',
      'sqlPreview',
    ]);
    expect(executed?.data.attributes).toMatchObject({
      service: 'db',
      operation: 'explain',
      resultStatus: 'ok',
      bytesOut: new TextEncoder().encode(
        JSON.stringify({ status: 'ok', plan: [{ Plan: {} }], durationMs: 3 })
      ).byteLength,
      durationMs: 3,
    });
    expect(String(executed?.data.attributes.sqlPreview)).not.toContain('a@b.c');
    expect(executed?.data.attributes).not.toHaveProperty('rowCount');
  });

  it('answers structured 503 when authenticateAndConsumeRate rejects', async () => {
    const minted = await mintDirect('db', 'ledger-503-auth');
    const executeQuery = vi.fn(async () => okQuery());
    await withBrokenLedger('db', async () => {
      const res = await queryDb(minted.token, 'ledger-503-auth', { executeQuery });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('10');
      expect(await res.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
      expect(executeQuery).not.toHaveBeenCalled();
    });
  });

  it('answers structured 503 when admitExecution rejects', async () => {
    const minted = await mintDirect('db', 'ledger-503-admit');
    const executeQuery = vi.fn(async () => okQuery());
    const stub = tokenLedgerStub(env, config, 'db');
    let original: TokenLedgerDO['admitExecution'] | null = null;
    await runInDurableObject(stub, instance => {
      original = instance.admitExecution;
      instance.admitExecution = async () => {
        throw new Error('admission ledger unavailable');
      };
    });
    try {
      const res = await queryDb(minted.token, 'ledger-503-admit', { executeQuery });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('10');
      expect(await res.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
      expect(executeQuery).not.toHaveBeenCalled();
    } finally {
      const restore = original;
      if (restore !== null) {
        await runInDurableObject(stub, instance => {
          instance.admitExecution = restore;
        });
      }
    }
  });
});
