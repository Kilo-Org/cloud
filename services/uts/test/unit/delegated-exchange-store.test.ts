import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsOrgsListItem,
} from '@kilocode/uts-contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import type { DelegatedExchangeInput } from '../../src/grants/store';
import { familyOrgAuthorityIsCurrent } from '../../src/grants/third-party-refresh';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { exchangeDelegated } from '../../src/token/delegated-store';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const input: DelegatedExchangeInput = {
  environment: 'development',
  clientKind: 'first_party',
  accountId: 'oauth/test-user',
  clientId: 'kilo-cli',
  grantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  orgId: ORG,
  subjectScope: KILO_MCP_CATALOG_READ_SCOPE,
  subjectIssuedAt: new Date('2026-12-17T00:00:00.000Z'),
  subjectTokenId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  subjectKid: `uts-token-04-${'K'.repeat(43)}`,
  scope: KILO_API_MCP_READ_SCOPE,
  actor: 'kilo-mcp',
  lifetimeSeconds: 300,
};

const organization: UtsOrgsListItem = {
  id: ORG,
  name: 'Target',
  role: 'owner',
  ssoEnforcement: 'off',
};

const authority: OrgAuthorityAnswer = {
  kind: 'member',
  organization,
  sso: { kind: 'not_checked' },
  authorityVersion: 7,
};

type Query = { text: string; params: readonly unknown[] };

/** Runs the production Drizzle builder over a fake pg client and records every statement. */
function database(respond: (query: Query) => unknown[][] | undefined = () => undefined) {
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

const isLock = (query: Query) => query.text.includes('pg_advisory_xact_lock_shared');
const isGrantSelect = (query: Query) =>
  query.text.includes('from "uts"."refresh_grants" "grant_row"');
const isFamilySelect = (query: Query) =>
  query.text.includes('from "uts"."third_party_grant_families" "family"');
const isMcpGateFamilySelect = (query: Query) =>
  isFamilySelect(query) && query.text.includes('"third_party_refresh_tokens"');
const isExchangeFamilySelect = (query: Query) =>
  isFamilySelect(query) &&
  query.text.includes('"third_party_consents"') &&
  !query.text.includes('"third_party_refresh_tokens"');
const isRevocations = (query: Query) => query.text.includes('from "uts"."revocations"');
const isSubjectOperations = (query: Query) =>
  query.text.includes('from "uts"."subject_operations"');
const isBrowserSession = (query: Query) => query.text.includes('from "uts"."browser_sessions"');
const isAudit = (query: Query) =>
  query.text.toLowerCase().includes('insert into "uts"."audit_events"');
const isClaim = (query: Query) => query.text.toLowerCase().startsWith('update "uts".');

type GrantState = {
  live: boolean;
  held: boolean;
  consented: boolean;
  scopes: string[];
  connection: string | null;
  organization: string | null;
  authorityHeld: boolean;
  versionFenced: boolean;
};

const liveGrant: GrantState = {
  live: true,
  held: true,
  consented: true,
  scopes: [KILO_MCP_CATALOG_READ_SCOPE],
  connection: null,
  organization: null,
  authorityHeld: false,
  versionFenced: false,
};

function grantRows(row: GrantState) {
  return [
    [
      row.live,
      row.held,
      row.consented,
      row.scopes,
      row.connection,
      row.organization,
      row.authorityHeld,
      row.versionFenced,
    ],
  ];
}

type FamilyState = Omit<GrantState, 'scopes'> & {
  amr: string[];
  browserSessionId: string | null;
};

const liveFamily: FamilyState = {
  live: true,
  held: true,
  consented: true,
  amr: [],
  browserSessionId: null,
  connection: null,
  organization: null,
  authorityHeld: false,
  versionFenced: false,
};

function familyRows(row: FamilyState) {
  return [
    [
      row.live,
      row.held,
      row.consented,
      row.amr,
      row.browserSessionId,
      row.connection,
      row.organization,
      row.authorityHeld,
      row.versionFenced,
    ],
  ];
}

function auditDetail(query: Query): string | undefined {
  const envelope = query.params[3];
  if (typeof envelope !== 'string') return undefined;
  return (JSON.parse(envelope) as { data?: { outcomeDetail?: string } }).data?.outcomeDetail;
}

describe('delegated exchange statements', () => {
  it('issues an organization-bound first-party grant in four statements with a single row lock', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(exchangeDelegated(db, input, authority)).resolves.toMatchObject({
      outcome: 'issued',
    });
    expect(queries).toHaveLength(4);
    expect(isLock(queries[0])).toBe(true);
    expect(isGrantSelect(queries[1])).toBe(true);
    expect(isRevocations(queries[2])).toBe(true);
    expect(isAudit(queries[3])).toBe(true);

    const select = queries[1].text;
    expect(select.match(/for update of ([^ ]+)\s*$/)?.[1]).toBe('"grant_row"');
    expect(select.match(/for update/g)).toHaveLength(1);
    expect(select).not.toMatch(/for share/g);
    expect(select).toContain('from "uts"."authority_holds"');
    expect(select).toContain('from "uts"."subject_operations"');
    expect(select).not.toContain('from "uts"."revocations"');
    expect(queries[2].text).toContain("date_trunc('second'");
  });

  it('issues a third-party grant in four statements and locks only the family row', async () => {
    const { db, queries } = database(query =>
      isFamilySelect(query) ? familyRows(liveFamily) : undefined
    );
    await expect(
      exchangeDelegated(
        db,
        { ...input, clientKind: 'third_party', clientId: 'third-party-client' },
        authority
      )
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    expect(isLock(queries[0])).toBe(true);
    expect(isFamilySelect(queries[1])).toBe(true);
    expect(isRevocations(queries[2])).toBe(true);
    expect(isAudit(queries[3])).toBe(true);
    const select = queries[1].text;
    expect(select.match(/for update of ([^ ]+)\s*$/)?.[1]).toBe('"family"');
    expect(select.match(/for update/g)).toHaveLength(1);
    expect(select).not.toMatch(/for share/g);
  });

  it('locks the MCP pending-interactions family exclusively while the client stays shared', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query))
        return [
          [
            'session-1',
            'conn-1',
            'workos-org-1',
            'activation-1',
            '2026-12-17T00:00:00.000Z',
            [],
            false,
            false,
          ],
        ];
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        authority
      )
    ).resolves.toMatchObject({ outcome: 'issued' });

    const gate = queries.find(isMcpGateFamilySelect);
    expect(gate).toBeDefined();
    expect(queries.find(isExchangeFamilySelect)).toBeUndefined();
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
    expect(gate!.text).toContain('for update of "family"');
    expect(gate!.text).toContain('for share of "client"');
    expect(gate!.text).not.toContain('for update of "client"');
    expect(gate!.text).toContain('from "uts"."authority_holds"');
    expect(gate!.text).toContain('from "uts"."subject_operations"');
    expect(queries.some(query => isSubjectOperations(query) && !isFamilySelect(query))).toBe(false);
    expect(queries.some(query => /for share of "(?:family|grant_row)"/.test(query.text))).toBe(
      false
    );
    expect(queries.some(query => /for update of "client"/.test(query.text))).toBe(false);
    expect(queries.filter(isBrowserSession)).toHaveLength(1);
    expect(queries.find(isBrowserSession)!.text).toContain('for share nowait');
    expect(queries).toHaveLength(5);
    expect(isLock(queries[0])).toBe(true);
    expect(isMcpGateFamilySelect(queries[1])).toBe(true);
    expect(isBrowserSession(queries[2])).toBe(true);
    expect(isRevocations(queries[3])).toBe(true);
    expect(isAudit(queries[4])).toBe(true);
  });

  it('reuses the locked MCP gate family state instead of locking the family twice', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query))
        return [
          [
            'session-1',
            'conn-1',
            'workos-org-1',
            'activation-1',
            '2026-12-17T00:00:00.000Z',
            [],
            false,
            false,
          ],
        ];
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        authority
      )
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
  });

  it('reuses the locked MCP browser proof for a device-approved required-SSO family', async () => {
    const requiredAuthority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { ...organization, ssoEnforcement: 'required' },
      sso: {
        kind: 'ok',
        appOrganizationId: ORG,
        orgName: 'Target',
        workosOrganizationId: 'workos-org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: ['example.com'],
        enforcement: 'required',
      },
      authorityVersion: 7,
    };
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query))
        return [
          [
            'session-1',
            'conn-1',
            'workos-org-1',
            'activation-1',
            '2026-12-17T00:00:00.000Z',
            ['device_grant'],
            false,
            false,
          ],
        ];
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        requiredAuthority
      )
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
    expect(queries.filter(isBrowserSession)).toHaveLength(1);
    expect(queries.find(isBrowserSession)!.text).toContain('for share nowait');
  });

  it('skips the shared subject lock when the caller already holds it', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, { subjectLocked: true })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(3);
    expect(queries.some(isLock)).toBe(false);
    expect(isGrantSelect(queries[0])).toBe(true);
    expect(isRevocations(queries[1])).toBe(true);
    expect(isAudit(queries[2])).toBe(true);
  });

  it('does not probe organization fences on a personal exchange', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, { ...input, orgId: null }, authority)
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    const select = queries[1].text;
    expect(select).not.toContain('from "uts"."authority_holds"');
    expect(select).not.toContain('from "uts"."subject_operations"');
    expect(select).not.toContain('from "uts"."revocations"');
    expect(isRevocations(queries[2])).toBe(true);
  });
});

describe('delegated exchange organization fence', () => {
  it('refuses a live grant with a newer subject operation as retryable 40001', async () => {
    const { db } = database(query =>
      isGrantSelect(query) ? grantRows({ ...liveGrant, versionFenced: true }) : undefined
    );
    await expect(exchangeDelegated(db, input, authority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });

  it('refuses a version-fenced MCP family with retryable 40001 without a browser probe', async () => {
    const { db, queries } = database(query =>
      isMcpGateFamilySelect(query)
        ? [
            [
              'session-1',
              'conn-1',
              'workos-org-1',
              'activation-1',
              '2026-12-17T00:00:00.000Z',
              [],
              false,
              true,
            ],
          ]
        : isBrowserSession(query)
          ? [['conn-1', 'workos-org-1', 'activation-1']]
          : undefined
    );
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        authority
      )
    ).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isBrowserSession)).toBe(false);
  });

  it('refuses a held MCP family with retryable 40001 without a browser probe', async () => {
    const { db, queries } = database(query =>
      isMcpGateFamilySelect(query)
        ? [
            [
              'session-1',
              'conn-1',
              'workos-org-1',
              'activation-1',
              '2026-12-17T00:00:00.000Z',
              [],
              true,
              false,
            ],
          ]
        : isBrowserSession(query)
          ? [['conn-1', 'workos-org-1', 'activation-1']]
          : undefined
    );
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        authority
      )
    ).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isBrowserSession)).toBe(false);
  });

  it('returns invalid_grant for a missing or non-live MCP family', async () => {
    const { db, queries } = database(query => (isMcpGateFamilySelect(query) ? [] : undefined));
    await expect(
      exchangeDelegated(
        db,
        {
          ...input,
          clientKind: 'third_party',
          clientId: 'third-party-client',
          actor: 'kilo-mcp',
          subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
        },
        authority
      )
    ).resolves.toEqual({ outcome: 'invalid_grant' });
    expect(queries.filter(isMcpGateFamilySelect)).toHaveLength(1);
    expect(queries.some(isBrowserSession)).toBe(false);
  });

  it('refuses a live grant while a prepared authority hold exists as retryable 40001', async () => {
    const { db } = database(query =>
      isGrantSelect(query) ? grantRows({ ...liveGrant, authorityHeld: true }) : undefined
    );
    await expect(exchangeDelegated(db, input, authority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });

  it('returns invalid_grant for a non-live grant even when held or version-fenced', async () => {
    const { db, queries } = database(query => {
      if (isGrantSelect(query))
        return grantRows({
          ...liveGrant,
          live: false,
          authorityHeld: true,
          versionFenced: true,
        });
      if (isClaim(query)) return [[input.grantId]];
      return undefined;
    });
    await expect(exchangeDelegated(db, input, authority)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    const select = queries.find(isGrantSelect);
    expect(select).toBeDefined();
    expect(select!.text).toContain('for update of "grant_row"');
    expect(select!.text).not.toMatch(/for share/g);
    const audit = queries.find(isAudit);
    expect(audit).toBeDefined();
    expect(auditDetail(audit!)).toBe('invalid_grant');
  });

  it('locks a refused third-party family exclusively before claiming the denied audit', async () => {
    const { db, queries } = database(query => {
      if (isFamilySelect(query)) return familyRows({ ...liveFamily, live: false });
      if (isClaim(query)) return [[input.grantId]];
      return undefined;
    });
    await expect(
      exchangeDelegated(
        db,
        { ...input, clientKind: 'third_party', clientId: 'third-party-client' },
        authority
      )
    ).resolves.toEqual({ outcome: 'invalid_grant' });
    const select = queries.find(isFamilySelect);
    expect(select).toBeDefined();
    expect(select!.text).toContain('for update of "family"');
    expect(select!.text).not.toMatch(/for share/g);
    const audit = queries.find(isAudit);
    expect(audit).toBeDefined();
    expect(auditDetail(audit!)).toBe('invalid_grant');
  });

  it('returns invalid_grant for a missing grant without throwing', async () => {
    const { db, queries } = database(query => (isClaim(query) ? [] : undefined));
    await expect(exchangeDelegated(db, input, authority)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    expect(queries.some(isClaim)).toBe(true);
    expect(queries.some(isAudit)).toBe(false);
  });

  it('returns invalid_grant rather than invalid_scope when the subject is revoked', async () => {
    const { db, queries } = database(query => {
      if (isGrantSelect(query)) return grantRows({ ...liveGrant, held: false, consented: false });
      if (isRevocations(query)) return [['revocation-1']];
      if (isClaim(query)) return [[input.grantId]];
      return undefined;
    });
    await expect(exchangeDelegated(db, input, authority)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    const audit = queries.find(isAudit);
    expect(audit).toBeDefined();
    expect(auditDetail(audit!)).toBe('invalid_grant');
  });
});

describe('familyOrgAuthorityIsCurrent', () => {
  const family = {
    accountId: input.accountId,
    orgId: ORG,
    amr: [] as string[],
    browserSessionId: null,
    connection: null,
    organization: null,
  };

  it('checks the subject version fence by default', async () => {
    const { db, queries } = database(query =>
      isSubjectOperations(query) ? [['operation-1']] : undefined
    );
    await expect(familyOrgAuthorityIsCurrent(db, family, authority)).resolves.toBe(false);
    expect(queries).toHaveLength(1);
    expect(isSubjectOperations(queries[0])).toBe(true);
  });

  it('dual-accepts an answer without an authorityVersion', async () => {
    const { db, queries } = database();
    const noVersion: OrgAuthorityAnswer = {
      kind: 'member',
      organization,
      sso: { kind: 'not_checked' },
    };
    await expect(familyOrgAuthorityIsCurrent(db, family, noVersion)).resolves.toBe(true);
    expect(queries).toHaveLength(0);
  });

  it('reuses a caller-provided locked browser session for a device-approved required-SSO family', async () => {
    const requiredAuthority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { ...organization, ssoEnforcement: 'required' },
      sso: {
        kind: 'ok',
        appOrganizationId: ORG,
        orgName: 'Target',
        workosOrganizationId: 'workos-org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: ['example.com'],
        enforcement: 'required',
      },
      authorityVersion: 7,
    };
    const { db, queries } = database();
    await expect(
      familyOrgAuthorityIsCurrent(
        db,
        { ...family, amr: ['device_grant'], browserSessionId: 'session-1' },
        requiredAuthority,
        {
          versionFenceChecked: true,
          lockedBrowserSession: {
            browserSessionId: 'session-1',
            ssoConnectionId: 'conn-1',
            ssoOrganizationId: 'workos-org-1',
          },
        }
      )
    ).resolves.toBe(true);
    expect(queries).toHaveLength(0);
  });

  it('rejects a locked browser proof from another session', async () => {
    const requiredAuthority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { ...organization, ssoEnforcement: 'required' },
      sso: {
        kind: 'ok',
        appOrganizationId: ORG,
        orgName: 'Target',
        workosOrganizationId: 'workos-org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: ['example.com'],
        enforcement: 'required',
      },
      authorityVersion: 7,
    };
    const { db, queries } = database();
    await expect(
      familyOrgAuthorityIsCurrent(
        db,
        { ...family, amr: ['device_grant'], browserSessionId: 'session-1' },
        requiredAuthority,
        {
          versionFenceChecked: true,
          lockedBrowserSession: {
            browserSessionId: 'session-2',
            ssoConnectionId: 'conn-1',
            ssoOrganizationId: 'workos-org-1',
          },
        }
      )
    ).resolves.toBe(false);
    expect(queries).toHaveLength(0);
  });

  it('skips the duplicate version fence when the caller already checked it', async () => {
    const { db, queries } = database(query =>
      isSubjectOperations(query) ? [['operation-1']] : undefined
    );
    await expect(
      familyOrgAuthorityIsCurrent(db, family, authority, { versionFenceChecked: true })
    ).resolves.toBe(true);
    expect(queries).toHaveLength(0);
  });

  it('keeps the required-SSO browser session check against the family', async () => {
    const requiredAuthority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { ...organization, ssoEnforcement: 'required' },
      sso: {
        kind: 'ok',
        appOrganizationId: ORG,
        orgName: 'Target',
        workosOrganizationId: 'workos-org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: ['example.com'],
        enforcement: 'required',
      },
      authorityVersion: 7,
    };
    const { db, queries } = database(query =>
      isBrowserSession(query) ? [['conn-1', 'workos-org-1']] : undefined
    );
    await expect(
      familyOrgAuthorityIsCurrent(
        db,
        { ...family, amr: ['device_grant'], browserSessionId: 'session-1' },
        requiredAuthority,
        { versionFenceChecked: true }
      )
    ).resolves.toBe(true);
    expect(queries).toHaveLength(1);
    expect(isBrowserSession(queries[0])).toBe(true);
    expect(queries[0].text).toContain('for share nowait');
  });
});
