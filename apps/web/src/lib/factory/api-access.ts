import 'server-only';

import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { factoryEnabled, getFactoryAccess } from './runtime';

const PERSONAL_SESSION_CREDENTIALS = new Set(['session', 'uts_session']);
const NO_STORE = 'private, no-store';

export type FactoryApiCredential = 'browser' | 'bearer';

export type FactoryApiAdmission =
  | { allowed: true; ownerId: string; credential: FactoryApiCredential }
  | { allowed: false; response: Response };

function refusal(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': NO_STORE } });
}

export function isPersonalFactoryCredential(auth: GetAuthResponse): boolean {
  if (!auth.user || !auth.credential) return false;
  if (auth.cloudAgentAuthority !== undefined) return false;
  if (auth.cloudAgentRuntimeProxied) return false;
  if (auth.internalApiUse) return false;
  if (auth.botId !== undefined) return false;
  if (auth.organizationId !== undefined) return false;
  if (auth.signedOrganizationId !== undefined) return false;
  if (auth.tokenSource !== undefined) return false;
  if (PERSONAL_SESSION_CREDENTIALS.has(auth.credential)) return true;
  if (auth.credential !== 'human_bearer') return false;
  // A verified active device session separates personal logins from unmarked legacy workload keys.
  return auth.deviceSessionId !== undefined;
}

export async function admitFactoryApiRequest(request: Request): Promise<FactoryApiAdmission> {
  if (!factoryEnabled()) return { allowed: false, response: refusal(404) };

  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    requestPathname: new URL(request.url).pathname,
    requestMethod: request.method,
  });
  if (auth.authFailedResponse) {
    auth.authFailedResponse.headers.set('Cache-Control', NO_STORE);
    return { allowed: false, response: auth.authFailedResponse };
  }
  if (!isPersonalFactoryCredential(auth)) {
    return { allowed: false, response: refusal(404) };
  }

  const access = await getFactoryAccess(auth.user.id);
  if (access === 'allowed') {
    return {
      allowed: true,
      ownerId: auth.user.id,
      credential: PERSONAL_SESSION_CREDENTIALS.has(auth.credential ?? '') ? 'browser' : 'bearer',
    };
  }
  return { allowed: false, response: refusal(access === 'denied' ? 404 : 503) };
}
