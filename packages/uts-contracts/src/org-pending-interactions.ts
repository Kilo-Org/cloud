import { z } from 'zod';
import { KILO_MOBILE_CLIENT_ID, isClientIdMetadataDocumentUrl } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import { SubjectSchema } from './subjects';
import type { UtsAccessTokenClaims } from './token';

export type OrgPendingInteractionsScope =
  | typeof KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

export type McpOrgPendingInteractionsExchangeInput = {
  actor: string;
  clientKind: string;
  subjectScope: string;
  orgId: string | null | undefined;
};

/**
 * Whether an MCP broker token exchange may mint a pending-interactions token: the canonical broker
 * actor and third-party client kind, the MCP pending-interactions subject scope, and an
 * organization-bound subject.
 */
export function admitsMcpOrgPendingInteractionsExchange(
  input: McpOrgPendingInteractionsExchangeInput
): boolean {
  return (
    input.actor === UTS_TOKEN_EXCHANGE_ACTOR &&
    input.clientKind === 'third_party' &&
    input.subjectScope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE &&
    input.orgId !== null &&
    input.orgId !== undefined
  );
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
