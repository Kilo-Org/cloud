import { describe, expect, it } from 'vitest';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  orgPendingInteractionsGrant,
  type OrgPendingInteractionsGrant,
} from './org-pending-interactions';
import { SelectedOrganizationMcpCurrentRequestSchema } from './selected-organization-mcp';
import { SelectedOrganizationMobileCurrentRequestSchema } from './selected-organization';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';

const SUBJECT = 'oauth/user-1';
const GRANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MCP_CLIENT = 'https://mcp.example.com/client';
const MCP_CLIENT_WITH_USERINFO = (() => {
  const url = new URL(MCP_CLIENT);
  url.username = 'user';
  url.password = 'pass';
  return url.href;
})();

type GrantClaims = Parameters<typeof orgPendingInteractionsGrant>[0];

function mobileClaims(): GrantClaims {
  return {
    sub: SUBJECT,
    sid: GRANT,
    org: ORG,
    client_id: KILO_MOBILE_CLIENT_ID,
    scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  };
}

function mcpClaims(): GrantClaims {
  return {
    sub: SUBJECT,
    sid: GRANT,
    org: ORG,
    client_id: MCP_CLIENT,
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
    req: UTS_TOKEN_EXCHANGE_ACTOR,
  };
}

const mobileGrant = {
  subject: SUBJECT,
  grantId: GRANT,
  clientId: KILO_MOBILE_CLIENT_ID,
  organizationId: ORG,
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} satisfies OrgPendingInteractionsGrant;

const mcpGrant = {
  subject: SUBJECT,
  grantId: GRANT,
  clientId: MCP_CLIENT,
  organizationId: ORG,
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} satisfies OrgPendingInteractionsGrant;

const requestCases = [
  {
    name: 'mobile',
    schema: SelectedOrganizationMobileCurrentRequestSchema,
    claims: mobileClaims,
    grant: mobileGrant,
  },
  {
    name: 'mcp',
    schema: SelectedOrganizationMcpCurrentRequestSchema,
    claims: mcpClaims,
    grant: mcpGrant,
  },
] as const;

describe('pending-interactions grant identity contract', () => {
  it.each(requestCases)(
    '$name grant parses with its selected-organization request schema',
    ({ schema, claims, grant }) => {
      const derived = orgPendingInteractionsGrant(claims());
      expect(derived).toEqual(grant);
      expect(schema.parse(grant)).toEqual(grant);
    }
  );

  it.each(requestCases)(
    '$name rejects non-canonical UUID grant identity in derivation and requests',
    ({ schema, claims, grant }) => {
      expect(schema.safeParse(grant).success).toBe(true);
      for (const nonCanonical of [
        { ...grant, grantId: grant.grantId.toUpperCase() },
        { ...grant, organizationId: grant.organizationId.toUpperCase() },
      ]) {
        expect(schema.safeParse(nonCanonical).success).toBe(false);
      }
      expect(
        orgPendingInteractionsGrant({ ...claims(), sid: grant.grantId.toUpperCase() })
      ).toBeNull();
      expect(
        orgPendingInteractionsGrant({ ...claims(), org: grant.organizationId.toUpperCase() })
      ).toBeNull();
    }
  );

  it('MCP clientId accepts only canonical absolute HTTPS URLs with a non-root path', () => {
    for (const clientId of ['https://mcp.example.com/client', 'https://mcp.example.com/a/b']) {
      expect(
        SelectedOrganizationMcpCurrentRequestSchema.safeParse({ ...mcpGrant, clientId }).success
      ).toBe(true);
      expect(orgPendingInteractionsGrant({ ...mcpClaims(), client_id: clientId })).toEqual({
        ...mcpGrant,
        clientId,
      });
    }

    for (const clientId of [
      'https://mcp.example.com',
      'https://mcp.example.com/',
      'http://mcp.example.com/client',
      MCP_CLIENT_WITH_USERINFO,
      'https://mcp.example.com/client?x=1',
      'https://mcp.example.com/client#fragment',
      'https://mcp.example.com:443/client',
      'https://MCP.example.com/client',
      'https://mcp.example.com/client with space',
      '/client',
      'not a url',
    ]) {
      expect(
        SelectedOrganizationMcpCurrentRequestSchema.safeParse({ ...mcpGrant, clientId }).success
      ).toBe(false);
      expect(orgPendingInteractionsGrant({ ...mcpClaims(), client_id: clientId })).toBeNull();
    }
  });

  it('rejects cross-scope clientId and scope pairings in derivation and requests', () => {
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobileGrant,
        clientId: MCP_CLIENT,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMobileCurrentRequestSchema.safeParse({
        ...mobileGrant,
        scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcpGrant,
        clientId: KILO_MOBILE_CLIENT_ID,
      }).success
    ).toBe(false);
    expect(
      SelectedOrganizationMcpCurrentRequestSchema.safeParse({
        ...mcpGrant,
        scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      }).success
    ).toBe(false);

    expect(orgPendingInteractionsGrant({ ...mobileClaims(), client_id: MCP_CLIENT })).toBeNull();
    expect(
      orgPendingInteractionsGrant({ ...mcpClaims(), client_id: KILO_MOBILE_CLIENT_ID })
    ).toBeNull();
  });
});
