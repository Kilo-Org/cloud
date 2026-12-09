import { z } from 'zod';

// Staff-guarded paths without an admin prefix. The Web router checks the guard middleware
// independently; its catalog parity test also checks that the issuer refuses these paths.
const GUARDED_MCP_TARGETS: Record<string, true> = {
  'organizations.reviewAgent.triggerBitbucketCodeReview': true,
  'organizations.seatPurchases': true,
  'organizations.sso.addSsoDomain': true,
  'organizations.sso.createConfig': true,
  'organizations.sso.deleteConfig': true,
  'organizations.sso.generateAdminPortalLink': true,
  'organizations.sso.removeSsoDomain': true,
  'organizations.updatePlan': true,
  'organizations.updateSeatsRequired': true,
  'stepUp.getStatus': true,
  // Credentials usable outside the delegated call, and account-wide credential changes.
  // Legacy/native callers keep their existing paths.
  'activeSessions.createWebTicket': true,
  'activeSessions.getToken': true,
  'activeSessions.widgetCredential': true,
  'appShell.mintHandoff': true,
  'dolthub.getInstallationCredentials': true,
  'kiloChat.getToken': true,
  'kiloclaw.getGoogleSetupCommand': true,
  'organizations.kiloclaw.getGoogleSetupCommand': true,
  'user.resetAPIKey': true,
};

const GUARDED_MCP_PREFIX = /(?:^|\.)admin|^debug(?:\.|$)/i;

/** Path-only guard for the issuer, which does not have the router or its middleware. */
export function isGuardedMcpTarget(path: string): boolean {
  return GUARDED_MCP_PREFIX.test(path) || Object.hasOwn(GUARDED_MCP_TARGETS, path);
}

const TenantInputSchema = z.object({ organizationId: z.uuid() });

const JSON_SCHEMA_COMBINATORS = ['allOf', 'anyOf', 'oneOf'] as const;

export function mcpInvokeHasOrganizationInput(schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if ('properties' in schema) {
    const { properties } = schema;
    if (
      properties &&
      typeof properties === 'object' &&
      Object.hasOwn(properties, 'organizationId')
    ) {
      return true;
    }
  }
  // Only root properties select a tenant; alternatives and chained inputs can declare them.
  for (const key of JSON_SCHEMA_COMBINATORS) {
    if (Object.hasOwn(schema, key)) {
      const branches: unknown = Reflect.get(schema, key);
      if (Array.isArray(branches) && branches.some(mcpInvokeHasOrganizationInput)) return true;
    }
  }
  return false;
}

export function isMcpPersonalTarget(path: string): boolean {
  return /^(?:user|modelPreferences|personalReviewAgent)\./.test(path);
}

/** Resource-keyed calls without an explicit organization use the resolver's access check. */
export function mcpInvokeTenantMatches(
  signedOrg: string | null,
  input: unknown,
  tenant: 'resource' | 'organization-input' | 'personal' = 'resource'
): boolean {
  if (signedOrg !== null && tenant === 'organization-input') {
    return mcpInvokeRequiredOrganizationMatches(signedOrg, input);
  }
  if (signedOrg !== null && tenant === 'personal') return false;
  return (
    input === null ||
    typeof input !== 'object' ||
    !Object.hasOwn(input, 'organizationId') ||
    mcpInvokeRequiredOrganizationMatches(signedOrg, input)
  );
}

/** The dedicated pending-interactions scope requires an explicit signed organization. */
export function mcpInvokeRequiredOrganizationMatches(
  signedOrg: string | null,
  input: unknown
): boolean {
  if (signedOrg === null) return false;
  const parsed = TenantInputSchema.safeParse(input);
  return parsed.success && parsed.data.organizationId.toLowerCase() === signedOrg.toLowerCase();
}

/** These queries keep project IDs out of the URL; other queries use GET. */
export function isMcpPostQuery(path: string): boolean {
  return path === 'organizations.requestLogs.list' || path === 'requestLogs.list';
}
