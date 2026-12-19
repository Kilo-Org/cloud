import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { verifyRuntimeHandle } from '../../src/local-credentials/runtime-handle-store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { AuthorityFixture } from '../db/sso-stub';

type Query = { text: string; params: readonly unknown[] };

const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const HASH = Buffer.alloc(32, 1);

const binding = {
  grantId: '44444444-4444-4444-8444-444444444444',
  sessionId: 'agent_runtime_handle_store_test',
  sandboxSessionKey: 'agent_runtime_handle_store_test:0',
  authorizationId: '55555555-5555-4555-8555-555555555555',
  allocationId: 'allocation-1',
  kiloSessionId: 'ses_runtime_handle_store_test',
  nonce: 'A'.repeat(43),
  mode: 'contained',
  fence: {
    plane: 'control',
    providerInstanceId: 'provider-1',
    wrapperInstanceId: 'wrapper-1',
    connectionId: 'connection-1',
    connectionOrdinal: 1,
  },
  iat: 1_800_000_000,
  exp: 1_800_003_600,
} as const;

/** Drizzle reads node-postgres rows in array mode; the columns follow each SELECT list order. */
const preReadRow = [binding, ACCOUNT_ID, ORG_ID] as const;

/** Runs the production Drizzle builders over a fake pg client and records every statement. */
function database(respond: (query: Query, index: number) => unknown[] | undefined) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: { text: string; values?: readonly unknown[] } | string,
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : config.text;
      const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const query = { text, params: values };
      const rows = respond(query, queries.length);
      queries.push(query);
      if (rows === undefined) throw new Error(`Unexpected query: ${text}`);
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  return { db, queries };
}

function openMemberPorts(authorityVersion: number): AuthorityPorts {
  return {
    orgs: async () => ({
      outcome: 'ok',
      organizations: [{ id: ORG_ID, name: 'test-org', role: 'member', ssoEnforcement: 'off' }],
      authority_version: authorityVersion,
    }),
    sso: async () => ({ outcome: 'not_found' }),
  };
}

describe('verifyRuntimeHandle organization authority handling', () => {
  it('short-circuits a definitive not_member refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture();
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('short-circuits a required SSO refusal before any post-authority query', async () => {
    const fixture = new AuthorityFixture().member(ACCOUNT_ID, ORG_ID).policy(ORG_ID, 'required');
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, fixture.ports, HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('throws retryable for an unavailable authority without post-authority queries', async () => {
    const ports: AuthorityPorts = {
      orgs: async () => ({ outcome: 'retry' }),
      sso: async () => ({ outcome: 'retry' }),
    };
    const { db, queries } = database((_query, index) => (index === 0 ? [preReadRow] : undefined));

    await expect(verifyRuntimeHandle(db, ports, HASH, false)).rejects.toMatchObject({
      failure: 'retryable',
    });
    expect(queries).toHaveLength(1);
  });

  it('merges the post-authority liveness recheck and version fence into one query', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, false]]
    );

    const result = await verifyRuntimeHandle(db, openMemberPorts(7), HASH, false);

    expect(result).toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(queries).toHaveLength(2);
    const postAuthority = queries[1];
    expect(postAuthority.text).toContain('FROM uts.subject_operations');
    expect(postAuthority.params).toContain('7');
    expect(postAuthority.text).toContain('"accounts"."revoked_before"');
    expect(postAuthority.text).toContain('"uts"."revocations"');
    expect(postAuthority.text).not.toContain('subject_cutoff');
  });

  it('refuses a handle fenced by a newer subject operation', async () => {
    const { db, queries } = database((_query, index) =>
      index === 0 ? [preReadRow] : [[binding, true]]
    );

    await expect(verifyRuntimeHandle(db, openMemberPorts(7), HASH, false)).resolves.toBeNull();
    expect(queries).toHaveLength(2);
  });

  it('keeps the personal handle path to a single query and bypasses live predicates for expiryOnly', async () => {
    const personal = [binding, ACCOUNT_ID, null] as const;
    const personalRun = database((_query, index) => (index === 0 ? [personal] : undefined));
    await expect(
      verifyRuntimeHandle(personalRun.db, openMemberPorts(7), HASH, false)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID });
    expect(personalRun.queries).toHaveLength(1);

    const expiryRun = database((_query, index) => (index === 0 ? [preReadRow] : undefined));
    await expect(
      verifyRuntimeHandle(expiryRun.db, openMemberPorts(7), HASH, true)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(expiryRun.queries).toHaveLength(1);
    expect(expiryRun.queries[0].text).not.toContain('"uts"."revocations"');
  });
});
