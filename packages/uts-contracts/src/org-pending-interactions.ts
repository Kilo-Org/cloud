import { z } from 'zod';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';
import type { UtsAccessTokenClaims } from './token';

export type OrgPendingInteractionsScope =
  | typeof KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

const canonicalId = z.uuid().refine(id => id === id.toLowerCase());
const grantIdentity = z.object({
  sub: z.string().min(1).max(255),
  sid: canonicalId,
  org: canonicalId,
});

type CallerClaims = Pick<
  UtsAccessTokenClaims,
  'scope' | 'sub' | 'sid' | 'org' | 'client_id' | 'act' | 'req'
> & {
  bot_user?: unknown;
};

export type OrgPendingInteractionsGrant = {
  subject: string;
  grantId: string;
  organizationId: string;
  clientId: string;
  scope: OrgPendingInteractionsScope;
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
    case KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE: {
      if (
        act?.sub !== UTS_TOKEN_EXCHANGE_ACTOR ||
        act.client_id !== undefined ||
        act.act !== undefined ||
        req !== UTS_TOKEN_EXCHANGE_ACTOR
      )
        return null;
      let client: URL;
      try {
        client = new URL(clientId);
      } catch {
        return null;
      }
      if (
        client.protocol !== 'https:' ||
        client.href !== clientId ||
        client.pathname === '/' ||
        client.username !== '' ||
        client.password !== '' ||
        client.search !== '' ||
        client.hash !== ''
      )
        return null;
      break;
    }
    default:
      return null;
  }
  const identity = grantIdentity.safeParse(claims);
  if (!identity.success) return null;
  return {
    subject: identity.data.sub,
    grantId: identity.data.sid,
    organizationId: identity.data.org,
    clientId,
    scope,
  };
}
