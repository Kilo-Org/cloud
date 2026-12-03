import { z } from 'zod';

export type McpInvokeProcedure = {
  readonly kind: 'query' | 'mutation';
  readonly tenant: 'global' | 'personal' | 'organizationId' | 'optionalOrganizationId';
};

// The authority of catalog.invoke v1. Adding a procedure or broadening its tenant access
// requires a new consent scope. Router and catalog additions do not modify this list.
export const MCP_INVOKE_PROCEDURES_V1: Readonly<Record<string, McpInvokeProcedure>> = {
  'agentProfiles.create': { kind: 'mutation', tenant: 'optionalOrganizationId' },
  'agentProfiles.list': { kind: 'query', tenant: 'optionalOrganizationId' },
  'agentProfiles.overview': { kind: 'query', tenant: 'optionalOrganizationId' },
  'agentProfiles.update': { kind: 'mutation', tenant: 'optionalOrganizationId' },
  'modelPreferences.addFavorite': { kind: 'mutation', tenant: 'personal' },
  'modelPreferences.clearLastSelected': { kind: 'mutation', tenant: 'personal' },
  'modelPreferences.removeFavorite': { kind: 'mutation', tenant: 'personal' },
  'modelPreferences.setFavorites': { kind: 'mutation', tenant: 'personal' },
  'modelPreferences.setLastSelected': { kind: 'mutation', tenant: 'personal' },
  'models.list': { kind: 'query', tenant: 'global' },
  'models.preferred': { kind: 'query', tenant: 'global' },
  'models.providerNames': { kind: 'query', tenant: 'global' },
  'organizations.usageStats': { kind: 'query', tenant: 'organizationId' },
  'user.getBalance': { kind: 'query', tenant: 'personal' },
  'user.getContextBalance': { kind: 'query', tenant: 'optionalOrganizationId' },
  'user.getMe': { kind: 'query', tenant: 'personal' },
  'user.getProfileLinks': { kind: 'query', tenant: 'personal' },
  'user.updateProfile': { kind: 'mutation', tenant: 'personal' },
};

export function mcpInvokeProcedureV1(path: string): McpInvokeProcedure | undefined {
  return Object.hasOwn(MCP_INVOKE_PROCEDURES_V1, path) ? MCP_INVOKE_PROCEDURES_V1[path] : undefined;
}

const TenantInputSchema = z.object({ organizationId: z.uuid().optional() }).optional();

export function mcpInvokeTenantMatches(
  tenant: McpInvokeProcedure['tenant'],
  signedOrg: string | null,
  input: unknown
): boolean {
  if (tenant === 'global') return true;
  if (tenant === 'personal') return signedOrg === null;
  const parsed = TenantInputSchema.safeParse(input);
  if (!parsed.success) return false;
  const organizationId = parsed.data?.organizationId;
  return organizationId === undefined
    ? tenant === 'optionalOrganizationId' && signedOrg === null
    : signedOrg !== null && organizationId.toLowerCase() === signedOrg.toLowerCase();
}
