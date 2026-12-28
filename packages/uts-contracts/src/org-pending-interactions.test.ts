import { describe, expect, it } from 'vitest';
import { KILO_MOBILE_CLIENT_ID, KILO_MOBILE_REDIRECT_URI } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  McpOrgPendingInteractionsGrantSchema,
  MobileOrgPendingInteractionsGrantSchema,
  mobileOrgPendingAuthorizationRefusal,
  orgPendingInteractionsGrant,
} from './org-pending-interactions';
import {
  KILO_API_AUDIENCE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import { SelectedOrganizationMcpCurrentRequestSchema } from './selected-organization-mcp';
import { SelectedOrganizationMobileCurrentRequestSchema } from './selected-organization';

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const ORG_ID = '123e4567-e89b-12d3-a456-426614174001';
const SID = '123e4567-e89b-12d3-a456-426614174000';
const UPPER_SID = '123E4567-E89B-12D3-A456-426614174000';
const UPPER_ORG_ID = '123E4567-E89B-12D3-A456-426614174001';

type MobileAuthorization = NonNullable<Parameters<typeof mobileOrgPendingAuthorizationRefusal>[0]>;

const mobileAuthorization = (
  overrides: Partial<MobileAuthorization> = {}
): MobileAuthorization => ({
  orgId: ORG_ID,
  clientId: KILO_MOBILE_CLIENT_ID,
  firstParty: true,
  scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE],
  audiences: [KILO_API_AUDIENCE],
  redirectUri: KILO_MOBILE_REDIRECT_URI,
  state: 'native-state',
  ...overrides,
});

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

describe('mobile org-pending authorization refusal', () => {
  it('admits the canonical mobile org-pending request and skips other requests', () => {
    expect(mobileOrgPendingAuthorizationRefusal(mobileAuthorization())).toBeNull();
    expect(mobileOrgPendingAuthorizationRefusal(mobileAuthorization({ orgId: null }))).toBeNull();
    expect(
      mobileOrgPendingAuthorizationRefusal(mobileAuthorization({ scopes: ['kilo-api:todos.read'] }))
    ).toBeNull();
    const { state: _state, ...withoutState } = mobileAuthorization();
    expect(mobileOrgPendingAuthorizationRefusal(withoutState)).toBeNull();
  });

  it.each([
    ['another client', { clientId: 'kilo-cli' }],
    ['a third-party client', { firstParty: false }],
    [
      'bundled scopes',
      { scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'] },
    ],
    ['another audience', { audiences: ['kilo-api-other'] }],
    ['multiple audiences', { audiences: [KILO_API_AUDIENCE, 'kilo-api-other'] }],
    ['another redirect URI', { redirectUri: 'https://client.example/callback' }],
  ])('refuses %s as invalid_scope', (_label, overrides) => {
    expect(mobileOrgPendingAuthorizationRefusal(mobileAuthorization(overrides))).toMatchObject({
      error: 'invalid_scope',
    });
  });

  it.each([null, '', '   '])('refuses supplied state %j as invalid_request', state => {
    expect(mobileOrgPendingAuthorizationRefusal(mobileAuthorization({ state }))).toMatchObject({
      error: 'invalid_request',
    });
  });

  it('checks every policy value a caller resolves through a remapped boundary', () => {
    const policy = {
      clientId: 'remapped-mobile',
      scope: 'remapped-api:org-pending-interactions',
      audience: 'remapped-api',
      redirectUri: 'https://remapped.example/callback',
    };
    const remapped = {
      orgId: ORG_ID,
      clientId: policy.clientId,
      firstParty: true,
      scopes: [policy.scope],
      audiences: [policy.audience],
      redirectUri: policy.redirectUri,
      state: 'native-state',
    };
    expect(mobileOrgPendingAuthorizationRefusal(remapped, policy)).toBeNull();
    expect(
      mobileOrgPendingAuthorizationRefusal(
        { ...remapped, scopes: [policy.scope, 'kilo-api:profile.read'] },
        policy
      )
    ).toMatchObject({ error: 'invalid_scope' });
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
