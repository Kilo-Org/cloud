import 'server-only';

import type { User } from '@kilocode/db/schema';
import {
  createControlTokenForRequest,
  createVerifiedBrowserReadControlToken,
  type VerifiedBrowserReadContext,
} from '@/lib/auth/resource-delegation';

export type CloudAgentControlTokenOptions = {
  organizationId?: string;
  tokenSource?: string;
};

async function mintControlToken(
  user: User,
  headers: Headers | undefined,
  organizationId: string | undefined,
  tokenSource: string
): Promise<string> {
  const { token } = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers,
    ...(organizationId ? { organizationId } : {}),
    tokenSource,
  });
  return token;
}

// createTRPCContext supplies a new Headers object per request. Weak keys keep
// this memo within that request, including concurrent members of a tRPC batch.
const tokensByRequest = new WeakMap<Headers, WeakMap<User, Map<string, Promise<string>>>>();

/**
 * The control token for a personal read-only Worker call: minted from the request's verified
 * browser session when eligible, otherwise the fresh per-request token.
 */
export async function createCloudAgentPersonalReadToken(
  ctx: VerifiedBrowserReadContext
): Promise<string> {
  return (
    (await createVerifiedBrowserReadControlToken(ctx)) ??
    createCloudAgentControlToken(ctx.user, ctx.headersList)
  );
}

export function createCloudAgentControlToken(
  user: User,
  headers?: Headers,
  options?: CloudAgentControlTokenOptions
): Promise<string> {
  const tokenSource = options?.tokenSource ?? 'cloud-agent';
  const organizationId = options?.organizationId || undefined;
  if (!headers) return mintControlToken(user, headers, organizationId, tokenSource);
  let users = tokensByRequest.get(headers);
  if (!users) {
    users = new WeakMap();
    tokensByRequest.set(headers, users);
  }
  let tokens = users.get(user);
  if (!tokens) {
    tokens = new Map();
    users.set(user, tokens);
  }
  const key = `${tokenSource.length}:${tokenSource}:${organizationId?.toLowerCase() ?? ''}`;
  const cached = tokens.get(key);
  if (cached) return cached;
  const requestTokens = tokens;
  const pending = mintControlToken(user, headers, organizationId, tokenSource).catch(error => {
    if (requestTokens.get(key) === pending) requestTokens.delete(key);
    throw error;
  });
  tokens.set(key, pending);
  return pending;
}
