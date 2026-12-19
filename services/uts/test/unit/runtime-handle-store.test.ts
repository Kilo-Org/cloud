import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createUtsDb } from '../../src/db/client';
import { runtimeHandles } from '../../src/db/tables';
import { verifyRuntimeHandle } from '../../src/local-credentials/runtime-handle-store';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

const ACCOUNT_ID = randomUUID();
const ORG_ID = randomUUID();
const HASH = Buffer.alloc(32, 7);
const BINDING = {
  sessionId: 'agent_session',
  sandboxSessionKey: 'agent_session:0',
  kiloSessionId: 'ses_test',
  grantId: randomUUID(),
  authorizationId: randomUUID(),
  allocationId: randomUUID(),
  fence: {
    plane: 'control',
    connectionId: randomUUID(),
    connectionOrdinal: 1,
    providerInstanceId: randomUUID(),
    wrapperInstanceId: randomUUID(),
  },
  mode: 'contained',
  nonce: 'n'.repeat(43),
  iat: 1_700_000_000,
  exp: 1_700_003_600,
} as const;

type Query = { text: string; values: unknown[] };

function fakeDb(row: { binding: unknown; accountId: string; orgId: string | null }) {
  const queries: Query[] = [];
  let selects = 0;
  const client = {
    query: async (
      input: string | { text: string; values?: unknown[] },
      maybeValues?: unknown[]
    ) => {
      const text = typeof input === 'string' ? input : input.text;
      const values = maybeValues ?? (typeof input === 'string' ? [] : [...(input.values ?? [])]);
      queries.push({ text, values });
      let rows: unknown[] = [];
      if (/from\s+"uts"\."runtime_handles"/i.test(text)) {
        selects++;
        rows = selects === 1 ? [[row.binding, row.accountId, row.orgId]] : [[row.binding]];
      }
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
  };
  return { db: createUtsDb(client as unknown as pg.Client), queries };
}

function portsFor(options: {
  organizations?: { id: string; ssoEnforcement: 'off' | 'required' }[];
  unavailable?: boolean;
  authorityVersion?: number;
}): AuthorityPorts {
  const organizations = (options.organizations ?? []).map(organization => ({
    ...organization,
    name: 'Test Org',
    role: 'member' as const,
  }));
  const orgs: OrgsDirectory = async () =>
    options.unavailable === true
      ? { outcome: 'retry' }
      : {
          outcome: 'ok',
          organizations,
          ...(options.authorityVersion === undefined
            ? {}
            : { authority_version: options.authorityVersion }),
        };
  const sso: SsoAuthority = async () => ({
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Test Org',
    workosOrganizationId: 'org_test',
    workosConnectionIds: ['conn_test'],
    workosConnectionId: 'conn_test',
    verifiedDomains: ['example.com'],
    enforcement: 'required',
  });
  return { orgs, sso };
}

describe('verifyRuntimeHandle query shape', () => {
  it('short-circuits required-SSO, non-member, and unavailable authority answers before the post-authority SELECT', async () => {
    const required = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: ORG_ID });
    await expect(
      verifyRuntimeHandle(
        required.db,
        portsFor({
          organizations: [{ id: ORG_ID, ssoEnforcement: 'required' }],
          authorityVersion: 4,
        }),
        HASH,
        false
      )
    ).resolves.toBeNull();
    expect(required.queries).toHaveLength(1);

    const nonMember = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: ORG_ID });
    await expect(
      verifyRuntimeHandle(
        nonMember.db,
        portsFor({ organizations: [], authorityVersion: 4 }),
        HASH,
        false
      )
    ).resolves.toBeNull();
    expect(nonMember.queries).toHaveLength(1);

    const unavailable = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: ORG_ID });
    await expect(
      verifyRuntimeHandle(unavailable.db, portsFor({ unavailable: true }), HASH, false)
    ).rejects.toMatchObject({ failure: 'retryable' });
    expect(unavailable.queries).toHaveLength(1);
  });

  it('checks post-authority liveness and the authority version fence in one SELECT without a subject_cutoff subquery', async () => {
    const { db, queries } = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: ORG_ID });
    const result = await verifyRuntimeHandle(
      db,
      portsFor({
        organizations: [{ id: ORG_ID, ssoEnforcement: 'off' }],
        authorityVersion: 9,
      }),
      HASH,
      false
    );
    expect(result).toMatchObject({
      userId: ACCOUNT_ID,
      orgId: ORG_ID,
      sessionId: BINDING.sessionId,
    });
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.text).toMatch(/revoked_before/i);
      expect(query.text).not.toMatch(/subject_cutoff/i);
      expect(query.text).toMatch(/not exists/i);
    }
    expect(queries[1].text).toMatch(/subject_operations/i);
    expect(queries[1].text).toMatch(/source_version/i);
  });

  it('keeps personal and expiry-only verification at one SELECT with the direct revoked_before check', async () => {
    const personal = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: null });
    await expect(
      verifyRuntimeHandle(personal.db, portsFor({ organizations: [] }), HASH, false)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID, sessionId: BINDING.sessionId });
    expect(personal.queries).toHaveLength(1);
    expect(personal.queries[0].text).not.toMatch(/subject_cutoff/i);
    expect(personal.queries[0].text).toMatch(/revoked_before/i);

    const expiryOnly = fakeDb({ binding: BINDING, accountId: ACCOUNT_ID, orgId: ORG_ID });
    await expect(
      verifyRuntimeHandle(expiryOnly.db, portsFor({ organizations: [] }), HASH, true)
    ).resolves.toMatchObject({ userId: ACCOUNT_ID, orgId: ORG_ID });
    expect(expiryOnly.queries).toHaveLength(1);
  });
});

describe('runtime_handles expires_at index', () => {
  it('declares the non-unique btree index and ships a concurrent-only migration as journal entry 130', async () => {
    const indexes = getTableConfig(runtimeHandles).indexes;
    const config = indexes.find(
      ({ config }) => config.name === 'runtime_handles_expires_at_idx'
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => {
        if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
        return column.name;
      })
    ).toEqual(['expires_at']);
    expect(config!.where).toBeUndefined();

    const drizzleDir = path.resolve(import.meta.dirname, '../../drizzle');
    const journal = JSON.parse(
      await readFile(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 130);
    expect(entry).toMatchObject({
      idx: 130,
      version: '7',
      tag: '0130_runtime_handles_expires_at_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 129);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(drizzleDir, `${entry!.tag}.sql`), 'utf8');
    const expected =
      'CREATE INDEX CONCURRENTLY "runtime_handles_expires_at_idx" ON "uts"."runtime_handles" USING btree ("expires_at");';
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      expected,
    ]);
  });
});
