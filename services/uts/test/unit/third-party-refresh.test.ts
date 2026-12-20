import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import type { ThirdPartyRefreshInput } from '../../src/grants/store';
import {
  refreshThirdParty,
  selectedOrgMcpGrantIsCurrent,
} from '../../src/grants/third-party-refresh';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'oauth/test-user';
const CLIENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FAMILY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

type Query = { text: string; params: readonly unknown[] };

/** Runs the production Drizzle builder over a fake pg client and records every statement. */
function database(respond: (query: Query) => unknown[] | undefined = () => undefined) {
  const queries: Query[] = [];
  const client = {
    async query(config: { text: string } | string, params?: readonly unknown[]) {
      const text = typeof config === 'string' ? config : config.text;
      const query = { text, params: params ?? [] };
      queries.push(query);
      const rows = respond(query) ?? [];
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  return { db, queries };
}

const isRefreshRead = (query: Query) =>
  query.text.includes('from "uts"."third_party_refresh_tokens"') &&
  query.text.includes('"third_party_grant_families"') &&
  query.text.toLowerCase().includes('for update');
const isSubjectOperations = (query: Query) =>
  query.text.includes('from "uts"."subject_operations"');
const isLock = (query: Query) => query.text.includes('pg_try_advisory_xact_lock_shared');
const isMcpFamilySelect = (query: Query) =>
  query.text.includes('from "uts"."third_party_grant_families" "family"');

const input: ThirdPartyRefreshInput = {
  environment: 'development',
  tokenHash: new Uint8Array(32).fill(1),
  newTokenHash: new Uint8Array(32).fill(2),
  clientId: CLIENT,
  scopes: null,
  resources: null,
};

function refreshRow(overrides: { orgId?: string | null; scopes?: string[] } = {}) {
  return [
    [
      FAMILY,
      CLIENT,
      ACCOUNT,
      overrides.orgId === undefined ? ORG : overrides.orgId,
      overrides.scopes ?? ['openid'],
      new Date('2026-12-17T00:00:00.000Z'),
      [],
      null,
      null,
      null,
      null,
      null,
      null,
      new Date('2026-12-17T00:00:00.000Z'),
      null,
      new Date('2026-12-18T00:00:00.000Z'),
      '2026-12-18T00:00:00.000Z',
      true,
    ],
  ];
}

const organization = {
  id: ORG,
  name: 'Target',
  role: 'owner' as const,
  ssoEnforcement: 'off' as const,
};

const memberAuthority: OrgAuthorityAnswer = {
  kind: 'member',
  organization,
  sso: { kind: 'not_checked' },
  authorityVersion: 7,
};

const notMemberAuthority: OrgAuthorityAnswer = {
  kind: 'not_member',
  authorityVersion: 7,
};

describe('third-party refresh version fence', () => {
  it('checks the subject_operations version fence once for an organization-bound refresh', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query)) return refreshRow();
      if (isLock(query)) return [{ locked: true }];
      return undefined;
    });
    await expect(refreshThirdParty(db, input, notMemberAuthority)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries.filter(isSubjectOperations)).toHaveLength(1);
  });

  it('checks the version fence once for an organization-bound MCP pending-interactions refresh', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query))
        return refreshRow({ scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE] });
      if (isLock(query)) return [{ locked: true }];
      return undefined;
    });
    await expect(
      refreshThirdParty(db, { ...input, selectedMcpEnabled: true }, memberAuthority)
    ).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(queries.filter(isSubjectOperations)).toHaveLength(1);
    expect(queries.some(isMcpFamilySelect)).toBe(true);
  });

  it('fails retryably when a newer subject operation fences the authority version', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query)) return refreshRow();
      if (isLock(query)) return [{ locked: true }];
      if (isSubjectOperations(query)) return [['operation-1']];
      return undefined;
    });
    await expect(refreshThirdParty(db, input, memberAuthority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isSubjectOperations)).toHaveLength(1);
  });

  it('runs no subject_operations query for an organization-free refresh', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query)) return refreshRow({ orgId: null });
      return undefined;
    });
    await expect(refreshThirdParty(db, { ...input, scopes: ['other'] }, null)).resolves.toEqual({
      outcome: 'invalid_scope',
      feedEntries: [],
    });
    expect(queries.filter(isSubjectOperations)).toHaveLength(0);
  });

  it('keeps the default fence check when selectedOrgMcpGrantIsCurrent is called directly', async () => {
    const { db, queries } = database(query =>
      isSubjectOperations(query) ? [['operation-1']] : undefined
    );
    await expect(
      selectedOrgMcpGrantIsCurrent(db, memberAuthority, ACCOUNT, FAMILY, CLIENT, ORG)
    ).resolves.toBe(false);
    expect(queries.filter(isSubjectOperations)).toHaveLength(1);
  });

  it('skips the fence only when selectedOrgMcpGrantIsCurrent is told it was checked', async () => {
    const { db, queries } = database(query =>
      isSubjectOperations(query) ? [['operation-1']] : undefined
    );
    await expect(
      selectedOrgMcpGrantIsCurrent(db, memberAuthority, ACCOUNT, FAMILY, CLIENT, ORG, {
        versionFenceChecked: true,
      })
    ).resolves.toBe(false);
    expect(queries.filter(isSubjectOperations)).toHaveLength(0);
  });
});
