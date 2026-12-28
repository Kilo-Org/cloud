import { z } from 'zod';
import {
  KILO_MOBILE_CLIENT_ID,
  KILO_MOBILE_REDIRECT_URI,
  isClientIdMetadataDocumentUrl,
} from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  KILO_API_AUDIENCE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_AUDIENCE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import { SubjectSchema } from './subjects';
import type { UtsAccessTokenClaims } from './token';

export type OrgPendingInteractionsScope =
  | typeof KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

/** The client of a pending-interactions authorization request, as the scope policy names it. */
export type OrgPendingInteractionsScopeClient = {
  kind: 'first_party' | 'third_party' | 'confidential_web';
  clientId: string;
};

/**
 * The pending-interactions rules a request is checked against. Optional fields are checked only
 * when the endpoint knows them: `orgId` omitted means the request defers its organization (device
 * authorization), while `null` means the request names none and fails the MCP binding rule.
 */
export type OrgPendingInteractionsScopeRequest = {
  scopes: readonly string[];
  client: OrgPendingInteractionsScopeClient;
  orgId?: string | null;
  audiences?: readonly string[];
  redirectUri?: string;
  state?: string | null;
  mobileAudience?: string;
  mcpAudience?: string;
  mcpScopeSetDescription?: string;
};

export type OrgPendingInteractionsScopeIssue = {
  error: 'invalid_scope' | 'invalid_request';
  description: string;
};

/**
 * The MCP pending-interactions token-exchange admission request: the exchanged token's client
 * kind, requesting workload actor, delegated subject scope and bound organization.
 */
export type McpPendingInteractionsExchangeRequest = {
  clientKind: OrgPendingInteractionsScopeClient['kind'] | 'unknown';
  actor: string;
  subjectScope: string;
  orgId: string | null | undefined;
};

/** The single admission predicate for exchanging into the MCP pending-interactions scope. */
export function mcpPendingInteractionsExchangeAllowed({
  clientKind,
  actor,
  subjectScope,
  orgId,
}: McpPendingInteractionsExchangeRequest): boolean {
  return (
    clientKind === 'third_party' &&
    actor === UTS_TOKEN_EXCHANGE_ACTOR &&
    subjectScope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE &&
    orgId !== null &&
    orgId !== undefined
  );
}

/**
 * The single policy for the mobile and MCP organization pending-interactions scopes: their
 * exact scope set, client, audience, redirect URI, organization binding and state rules, or null
 * when the request satisfies every rule the caller supplied.
 */
export function orgPendingInteractionsScopeIssue(
  request: OrgPendingInteractionsScopeRequest
): OrgPendingInteractionsScopeIssue | null {
  const {
    scopes,
    client,
    orgId,
    audiences,
    redirectUri,
    state,
    mobileAudience = KILO_API_AUDIENCE,
    mcpAudience = KILO_MCP_AUDIENCE,
    mcpScopeSetDescription = 'request organization pending interactions separately for one organization',
  } = request;

  if (scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
    if (
      client.kind !== 'third_party' ||
      scopes.length !== 1 ||
      orgId === null ||
      (audiences !== undefined && (audiences.length !== 1 || audiences[0] !== mcpAudience))
    ) {
      return { error: 'invalid_scope', description: mcpScopeSetDescription };
    }
  }

  if (
    scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE) &&
    orgId !== null &&
    orgId !== undefined
  ) {
    if (scopes.length !== 1) {
      return {
        error: 'invalid_scope',
        description: 'this scope requires one selected organization and no other scope',
      };
    }
    if (client.kind !== 'first_party' || client.clientId !== KILO_MOBILE_CLIENT_ID) {
      return {
        error: 'invalid_scope',
        description: 'this scope is only available to the mobile client',
      };
    }
    if (audiences !== undefined && (audiences.length !== 1 || audiences[0] !== mobileAudience)) {
      return {
        error: 'invalid_scope',
        description: 'this scope requires the Kilo API audience',
      };
    }
    if (redirectUri !== undefined && redirectUri !== KILO_MOBILE_REDIRECT_URI) {
      return {
        error: 'invalid_scope',
        description: 'this scope requires the mobile redirect URI',
      };
    }
    if (state !== undefined && !state?.trim()) {
      return {
        error: 'invalid_request',
        description: 'state is required for selected organization authorization',
      };
    }
  }

  return null;
}

const canonicalId = z.uuid().refine(id => id === id.toLowerCase());

/** Canonical five-field pending-interactions grant identity for the mobile client. */
export const MobileOrgPendingInteractionsGrantSchema = z.strictObject({
  subject: SubjectSchema,
  grantId: canonicalId,
  organizationId: canonicalId,
  clientId: z.literal(KILO_MOBILE_CLIENT_ID),
  scope: z.literal(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE),
});

/** Canonical five-field pending-interactions grant identity for an MCP CIMD client. */
export const McpOrgPendingInteractionsGrantSchema = z.strictObject({
  subject: SubjectSchema,
  grantId: canonicalId,
  organizationId: canonicalId,
  clientId: z
    .string()
    .max(2048)
    .refine(isClientIdMetadataDocumentUrl, 'a canonical Client ID Metadata Document URL'),
  scope: z.literal(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE),
});

export const OrgPendingInteractionsGrantSchema = z.discriminatedUnion('scope', [
  MobileOrgPendingInteractionsGrantSchema,
  McpOrgPendingInteractionsGrantSchema,
]);

export type OrgPendingInteractionsGrant = z.infer<typeof OrgPendingInteractionsGrantSchema>;

type CallerClaims = Pick<
  UtsAccessTokenClaims,
  'scope' | 'sub' | 'sid' | 'org' | 'client_id' | 'act' | 'req'
> & {
  bot_user?: unknown;
};

export function orgPendingInteractionsGrant(
  claims: CallerClaims
): OrgPendingInteractionsGrant | null {
  if (claims.bot_user !== undefined) return null;
  const { scope, client_id: clientId, act, req } = claims;
  let schema:
    | typeof MobileOrgPendingInteractionsGrantSchema
    | typeof McpOrgPendingInteractionsGrantSchema;
  switch (scope) {
    case KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE:
      if (clientId !== KILO_MOBILE_CLIENT_ID || act !== undefined || req !== undefined) return null;
      schema = MobileOrgPendingInteractionsGrantSchema;
      break;
    case KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE: {
      if (
        act?.sub !== UTS_TOKEN_EXCHANGE_ACTOR ||
        act.client_id !== undefined ||
        act.act !== undefined ||
        req !== UTS_TOKEN_EXCHANGE_ACTOR
      )
        return null;
      schema = McpOrgPendingInteractionsGrantSchema;
      break;
    }
    default:
      return null;
  }
  const identity = schema.safeParse({
    subject: claims.sub,
    grantId: claims.sid,
    organizationId: claims.org,
    clientId,
    scope,
  });
  return identity.success ? identity.data : null;
}
