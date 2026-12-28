import { describe, expect, it } from 'vitest';
import { KILO_MOBILE_CLIENT_ID, KILO_MOBILE_REDIRECT_URI } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  McpOrgPendingInteractionsGrantSchema,
  MobileOrgPendingInteractionsGrantSchema,
  mcpPendingInteractionsExchangeAllowed,
  orgPendingInteractionsGrant,
  orgPendingInteractionsScopeIssue,
} from './org-pending-interactions';
import {
  KILO_API_AUDIENCE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import { SelectedOrganizationMcpCurrentRequestSchema } from './selected-organization-mcp';
import { SelectedOrganizationMobileCurrentRequestSchema } from './selected-organization';

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const ORG_ID = '123e4567-e89b-12d3-a456-426614174001';
const SID = '123e4567-e89b-12d3-a456-426614174000';
const UPPER_SID = '123E4567-E89B-12D3-A456-426614174000';
const UPPER_ORG_ID = '123E4567-E89B-12D3-A456-426614174001';

type CallerClaims = Parameters<typeof orgPendingInteractionsGrant>[0];

const mobileClaims = (overrides: Partial<CallerClaims> = {}): CallerClaims => ({
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  sub: 'user-1',
  sid: SID,
  org: ORG_ID,
  client_id: KILO_MOBILE_CLIENT_ID,
  ...overrides,
});

const mcpClaims = (overrides: Partial<CallerClaims> = {}): CallerClaims => ({
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  sub: 'user-1',
  sid: SID,
  org: ORG_ID,
  client_id: CLIENT_ID,
  act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
  req: UTS_TOKEN_EXCHANGE_ACTOR,
  ...overrides,
});

describe('pending-interactions scope policy', () => {
  const thirdParty = { kind: 'third_party' as const, clientId: CLIENT_ID };
  const mobileClient = { kind: 'first_party' as const, clientId: KILO_MOBILE_CLIENT_ID };

  it('requires the MCP scope alone for a third-party client bound to an organization', () => {
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        client: thirdParty,
        orgId: ORG_ID,
      })
    ).toBeNull();
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'],
        client: thirdParty,
        orgId: ORG_ID,
      })
    ).toMatchObject({ error: 'invalid_scope' });
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        client: { kind: 'first_party', clientId: KILO_MOBILE_CLIENT_ID },
        orgId: ORG_ID,
      })
    ).toMatchObject({ error: 'invalid_scope' });
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        client: thirdParty,
        orgId: null,
      })
    ).toMatchObject({ error: 'invalid_scope' });
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        client: thirdParty,
        orgId: ORG_ID,
        audiences: [KILO_API_AUDIENCE],
      })
    ).toMatchObject({ error: 'invalid_scope' });
  });

  it('requires the mobile scope alone, mobile client, audience, redirect and state when org-bound', () => {
    const scope = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;
    const valid = {
      scopes: [scope],
      client: mobileClient,
      orgId: ORG_ID,
      audiences: [KILO_API_AUDIENCE],
      redirectUri: KILO_MOBILE_REDIRECT_URI,
      state: 'opaque',
    };
    expect(orgPendingInteractionsScopeIssue(valid)).toBeNull();
    expect(
      orgPendingInteractionsScopeIssue({ ...valid, scopes: [scope, 'kilo-api:profile.read'] })
    ).toEqual({
      error: 'invalid_scope',
      description: 'this scope requires one selected organization and no other scope',
    });
    expect(orgPendingInteractionsScopeIssue({ ...valid, client: thirdParty })).toMatchObject({
      error: 'invalid_scope',
    });
    expect(
      orgPendingInteractionsScopeIssue({ ...valid, audiences: [KILO_API_AUDIENCE, 'kilo-mcp'] })
    ).toMatchObject({ error: 'invalid_scope' });
    expect(
      orgPendingInteractionsScopeIssue({ ...valid, redirectUri: 'https://client.example.com/cb' })
    ).toMatchObject({ error: 'invalid_scope' });
    expect(orgPendingInteractionsScopeIssue({ ...valid, state: ' ' })).toEqual({
      error: 'invalid_request',
      description: 'state is required for selected organization authorization',
    });
  });

  it('admits the personal mobile scope beside other scopes without an organization', () => {
    expect(
      orgPendingInteractionsScopeIssue({
        scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'],
        client: mobileClient,
        orgId: null,
      })
    ).toBeNull();
  });
});

describe('pending-interactions MCP exchange admission', () => {
  const admitted = {
    clientKind: 'third_party' as const,
    actor: UTS_TOKEN_EXCHANGE_ACTOR,
    subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    orgId: ORG_ID,
  };

  it('admits only a third-party exchange of the MCP scope for the broker actor and an organization', () => {
    expect(mcpPendingInteractionsExchangeAllowed(admitted)).toBe(true);
    expect(mcpPendingInteractionsExchangeAllowed({ ...admitted, clientKind: 'first_party' })).toBe(
      false
    );
    expect(mcpPendingInteractionsExchangeAllowed({ ...admitted, clientKind: 'unknown' })).toBe(
      false
    );
    expect(mcpPendingInteractionsExchangeAllowed({ ...admitted, actor: 'other-actor' })).toBe(
      false
    );
    expect(
      mcpPendingInteractionsExchangeAllowed({
        ...admitted,
        subjectScope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      })
    ).toBe(false);
    expect(mcpPendingInteractionsExchangeAllowed({ ...admitted, orgId: null })).toBe(false);
    expect(mcpPendingInteractionsExchangeAllowed({ ...admitted, orgId: undefined })).toBe(false);
  });
});

describe('pending-interactions grant schemas', () => {
  it('round-trips a mobile grant through the selected-organization request schema', () => {
    const grant = orgPendingInteractionsGrant(mobileClaims());
    expect(grant).toEqual({
      subject: 'user-1',
      grantId: SID,
      organizationId: ORG_ID,
      clientId: KILO_MOBILE_CLIENT_ID,
      scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
    });
    expect(MobileOrgPendingInteractionsGrantSchema.parse(grant)).toEqual(grant);
    expect(SelectedOrganizationMobileCurrentRequestSchema.parse(grant)).toEqual(grant);
  });

  it('round-trips an MCP grant through the selected-organization request schema', () => {
    const grant = orgPendingInteractionsGrant(mcpClaims());
    expect(grant).toEqual({
      subject: 'user-1',
      grantId: SID,
      organizationId: ORG_ID,
      clientId: CLIENT_ID,
      scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    });
    expect(McpOrgPendingInteractionsGrantSchema.parse(grant)).toEqual(grant);
    expect(SelectedOrganizationMcpCurrentRequestSchema.parse(grant)).toEqual(grant);
  });

  it.each([
    ['grantId', { sid: UPPER_SID }, UPPER_SID],
    ['organizationId', { org: UPPER_ORG_ID }, UPPER_ORG_ID],
  ] as const)(
    'rejects uppercase %s in token claims and both request schemas',
    (field, claim, value) => {
      expect(orgPendingInteractionsGrant(mobileClaims(claim))).toBeNull();
      expect(orgPendingInteractionsGrant(mcpClaims(claim))).toBeNull();
      const mobile = orgPendingInteractionsGrant(mobileClaims());
      const mcp = orgPendingInteractionsGrant(mcpClaims());
      expect(
        SelectedOrganizationMobileCurrentRequestSchema.safeParse({ ...mobile, [field]: value })
          .success
      ).toBe(false);
      expect(
        SelectedOrganizationMcpCurrentRequestSchema.safeParse({ ...mcp, [field]: value }).success
      ).toBe(false);
    }
  );

  it('rejects uppercase UUIDs passed directly to selected-organization request schemas', () => {
    const mobile = orgPendingInteractionsGrant(mobileClaims());
    const mcp = orgPendingInteractionsGrant(mcpClaims());
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobile,
        grantId: UPPER_SID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobile,
        organizationId: UPPER_ORG_ID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcp,
        grantId: UPPER_SID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcp,
        organizationId: UPPER_ORG_ID,
      }).success
    ).toBe(false);
  });

  it.each([
    'https://client.example.com:8443/oauth/client.json',
    'https://client.example.com/oauth/client.json?',
    'https://client.example.com/oauth/client.json#',
    'https://CLIENT.example.com/oauth/client.json',
    'https://client.example.com/',
    `https://client.example.com/${'a'.repeat(2050)}`,
  ])('rejects malformed or overlong CIMD client id %s consistently', clientId => {
    const grant = orgPendingInteractionsGrant(mcpClaims());
    expect(orgPendingInteractionsGrant(mcpClaims({ client_id: clientId }))).toBeNull();
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({ ...grant, clientId }).success
    ).toBe(false);
  });

  it('rejects mismatched scope, client id, and unknown keys', () => {
    const mobile = orgPendingInteractionsGrant(mobileClaims());
    const mcp = orgPendingInteractionsGrant(mcpClaims());
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobile,
        scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobile,
        clientId: CLIENT_ID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcp,
        scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcp,
        clientId: KILO_MOBILE_CLIENT_ID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({ ...mobile, extra: true }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({ ...mcp, extra: true }).success
    ).toBe(false);
  });
});
