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
} from './scopes';
import { SubjectSchema } from './subjects';
import type { UtsAccessTokenClaims } from './token';

export type OrgPendingInteractionsScope =
  | typeof KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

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

export type MobileOrgPendingAuthorizationRefusal = {
  error: 'invalid_scope' | 'invalid_request';
  description: string;
};

/** The canonical contract values the mobile org-pending authorization policy checks against. */
export type MobileOrgPendingAuthorizationPolicy = {
  clientId: string;
  scope: string;
  audience: string;
  redirectUri: string;
};

const MOBILE_ORG_PENDING_AUTHORIZATION_POLICY: MobileOrgPendingAuthorizationPolicy = {
  clientId: KILO_MOBILE_CLIENT_ID,
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  audience: KILO_API_AUDIENCE,
  redirectUri: KILO_MOBILE_REDIRECT_URI,
};

/**
 * The mobile org-pending authorization policy: only `kilo-mobile`, first-party, one
 * `KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE` scope for the `kilo-api` audience and the
 * registered callback, with non-blank `state`. Returns null for any other request, and when
 * `state` is omitted by callers that do not receive it. `policy` defaults to the canonical
 * contract values; callers that resolve the contract through a remapped boundary pass the same
 * values they resolved so the policy checks against their view of the contract.
 */
export function mobileOrgPendingAuthorizationRefusal(
  request: {
    orgId?: string | null;
    clientId: string;
    firstParty: boolean;
    scopes: readonly string[];
    audiences: readonly string[];
    redirectUri?: string;
    state?: string | null;
  },
  policy: MobileOrgPendingAuthorizationPolicy = MOBILE_ORG_PENDING_AUTHORIZATION_POLICY
): MobileOrgPendingAuthorizationRefusal | null {
  const { orgId, clientId, firstParty, scopes, audiences, redirectUri, state } = request;
  if (orgId === null || orgId === undefined || !scopes.includes(policy.scope)) {
    return null;
  }
  if (
    clientId !== policy.clientId ||
    !firstParty ||
    scopes.length !== 1 ||
    audiences.length !== 1 ||
    audiences[0] !== policy.audience ||
    (redirectUri !== undefined && redirectUri !== policy.redirectUri)
  ) {
    return {
      error: 'invalid_scope',
      description: 'this scope requires one selected organization and no other scope',
    };
  }
  if (state !== undefined && !state?.trim()) {
    return {
      error: 'invalid_request',
      description: 'state is required for selected organization authorization',
    };
  }
  return null;
}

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
