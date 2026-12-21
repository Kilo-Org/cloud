import { z } from 'zod';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import { SubjectSchema } from './subjects';
import type { UtsAccessTokenClaims } from './token';

export type OrgPendingInteractionsScope =
  | typeof KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

const canonicalId = z.uuid().refine(id => id === id.toLowerCase());

function isCanonicalMcpClientId(clientId: string): boolean {
  let client: URL;
  try {
    client = new URL(clientId);
  } catch {
    return false;
  }
  return (
    client.protocol === 'https:' &&
    client.href === clientId &&
    client.pathname !== '/' &&
    client.username === '' &&
    client.password === '' &&
    client.search === '' &&
    client.hash === ''
  );
}

const GrantIdentityShape = {
  subject: SubjectSchema,
  grantId: canonicalId,
  organizationId: canonicalId,
};

export const OrgPendingInteractionsMobileGrantSchema = z.strictObject({
  ...GrantIdentityShape,
  clientId: z.literal(KILO_MOBILE_CLIENT_ID),
  scope: z.literal(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE),
});

export const OrgPendingInteractionsMcpGrantSchema = z.strictObject({
  ...GrantIdentityShape,
  clientId: z.string().max(2048).refine(isCanonicalMcpClientId),
  scope: z.literal(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE),
});

export const OrgPendingInteractionsGrantSchema = z.discriminatedUnion('scope', [
  OrgPendingInteractionsMobileGrantSchema,
  OrgPendingInteractionsMcpGrantSchema,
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
  switch (scope) {
    case KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE:
      if (clientId !== KILO_MOBILE_CLIENT_ID || act !== undefined || req !== undefined) return null;
      break;
    case KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE:
      if (
        act?.sub !== UTS_TOKEN_EXCHANGE_ACTOR ||
        act.client_id !== undefined ||
        act.act !== undefined ||
        req !== UTS_TOKEN_EXCHANGE_ACTOR
      )
        return null;
      break;
    default:
      return null;
  }
  const grant = OrgPendingInteractionsGrantSchema.safeParse({
    subject: claims.sub,
    grantId: claims.sid,
    organizationId: claims.org,
    clientId,
    scope,
  });
  return grant.success ? grant.data : null;
}
