import type * as UtsContracts from '@kilocode/uts-contracts';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_RUNTIME_DELEGATION_ACTOR,
  type UtsOrgsListItem,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { DelegatedExchangeInput } from '../../src/grants/store';
import { familyOrgAuthorityIsCurrent } from '../../src/grants/third-party-refresh';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { exchangeDelegated } from '../../src/token/delegated-store';
import { fakeDatabase, type Query, type QueryResponder } from '../fake-database-support';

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

const mcpInput: DelegatedExchangeInput = {
  ...input,
  clientKind: 'third_party',
  clientId: 'third-party-client',
  subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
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

const database = (respond: QueryResponder = () => undefined) =>
  fakeDatabase(respond, { emptyRows: true });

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
const isRevocations = (query: Query) => query.text.includes('uts.revocations');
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

function grantRows(row: GrantState, boundOrg: string | null = ORG, parentId: string | null = null) {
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
      boundOrg,
      parentId,
      ['passkey'],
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

type McpGateState = {
  browserSessionId?: string;
  connection?: string;
  organization?: string;
  activation?: string;
  authTime?: string;
  scopes?: string[];
  amr?: string[];
  authorityHeld?: boolean;
  versionFenced?: boolean;
};

function mcpGateRows(row: McpGateState = {}) {
  return [
    [
      row.browserSessionId ?? 'session-1',
      row.connection ?? 'conn-1',
      row.organization ?? 'workos-org-1',
      row.activation ?? 'activation-1',
      row.authTime ?? '2026-12-17T00:00:00.000Z',
      row.scopes ?? [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
      row.amr ?? [],
      row.authorityHeld ?? false,
      row.versionFenced ?? false,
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
    expect(select).toContain('uts.authority_holds');
    expect(select).toContain("saved_status = 'active'");
    expect(select).toContain('uts.subject_operations');
    expect(select).not.toContain('from "uts"."revocations"');
    expect(queries[2].text).toContain('uts.revocations');
    expect(queries[2].text).toContain('uts.accounts AS subject_cutoff');
    expect(queries[2].text).toContain('subject_cutoff.revoked_before >=');
    expect(queries[2].text).not.toContain("date_trunc('second'");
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
      if (isMcpGateFamilySelect(query)) return mcpGateRows();
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, authority)).resolves.toMatchObject({
      outcome: 'issued',
    });

    const gate = queries.find(isMcpGateFamilySelect);
    expect(gate).toBeDefined();
    expect(gate!.text).toContain('for update of "family"');
    expect(gate!.text).toContain('for share of "client"');
    expect(gate!.text).not.toContain('for update of "client"');
    expect(gate!.text.match(/for update/g)).toHaveLength(1);
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
    expect(queries.some(isExchangeFamilySelect)).toBe(false);
    expect(queries.filter(isBrowserSession)).toHaveLength(1);
    expect(queries.some(query => /for share of "(?:family|grant_row)"/.test(query.text))).toBe(
      false
    );
    expect(queries.some(query => /for update of "client"/.test(query.text))).toBe(false);
  });

  it('reuses the MCP gate browser proof for a device_grant family under required SSO', async () => {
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
        return mcpGateRows({ amr: ['device_grant'], connection: 'conn-1' });
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, requiredAuthority)).resolves.toMatchObject({
      outcome: 'issued',
    });
    expect(queries.filter(isMcpGateFamilySelect)).toHaveLength(1);
    expect(queries.filter(isExchangeFamilySelect)).toHaveLength(0);
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
    const browserQueries = queries.filter(isBrowserSession);
    expect(browserQueries).toHaveLength(1);
    expect(browserQueries[0].text).toMatch(/for share.*nowait/i);
  });

  it('omits the shared subject lock and inline MCP gate fences when both flags are set', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows();
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(db, mcpInput, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries.some(isLock)).toBe(false);
    const gate = queries.find(isMcpGateFamilySelect)!;
    expect(gate.text).not.toContain('uts.authority_holds');
    expect(gate.text).not.toContain('uts.subject_operations');
    expect(queries.filter(isFamilySelect)).toHaveLength(1);
  });

  it('keeps the subject lock and inline MCP gate fences when either caller flag is missing', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows();
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(db, mcpInput, authority, undefined, undefined, { subjectLocked: true })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(isLock(queries[0])).toBe(true);
    const gate = queries.find(isMcpGateFamilySelect)!;
    expect(gate.text).toContain('uts.authority_holds');
    expect(gate.text).toContain('uts.subject_operations');
  });

  it('skips the shared subject lock and inline authority fence probes when both flags are set', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(3);
    expect(queries.some(isLock)).toBe(false);
    expect(isGrantSelect(queries[0])).toBe(true);
    expect(queries[0].text).not.toContain('uts.authority_holds');
    expect(queries[0].text).not.toContain('uts.subject_operations');
    expect(isRevocations(queries[1])).toBe(true);
    expect(isAudit(queries[2])).toBe(true);
  });

  it('keeps the subject lock and authority fence probes when authorityFenceChecked is set without subjectLocked', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, {
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    expect(isLock(queries[0])).toBe(true);
    expect(isGrantSelect(queries[1])).toBe(true);
    expect(queries[1].text).toContain('uts.authority_holds');
    expect(queries[1].text).toContain('uts.subject_operations');
  });

  it('reacquires the subject lock and authority fence probes when subjectLocked is set without authorityFenceChecked', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, { subjectLocked: true })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    expect(isLock(queries[0])).toBe(true);
    expect(isGrantSelect(queries[1])).toBe(true);
    expect(queries[1].text).toContain('uts.authority_holds');
    expect(queries[1].text).toContain('uts.subject_operations');
  });

  it('runs a custom isRevoked check after the grant row lock instead of querying revocations', async () => {
    let grantLocked = false;
    const { db, queries } = database(query => {
      if (isGrantSelect(query)) {
        grantLocked = true;
        return grantRows(liveGrant);
      }
      return undefined;
    });
    let sawGrantLock = false;
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
        isRevoked: async () => {
          sawGrantLock = grantLocked;
          return false;
        },
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(sawGrantLock).toBe(true);
    expect(queries.some(isRevocations)).toBe(false);
    expect(queries).toHaveLength(2);
    expect(isGrantSelect(queries[0])).toBe(true);
    expect(isAudit(queries[1])).toBe(true);
  });

  it('refuses when the custom isRevoked check reports a revocation', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(db, input, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
        isRevoked: async () => true,
      })
    ).resolves.toEqual({ outcome: 'invalid_grant' });
    expect(queries.some(isRevocations)).toBe(false);
    expect(queries.some(isClaim)).toBe(true);
  });

  it.each([
    {
      reason: 'non-allowlisted scope',
      parentId: null,
      subjectScope: input.subjectScope,
      scope: input.scope,
      actor: input.actor,
    },
    {
      // The widget constraint also limits child scopes today. Check the independent parent gate.
      reason: 'child even with the write scope',
      parentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      subjectScope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      actor: UTS_RUNTIME_DELEGATION_ACTOR,
    },
  ])('refuses a silent org exchange: $reason', async ({ parentId, subjectScope, scope, actor }) => {
    const grant = { ...liveGrant, scopes: [KILO_API_PROFILE_READ_SCOPE, subjectScope] };
    const { db } = database(query =>
      isGrantSelect(query) ? grantRows(grant, null, parentId) : undefined
    );
    await expect(
      exchangeDelegated(
        db,
        { ...input, clientId: KILO_MOBILE_CLIENT_ID, subjectScope, scope, actor },
        authority
      )
    ).resolves.toEqual({ outcome: 'invalid_grant' });
  });

  it('does not probe organization fences on a personal exchange', async () => {
    const { db, queries } = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant, null) : undefined
    );
    await expect(
      exchangeDelegated(db, { ...input, orgId: null }, authority)
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    const select = queries[1].text;
    expect(select).toContain('uts.authority_holds');
    expect(select).toContain("saved_status = 'active'");
    expect(select).not.toContain('uts.subject_operations');
    expect(select).not.toContain('from "uts"."revocations"');
    expect(isRevocations(queries[2])).toBe(true);
  });

  it('masks a temporarily held active account inline and omits the mask when the fence is checked', async () => {
    const firstPartyQueries = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(exchangeDelegated(firstPartyQueries.db, input, authority)).resolves.toMatchObject({
      outcome: 'issued',
    });
    const inlineFirstParty = firstPartyQueries.queries.find(isGrantSelect)!;
    expect(inlineFirstParty.text).toContain('uts.authority_holds');
    expect(inlineFirstParty.text).toContain("saved_status = 'active'");

    const checkedFirstParty = database(query =>
      isGrantSelect(query) ? grantRows(liveGrant) : undefined
    );
    await expect(
      exchangeDelegated(checkedFirstParty.db, input, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    const checkedFirstPartySelect = checkedFirstParty.queries.find(isGrantSelect)!;
    expect(checkedFirstPartySelect.text).not.toContain('uts.authority_holds');
    expect(checkedFirstPartySelect.text).not.toContain("saved_status = 'active'");

    const thirdPartyInput = {
      ...input,
      clientKind: 'third_party' as const,
      clientId: 'third-party-client',
    };
    const thirdPartyQueries = database(query =>
      isFamilySelect(query) ? familyRows(liveFamily) : undefined
    );
    await expect(
      exchangeDelegated(thirdPartyQueries.db, thirdPartyInput, authority)
    ).resolves.toMatchObject({ outcome: 'issued' });
    const inlineThirdParty = thirdPartyQueries.queries.find(isFamilySelect)!;
    expect(inlineThirdParty.text).toContain('uts.authority_holds');
    expect(inlineThirdParty.text).toContain("saved_status = 'active'");

    const checkedThirdParty = database(query =>
      isFamilySelect(query) ? familyRows(liveFamily) : undefined
    );
    await expect(
      exchangeDelegated(checkedThirdParty.db, thirdPartyInput, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    const checkedThirdPartySelect = checkedThirdParty.queries.find(isFamilySelect)!;
    expect(checkedThirdPartySelect.text).not.toContain('uts.authority_holds');
    expect(checkedThirdPartySelect.text).not.toContain("saved_status = 'active'");

    const mcpQueries = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows();
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(exchangeDelegated(mcpQueries.db, mcpInput, authority)).resolves.toMatchObject({
      outcome: 'issued',
    });
    const inlineMcp = mcpQueries.queries.find(isMcpGateFamilySelect)!;
    expect(inlineMcp.text).toContain('uts.authority_holds');
    expect(inlineMcp.text).toContain("saved_status = 'active'");

    const checkedMcp = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows();
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(
      exchangeDelegated(checkedMcp.db, mcpInput, authority, undefined, undefined, {
        subjectLocked: true,
        authorityFenceChecked: true,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    const checkedMcpSelect = checkedMcp.queries.find(isMcpGateFamilySelect)!;
    expect(checkedMcpSelect.text).not.toContain('uts.authority_holds');
    expect(checkedMcpSelect.text).not.toContain("saved_status = 'active'");
  });

  it.each([
    {
      name: 'first-party',
      exchangeInput: { ...input, orgId: null },
      rows: (live: boolean, authorityHeld: boolean) =>
        grantRows({ ...liveGrant, live, authorityHeld }, null),
    },
    {
      name: 'third-party',
      exchangeInput: {
        ...input,
        clientKind: 'third_party' as const,
        clientId: 'third-party-client',
        orgId: null,
      },
      rows: (live: boolean, authorityHeld: boolean) =>
        familyRows({ ...liveFamily, live, authorityHeld }),
    },
  ])(
    'throws retryable 40001 without a denied audit for a live personal $name exchange under a prepared hold',
    async ({ exchangeInput, rows }) => {
      const { db, queries } = database(query => {
        if (isGrantSelect(query) || isFamilySelect(query)) return rows(true, true);
        return undefined;
      });
      await expect(exchangeDelegated(db, exchangeInput, authority)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
      expect(queries.some(isRevocations)).toBe(false);
      expect(queries.some(isClaim)).toBe(false);
      expect(queries.some(isAudit)).toBe(false);
    }
  );

  it.each([
    {
      name: 'personal first-party',
      exchangeInput: { ...input, orgId: null },
      rows: (live: boolean, authorityHeld: boolean) =>
        grantRows({ ...liveGrant, live, authorityHeld }, null),
    },
    {
      name: 'personal third-party',
      exchangeInput: {
        ...input,
        clientKind: 'third_party' as const,
        clientId: 'third-party-client',
        orgId: null,
      },
      rows: (live: boolean, authorityHeld: boolean) =>
        familyRows({ ...liveFamily, live, authorityHeld }),
    },
    {
      name: 'organization-bound third-party',
      exchangeInput: {
        ...input,
        clientKind: 'third_party' as const,
        clientId: 'third-party-client',
      },
      rows: (live: boolean, authorityHeld: boolean) =>
        familyRows({ ...liveFamily, live, authorityHeld }),
    },
  ])(
    'returns invalid_grant for a non-live $name exchange even while held',
    async ({ exchangeInput, rows }) => {
      const { db, queries } = database(query => {
        if (isGrantSelect(query) || isFamilySelect(query)) return rows(false, true);
        if (isClaim(query)) return [[exchangeInput.grantId]];
        return undefined;
      });
      await expect(exchangeDelegated(db, exchangeInput, authority)).resolves.toEqual({
        outcome: 'invalid_grant',
      });
      const audit = queries.find(isAudit);
      expect(audit).toBeDefined();
      expect(auditDetail(audit!)).toBe('invalid_grant');
    }
  );
});

describe('delegated exchange contract bindings', () => {
  it('delegates MCP admission to the canonical predicate and uses the lifetime cap', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof UtsContracts>();
      return {
        ...actual,
        UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS: 7,
        mcpPendingInteractionsExchangeAllowed: (request: {
          clientKind: string;
          actor: string;
          subjectScope: string;
          orgId: string | null | undefined;
        }) =>
          request.actor === 'mock-broker' &&
          actual.mcpPendingInteractionsExchangeAllowed({
            ...request,
            clientKind: 'third_party',
            actor: actual.UTS_TOKEN_EXCHANGE_ACTOR,
          }),
      };
    });
    try {
      const contractsModule = await import('@kilocode/uts-contracts');
      const storeModule = await import('../../src/token/delegated-store');
      expect(contractsModule.UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS).toBe(7);

      const oldActor = database(query => (isClaim(query) ? [[input.grantId]] : undefined));
      await expect(
        storeModule.exchangeDelegated(oldActor.db, mcpInput, authority)
      ).resolves.toEqual({ outcome: 'invalid_grant' });
      expect(oldActor.queries.some(isMcpGateFamilySelect)).toBe(false);

      const unbound = database(query => (isClaim(query) ? [[input.grantId]] : undefined));
      await expect(
        storeModule.exchangeDelegated(
          unbound.db,
          { ...mcpInput, actor: 'mock-broker', orgId: null },
          authority
        )
      ).resolves.toEqual({ outcome: 'invalid_grant' });
      expect(unbound.queries.some(isMcpGateFamilySelect)).toBe(false);

      const canonicalActor = database(query => {
        if (isMcpGateFamilySelect(query)) return mcpGateRows();
        if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
        return undefined;
      });
      await expect(
        storeModule.exchangeDelegated(
          canonicalActor.db,
          { ...mcpInput, actor: 'mock-broker', lifetimeSeconds: 7 },
          authority
        )
      ).resolves.toMatchObject({ outcome: 'issued' });

      const overCap = database(query => (isGrantSelect(query) ? grantRows(liveGrant) : undefined));
      await expect(
        storeModule.exchangeDelegated(overCap.db, { ...input, lifetimeSeconds: 8 }, authority)
      ).rejects.toMatchObject({ failure: 'permanent', sqlState: '22023' });

      const atCap = database(query => (isGrantSelect(query) ? grantRows(liveGrant) : undefined));
      await expect(
        storeModule.exchangeDelegated(atCap.db, { ...input, lifetimeSeconds: 7 }, authority)
      ).resolves.toMatchObject({ outcome: 'issued' });
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });
});

describe('delegated exchange MCP authority fence', () => {
  it('throws retryable 40001 for a live matching MCP grant with a newer subject operation', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows({ versionFenced: true });
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, authority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    const gate = queries.find(isMcpGateFamilySelect)!;
    expect(gate.text).toContain('uts.authority_holds');
    expect(gate.text).toContain('uts.subject_operations');
  });

  it('throws retryable 40001 for a live matching MCP grant while a prepared hold exists', async () => {
    const { db } = database(query => {
      if (isMcpGateFamilySelect(query)) return mcpGateRows({ authorityHeld: true });
      if (isBrowserSession(query)) return [['conn-1', 'workos-org-1', 'activation-1']];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, authority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });

  it('returns invalid_grant for a mismatched MCP proof even with a hold or newer subject operation', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query))
        return mcpGateRows({ authorityHeld: true, versionFenced: true });
      if (isBrowserSession(query)) return [['other-conn', 'workos-org-1', 'activation-1']];
      if (isClaim(query)) return [[input.grantId]];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, authority)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    const audit = queries.find(isAudit);
    expect(audit).toBeDefined();
    expect(auditDetail(audit!)).toBe('invalid_grant');
  });

  it('returns invalid_grant for a missing MCP grant without throwing 40001', async () => {
    const { db, queries } = database(query => {
      if (isMcpGateFamilySelect(query)) return [];
      if (isClaim(query)) return [[input.grantId]];
      return undefined;
    });
    await expect(exchangeDelegated(db, mcpInput, authority)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    const gate = queries.find(isMcpGateFamilySelect)!;
    expect(gate.text).toContain('uts.subject_operations');
    const audit = queries.find(isAudit);
    expect(audit).toBeDefined();
    expect(auditDetail(audit!)).toBe('invalid_grant');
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
      if (isRevocations(query)) return [{ revoked: true }];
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

  it('skips the duplicate version fence when the caller already checked it', async () => {
    const { db, queries } = database(query =>
      isSubjectOperations(query) ? [['operation-1']] : undefined
    );
    await expect(
      familyOrgAuthorityIsCurrent(db, family, authority, { versionFenceChecked: true })
    ).resolves.toBe(true);
    expect(queries).toHaveLength(0);
  });

  it('uses a locked browser proof for a device_grant family without querying browser_sessions', async () => {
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
        {
          ...family,
          amr: ['device_grant'],
          browserSessionId: 'session-1',
          connection: 'conn-1',
          organization: 'workos-org-1',
        },
        requiredAuthority,
        {
          versionFenceChecked: true,
          lockedBrowserProof: {
            connection: 'conn-1',
            organization: 'workos-org-1',
            activation: 'activation-1',
          },
        }
      )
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
