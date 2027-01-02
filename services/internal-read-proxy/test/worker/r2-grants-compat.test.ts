import {
  INTERNAL_READ_PROXY_PATHS,
  UTS_STAFF_AUTHORIZATION_HEADER,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { readAllowedGrants } from '../../src/token-ledger';
import { fakeAuthDeps, withMintBinding, withMintBindingFor } from './fake-auth';

// Strict mirrors of the pre-expand N-1 contracts. These reject the new v2 fields that older
// apps/web and audit-relay deployments cannot parse.
const N1TokenSummarySchema = z.strictObject({
  tokenId: z.string(),
  service: z.string(),
  name: z.string(),
  lastFour: z.string().length(4),
  createdAt: z.string(),
  expiresAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  allowedBuckets: z.array(z.string()).optional(),
});

const N1TokenIssuedAttrsSchema = z.strictObject({
  service: z.string(),
  tokenId: z.string(),
  ttlDays: z.number(),
  permissionGeneration: z.number(),
  expiresAt: z.string(),
  allowedBuckets: z.array(z.string()).optional(),
});

// Pre-expand TokenLedgerDO only understood a bare JSON array in `allowed_resources` and failed
// closed on the v2 envelope.
function n1ParseStoredBucketArray(raw: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every(value => typeof value === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

const configuredEnv = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-fixture-value',
  ...env,
} satisfies Env;

const mintInput = { service: 'r2', name: 'R2 CLI', permissionGeneration: 1 };
const providerShapedPrefix = `${['sk', 'a'.repeat(16)].join('-')}/`;

async function post(
  path: string,
  body: unknown,
  {
    subject = 'compat-admin',
    authDeps = withMintBindingFor(fakeAuthDeps({}, subject), path, body),
  }: {
    subject?: string;
    authDeps?: ReturnType<typeof fakeAuthDeps>;
  } = {}
) {
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`https://example.test${path}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fake-sts',
        [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    configuredEnv,
    ctx,
    { authDeps: () => authDeps }
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await response.json() };
}

async function ledgerRows(stub: ReturnType<typeof tokenLedgerStub>, sql: string) {
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec(sql).toArray()
  );
}

describe('R2 v2 grant rollout compatibility', () => {
  it('defaults R2_GRANTS_V2_ENABLED off, rejects invalid values, and keys config cache on it', () => {
    expect(readConfig(env).r2GrantsV2Enabled).toBe(false);
    const onConfig = readConfig({ ...env, R2_GRANTS_V2_ENABLED: 'true' } as Env);
    expect(onConfig.r2GrantsV2Enabled).toBe(true);
    const offConfig = readConfig({ ...env, R2_GRANTS_V2_ENABLED: 'false' } as Env);
    expect(offConfig.r2GrantsV2Enabled).toBe(false);
    expect(() => readConfig({ ...env, R2_GRANTS_V2_ENABLED: 'yes' } as Env)).toThrow();
    // The failed parse did not leave a stale or permissive cached entry behind.
    expect(readConfig(env).r2GrantsV2Enabled).toBe(false);
  });

  it('replays an N-1 persisted v1 bucket row through HEAD list and authentication', async () => {
    const stub = tokenLedgerStub(env, readConfig(env), 'r2');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO read_proxy_token
           (token_id, token_hash, subject, service, name, last_four, permission_generation,
            created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
         VALUES (?, ?, 'compat-v1-user', 'r2', ?, 'wxyz', 1,
           ?, ?, NULL, NULL, NULL, '["cloud-agent-runtime"]')`,
        'compat-v1-token',
        'compat-v1-hash',
        'Legacy V1 R2',
        now,
        now + 7 * 24 * 60 * 60 * 1000
      );
    });

    const listed = await stub.list({ subject: 'compat-v1-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(1);
    const summary = listed.tokens[0];
    expect(summary).toBeDefined();
    N1TokenSummarySchema.parse(summary);
    expect(summary?.allowedBuckets).toEqual(['cloud-agent-runtime']);
    expect(summary).not.toHaveProperty('allowedGrants');

    const auth = await stub.authenticateAndConsumeRate({
      tokenHash: 'compat-v1-hash',
      service: 'r2',
      nowMs: now + 1000,
    });
    expect(auth.status).toBe('ok');
    if (auth.status !== 'ok') throw new Error('expected ok');
    expect(auth.allowedBuckets).toEqual(['cloud-agent-runtime']);
    expect(auth.allowedGrants).toEqual([{ bucket: 'cloud-agent-runtime', prefixes: [''] }]);
  });

  it('replays a pre-existing v2 row through default-off list without widening or leaking N-1-incompatible fields', async () => {
    const stub = tokenLedgerStub(env, readConfig(env), 'r2');
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const grants = [{ bucket: 'kilocode-sessions', prefixes: ['sessions/org-1/'] }];
    const storedEnvelope = JSON.stringify({ v: 2, grants });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO read_proxy_token
           (token_id, token_hash, subject, service, name, last_four, permission_generation,
            created_at, expires_at, last_used_at, revoked_at, revoked_reason, allowed_resources)
         VALUES (?, ?, 'compat-v2-user', 'r2', ?, 'wxyz', 1,
           ?, ?, NULL, NULL, NULL, ?)`,
        'compat-v2-token',
        'compat-v2-hash',
        'Existing V2 R2',
        now,
        now + 7 * 24 * 60 * 60 * 1000,
        storedEnvelope
      );
    });

    // HEAD understands the v2 envelope; an N-1 reader fails closed rather than widening it.
    expect(readAllowedGrants(storedEnvelope)).toEqual(grants);
    expect(n1ParseStoredBucketArray(storedEnvelope)).toBeUndefined();

    const listed = await stub.list({ subject: 'compat-v2-user', service: 'r2' });
    expect(listed.status).toBe('listed');
    if (listed.status !== 'listed') throw new Error('expected listed');
    expect(listed.tokens).toHaveLength(1);
    const summary = listed.tokens[0];
    expect(summary).toBeDefined();
    N1TokenSummarySchema.parse(summary);
    expect(summary?.allowedBuckets).toEqual(['kilocode-sessions']);
    expect(summary).not.toHaveProperty('allowedGrants');

    const auth = await stub.authenticateAndConsumeRate({
      tokenHash: 'compat-v2-hash',
      service: 'r2',
      nowMs: now + 1000,
    });
    expect(auth.status).toBe('ok');
    if (auth.status !== 'ok') throw new Error('expected ok');
    expect(auth.allowedBuckets).toEqual(['kilocode-sessions']);
    // Data-plane authentication always enforces the stored prefix grants, never widens them.
    expect(auth.allowedGrants).toEqual(grants);
  });

  it('refuses v2 grant writes in TokenLedgerDO.mint when disabled while preserving invalid-request validation', async () => {
    const stub = tokenLedgerStub(env, readConfig(env), 'r2');
    const beforeTokenCount = await ledgerRows(stub, 'SELECT token_id FROM read_proxy_token');
    const beforeAuditCount = await ledgerRows(stub, 'SELECT event FROM audit_event');
    const base = {
      subject: 'compat-do-mint-user',
      service: 'r2' as const,
      name: 'Scoped R2',
      ttlDays: 7 as const,
      permissionGeneration: 1,
    };

    expect(
      await stub.mint({
        ...base,
        allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/org-1/'] }],
      })
    ).toEqual({ status: 'forbidden', reason: 'r2_grants_v2_disabled' });

    expect(
      await stub.mint({
        ...base,
        allowedBuckets: ['cloud-agent-runtime'],
        allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/org-1/'] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
    expect(
      await stub.mint({
        ...base,
        allowedGrants: [{ bucket: 'kilo-audit-archive' as never, prefixes: [''] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });
    expect(
      await stub.mint({
        ...base,
        allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [providerShapedPrefix] }],
      })
    ).toEqual({ status: 'invalid_request', message: 'invalid R2 bucket binding' });

    // The refused v2 mints wrote neither token rows nor audit events.
    expect(await ledgerRows(stub, 'SELECT token_id FROM read_proxy_token')).toHaveLength(
      beforeTokenCount.length
    );
    expect(
      await ledgerRows(
        stub,
        `SELECT token_id FROM read_proxy_token WHERE subject = 'compat-do-mint-user'`
      )
    ).toHaveLength(0);
    expect(await ledgerRows(stub, 'SELECT event FROM audit_event')).toHaveLength(
      beforeAuditCount.length
    );
  });

  it('keeps whole-bucket mints on v1 shapes accepted by N-1 summary and audit validators', async () => {
    const subject = 'compat-v1-mint-user';
    const minted = await post(
      INTERNAL_READ_PROXY_PATHS.tokensMint,
      { ...mintInput, allowedBuckets: ['cloud-agent-runtime'] },
      { subject }
    );
    expect(minted.status).toBe(201);
    const result = minted.body as {
      status: string;
      token: string;
      summary: Record<string, unknown>;
    };
    expect(result.status).toBe('minted');
    N1TokenSummarySchema.parse(result.summary);
    expect(result.summary).not.toHaveProperty('allowedGrants');

    const stub = tokenLedgerStub(env, readConfig(env), 'r2');
    const rows = await ledgerRows(
      stub,
      `SELECT allowed_resources AS allowedResources FROM read_proxy_token
       WHERE token_id = '${result.summary.tokenId as string}'`
    );
    expect(rows).toEqual([{ allowedResources: '["cloud-agent-runtime"]' }]);

    const eventRows = await ledgerRows(stub, 'SELECT event FROM audit_event ORDER BY seq');
    const issued = eventRows
      .map(row => JSON.parse(row.event as string) as AuditEvent)
      .find(event => event.type === 'ai.kilo.internal_read_proxy.token.issued');
    expect(issued).toBeDefined();
    N1TokenIssuedAttrsSchema.parse(issued?.data.attributes);
    expect(issued?.data.attributes).not.toHaveProperty('allowedGrantSpecs');

    const listed = await post(INTERNAL_READ_PROXY_PATHS.tokensList, { service: 'r2' }, { subject });
    expect(listed.status).toBe(200);
    const listedBody = listed.body as { status: string; tokens: Record<string, unknown>[] };
    expect(listedBody.status).toBe('listed');
    expect(listedBody.tokens).toHaveLength(1);
    N1TokenSummarySchema.parse(listedBody.tokens[0]);
    expect(listedBody.tokens[0]).not.toHaveProperty('allowedGrants');
  });

  it('refuses valid allowedGrants at the HTTP mint route before eligibility while preserving earlier errors', async () => {
    const grants = [{ bucket: 'kilocode-sessions' as const, prefixes: ['sessions/org-1/'] }];
    const grantMint = {
      service: 'r2' as const,
      name: 'R2 CLI',
      ttlDays: 7 as const,
      permissionGeneration: 1,
      allowedGrants: grants,
    };
    const checkWebEligibility = vi.fn(async () => ({
      ok: true as const,
      response: { status: 'eligible' as const, permissionGeneration: 1 },
    }));
    const deps = withMintBinding(
      fakeAuthDeps({ checkWebEligibility }, 'compat-http-gate'),
      grantMint
    );
    const gated = await post(INTERNAL_READ_PROXY_PATHS.tokensMint, grantMint, {
      subject: 'compat-http-gate',
      authDeps: deps,
    });
    expect(gated).toEqual({
      status: 403,
      body: { status: 'forbidden', reason: 'r2_grants_v2_disabled' },
    });
    expect(checkWebEligibility).not.toHaveBeenCalled();

    // Mismatched decision binding still wins because it is checked before the rollout gate.
    const mismatched = await post(INTERNAL_READ_PROXY_PATHS.tokensMint, grantMint, {
      subject: 'compat-http-mismatch',
      authDeps: fakeAuthDeps({}, 'compat-http-mismatch'),
    });
    expect(mismatched).toEqual({
      status: 403,
      body: { status: 'forbidden', reason: 'decision_binding_mismatch' },
    });

    // Invalid allowedGrants inputs still answer invalid_request, including provider-shaped prefixes.
    for (const body of [
      { ...mintInput, allowedBuckets: ['cloud-agent-runtime'], allowedGrants: grants },
      {
        ...mintInput,
        allowedGrants: [{ bucket: 'kilo-audit-archive', prefixes: [''] }],
      },
      {
        ...mintInput,
        allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [providerShapedPrefix] }],
      },
    ]) {
      const invalid = await post(INTERNAL_READ_PROXY_PATHS.tokensMint, body, {
        subject: 'compat-http-invalid',
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ status: 'invalid_request' });
    }
  });
});
