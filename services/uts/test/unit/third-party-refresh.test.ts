import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import type { ThirdPartyRefreshInput } from '../../src/grants/store';
import {
  refreshThirdParty,
  selectedOrgMcpGrantIsCurrent,
} from '../../src/grants/third-party-refresh';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { fakeDatabase, type Query, type QueryResponder } from '../fake-database-support';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'oauth/test-user';
const CLIENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FAMILY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const database = (respond: QueryResponder = () => undefined) =>
  fakeDatabase(respond, { emptyRows: true });

const isRefreshRead = (query: Query) =>
  query.text.includes('from "uts"."third_party_refresh_tokens"') &&
  query.text.includes('"third_party_grant_families"') &&
  query.text.toLowerCase().includes('for update');
const isSubjectOperations = (query: Query) =>
  query.text.includes('from "uts"."subject_operations"') ||
  query.text.includes('FROM uts.subject_operations');
const isHoldProbe = (query: Query) => query.text.includes('LEFT JOIN uts.authority_holds');
const isLock = (query: Query) => query.text.includes('pg_try_advisory_xact_lock_shared');
const isMcpFamilySelect = (query: Query) =>
  query.text.includes('from "uts"."third_party_grant_families" "family"');
const isBrowserSession = (query: Query) => query.text.includes('from "uts"."browser_sessions"');
const isRotationWrite = (query: Query) => {
  const text = query.text.toLowerCase();
  return (
    text.includes('insert into "uts"."third_party_rotated_tokens"') &&
    text.includes('update "uts"."third_party_refresh_tokens"') &&
    text.includes('insert into "uts"."audit_events"')
  );
};

const input: ThirdPartyRefreshInput = {
  environment: 'development',
  tokenHash: new Uint8Array(32).fill(1),
  newTokenHash: new Uint8Array(32).fill(2),
  clientId: CLIENT,
  scopes: null,
  resources: null,
};

function refreshRow(
  overrides: {
    orgId?: string | null;
    scopes?: string[];
    browserSessionId?: string | null;
    connection?: string | null;
    organization?: string | null;
    authTimeMillis?: string;
    consentActivation?: string | null;
    consentMatchesFamily?: boolean;
    live?: boolean;
  } = {}
) {
  return [
    [
      FAMILY,
      CLIENT,
      ACCOUNT,
      overrides.orgId === undefined ? ORG : overrides.orgId,
      overrides.scopes ?? ['openid'],
      new Date('2026-12-17T00:00:00.000Z'),
      [],
      overrides.browserSessionId ?? null,
      overrides.connection ?? null,
      overrides.organization ?? null,
      null,
      null,
      null,
      new Date('2026-12-17T00:00:00.000Z'),
      null,
      new Date('2026-12-18T00:00:00.000Z'),
      '2026-12-18T00:00:00.000Z',
      overrides.live ?? true,
      overrides.authTimeMillis ?? '2026-12-17T00:00:00.000Z',
      overrides.consentActivation ?? null,
      overrides.consentMatchesFamily ?? true,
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
    expect(queries.some(isMcpFamilySelect)).toBe(false);
  });

  it('rotates an MCP pending-interactions refresh without re-joining the five tables and in one write statement', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query))
        return refreshRow({
          scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
          browserSessionId: '99999999-9999-4999-8999-999999999999',
          connection: 'conn-1',
          organization: 'workos-org-1',
          authTimeMillis: '2026-12-17T00:00:00.000Z',
          consentActivation: 'activation-1',
        });
      if (isLock(query)) return [{ locked: true }];
      if (isHoldProbe(query)) return [{ savedStatus: null, hasHold: false, versionFenced: false }];
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      if (isRotationWrite(query)) return [{ expiresAt: '2026-12-18T00:00:00.000Z' }];
      return undefined;
    });
    await expect(
      refreshThirdParty(db, { ...input, selectedMcpEnabled: true }, memberAuthority)
    ).resolves.toMatchObject({ outcome: 'issued', subjectId: ACCOUNT, familyId: FAMILY });

    expect(queries.filter(isMcpFamilySelect)).toHaveLength(0);
    const browserQueries = queries.filter(isBrowserSession);
    expect(browserQueries).toHaveLength(1);
    expect(browserQueries[0].text).toMatch(/for share.*nowait/i);
    expect(browserQueries[0].text).not.toContain('third_party_grant_families');

    const writes = queries.filter(isRotationWrite);
    expect(writes).toHaveLength(1);
    expect(
      queries.filter(q => /insert into "uts"."third_party_rotated_tokens"/i.test(q.text))
    ).toHaveLength(1);
    expect(
      queries.filter(q => /update "uts"."third_party_refresh_tokens"/i.test(q.text))
    ).toHaveLength(1);
    expect(queries.filter(q => /insert into "uts"."audit_events"/i.test(q.text))).toHaveLength(1);
    const write = writes[0].text;
    expect(write).toMatch(/with tombstone as/i);
    expect(write).toMatch(/from tombstone/i);
    expect(write).toMatch(/returning .*idle_expires_at|returning token\.idle_expires_at/i);

    const event = writes[0].params
      .filter((param): param is string => typeof param === 'string' && param.startsWith('{'))
      .map(param => JSON.parse(param) as { type?: string; data?: unknown })
      .find(envelope => envelope.type === 'ai.kilo.uts.token.issued');
    expect(event?.data).toMatchObject({
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      attributes: {
        grantType: 'refresh_token',
        clientKind: 'third_party',
        grantId: FAMILY,
        rotation: 'rotated',
        org: ORG,
      },
    });
  });

  it('fails retryably when a newer subject operation fences the authority version', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query)) return refreshRow();
      if (isLock(query)) return [{ locked: true }];
      if (isHoldProbe(query)) return [{ savedStatus: null, hasHold: false, versionFenced: true }];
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
      if (isLock(query)) return [{ locked: true }];
      if (isHoldProbe(query)) return [{ savedStatus: null, hasHold: false, versionFenced: false }];
      return undefined;
    });
    await expect(refreshThirdParty(db, { ...input, scopes: ['other'] }, null)).resolves.toEqual({
      outcome: 'invalid_scope',
      feedEntries: [],
    });
    expect(queries.filter(isSubjectOperations)).toHaveLength(0);
    expect(queries.filter(isHoldProbe)).toHaveLength(1);
  });

  it('fails retryably with no rotation when a prepared hold masks an active account (org and personal)', async () => {
    for (const [orgId, authority] of [
      [ORG, memberAuthority],
      [null, null],
    ] as const) {
      const { db, queries } = database(query => {
        if (isRefreshRead(query)) return refreshRow({ orgId });
        if (isLock(query)) return [{ locked: true }];
        if (isHoldProbe(query))
          return [{ savedStatus: 'active', hasHold: true, versionFenced: false }];
        return undefined;
      });
      await expect(refreshThirdParty(db, input, authority)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
      expect(
        queries.some(q =>
          /insert\s+into.*third_party_rotated_tokens|update.*third_party_grant_families/i.test(
            q.text
          )
        )
      ).toBe(false);
    }
  });

  it('returns invalid_grant with no rotation when a prepared hold masks a blocked account', async () => {
    const { db, queries } = database(query => {
      if (isRefreshRead(query)) return refreshRow({ orgId: null });
      if (isLock(query)) return [{ locked: true }];
      if (isHoldProbe(query))
        return [{ savedStatus: 'blocked', hasHold: true, versionFenced: false }];
      return undefined;
    });
    await expect(refreshThirdParty(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(
      queries.some(q =>
        /insert\s+into.*third_party_rotated_tokens|update.*third_party_grant_families/i.test(q.text)
      )
    ).toBe(false);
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
