import { describe, expect, it } from 'vitest';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  McpOrgPendingInteractionsGrantSchema,
  MobileOrgPendingInteractionsGrantSchema,
  allowsMcpOrgPendingInteractionsExchange,
  orgPendingInteractionsGrant,
} from './org-pending-interactions';
import {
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

describe('MCP pending-interactions exchange admission', () => {
  const base = {
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    clientKind: 'third_party' as const,
    actor: UTS_TOKEN_EXCHANGE_ACTOR,
    orgId: ORG_ID,
  };

  it('admits non-MCP scopes unconditionally', () => {
    expect(
      allowsMcpOrgPendingInteractionsExchange({
        ...base,
        scope: 'kilo-api:mcp.read',
        clientKind: 'unknown',
        actor: 'other',
        orgId: null,
      })
    ).toBe(true);
  });

  it('admits a valid MCP exchange', () => {
    expect(allowsMcpOrgPendingInteractionsExchange(base)).toBe(true);
  });

  it.each([
    ['first_party clientKind', { clientKind: 'first_party' as const }],
    ['unknown clientKind', { clientKind: 'unknown' as const }],
    ['non-UTS actor', { actor: 'other-actor' }],
    ['mismatched subjectScope', { subjectScope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE }],
    ['null orgId', { orgId: null }],
    ['undefined orgId', { orgId: undefined }],
  ])('rejects %s', (_name, override) => {
    expect(allowsMcpOrgPendingInteractionsExchange({ ...base, ...override })).toBe(false);
  });
});
