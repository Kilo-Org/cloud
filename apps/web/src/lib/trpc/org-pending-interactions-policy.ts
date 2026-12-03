import { decodeJwt } from 'jose';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import {
  KILO_API_UTS_MIXED_SCOPES,
  type KiloApiUtsPolicy,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';

const pendingPath = 'organizations.cloudAgentNext.getPendingInteractions';

export function orgPendingInteractionsUtsPolicy(
  request: Request,
  info: ControlPlaneRequestInfo
): KiloApiUtsPolicy | undefined {
  if (
    process.env.UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT !== 'true' ||
    !info.calls?.some(call => call.path === pendingPath)
  )
    return undefined;

  const authorization = request.headers.get('authorization');
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return undefined;
  const token = extractBearerToken(authorization);
  if (token === null) return undefined;
  let scope: unknown;
  try {
    scope = decodeJwt(token).scope;
  } catch {
    return undefined;
  }
  if (
    scope !== KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE &&
    scope !== KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
  )
    return undefined;

  const url = new URL(request.url);
  if (
    request.method !== 'GET' ||
    info.type !== 'query' ||
    info.calls.length !== 1 ||
    url.pathname !== `/api/trpc/${pendingPath}` ||
    url.searchParams.has('batch')
  )
    return KILO_API_UTS_MIXED_SCOPES;

  return { scope, requiresSession: true, orgPendingInteractions: true };
}
