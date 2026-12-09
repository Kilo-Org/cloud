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
  'gitlab.regenerateWebhookSecret': true,
  'kiloChat.getToken': true,
  'kiloPass.getChurnkeyAuthHash': true,
  'kiloPass.getCustomerPortalUrl': true,
  'kiloclaw.createBillingPortalSession': true,
  'kiloclaw.getCustomerPortalUrl': true,
  'kiloclaw.getGoogleSetupCommand': true,
  'kiloclaw.readFile': true,
  'kiloclaw.writeFile': true,
  'organizations.kiloclaw.getGoogleSetupCommand': true,
  'organizations.kiloclaw.readFile': true,
  'organizations.kiloclaw.writeFile': true,
  'organizations.reviewAgent.rotateGitLabWebhookSecret': true,
  'organizations.subscription.getCustomerPortalUrl': true,
  'user.resetAPIKey': true,
};

const GUARDED_MCP_PREFIX = /(?:^|\.)admin|^debug(?:\.|$)/i;

/** Path-only guard for the issuer, which does not have the router or its middleware. */
export function isGuardedMcpTarget(path: string): boolean {
  return GUARDED_MCP_PREFIX.test(path) || Object.hasOwn(GUARDED_MCP_TARGETS, path);
}

const TenantInputSchema = z.object({ organizationId: z.uuid() });

const ORGANIZATION_SELECTORS = ['organizationId', 'organization_id', 'organizationIds'] as const;
type OrganizationSelector = (typeof ORGANIZATION_SELECTORS)[number];

export type McpInvokeTenant =
  | { kind: 'personal' | 'resource' }
  | { kind: 'org_selector'; selectors: readonly OrganizationSelector[] };

// These targets are global or authorize access using the review's stored owner.
const RESOURCE_TARGETS: Record<string, true> = {
  'models.list': true,
  'models.preferred': true,
  'models.providerNames': true,
  'codeReviews.get': true,
  'codeReviews.getReviewStreamInfo': true,
  'codeReviews.getSessionMessages': true,
  'codeReviews.retrigger': true,
  'codeReviews.cancel': true,
};

const JSON_SCHEMA_COMBINATORS = ['allOf', 'anyOf', 'oneOf'] as const;

function schemaDeclaresSelector(schema: unknown, selector: OrganizationSelector): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if ('properties' in schema) {
    const { properties } = schema;
    if (properties && typeof properties === 'object' && Object.hasOwn(properties, selector)) {
      return true;
    }
  }
  // Only root properties select a tenant; alternatives and chained inputs can declare them.
  for (const key of JSON_SCHEMA_COMBINATORS) {
    const branches: unknown = Reflect.get(schema, key);
    if (
      Array.isArray(branches) &&
      branches.some(branch => schemaDeclaresSelector(branch, selector))
    ) {
      return true;
    }
  }
  return false;
}

function containsReference(schema: unknown): boolean {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    (Object.hasOwn(schema, '$ref') || Object.values(schema).some(containsReference))
  );
}

export function mcpInvokeTenantForTarget(
  path: string,
  inputSchemas: readonly unknown[]
): McpInvokeTenant {
  const selectors = ORGANIZATION_SELECTORS.filter(selector =>
    inputSchemas.some(schema => schemaDeclaresSelector(schema, selector))
  );
  if (selectors.length > 0) return { kind: 'org_selector', selectors };

  // An opaque input is not evidence that a resource target stayed organization-independent.
  if (
    Object.hasOwn(RESOURCE_TARGETS, path) &&
    inputSchemas.every(
      schema =>
        schema !== null &&
        typeof schema === 'object' &&
        Object.keys(schema).some(key => key !== '$schema') &&
        !containsReference(schema)
    )
  ) {
    return { kind: 'resource' };
  }
  return { kind: 'personal' };
}

const InvokeSelectorsSchema = z.object({
  organizationId: z.uuid().nullish(),
  organization_id: z.uuid().nullish(),
  organizationIds: z.array(z.uuid()).optional(),
});

export function mcpInvokeTenantMatches(
  signedOrg: string | null,
  input: unknown,
  tenant: McpInvokeTenant
): boolean {
  if (signedOrg !== null && tenant.kind === 'personal') return false;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return signedOrg === null || tenant.kind === 'resource';
  }
  const parsed = InvokeSelectorsSchema.safeParse(input);
  if (!parsed.success) return false;
  const { organizationId, organization_id, organizationIds } = parsed.data;
  if (signedOrg === null) {
    return (
      (organizationId === undefined || organizationId === null) &&
      (organization_id === undefined || organization_id === null) &&
      !organizationIds?.length
    );
  }

  const expectedOrg = signedOrg.toLowerCase();
  function matches(orgId: string | null): boolean {
    return orgId !== null && orgId.toLowerCase() === expectedOrg;
  }
  if (
    (organizationId !== undefined && !matches(organizationId)) ||
    (organization_id !== undefined && !matches(organization_id)) ||
    (organizationIds !== undefined && !organizationIds.every(matches))
  ) {
    return false;
  }
  return (
    tenant.kind === 'resource' ||
    (tenant.kind === 'org_selector' &&
      tenant.selectors.some(selector => {
        const value = parsed.data[selector];
        return value !== undefined && value !== null && value.length > 0;
      }))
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
