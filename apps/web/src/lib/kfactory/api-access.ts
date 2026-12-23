import 'server-only';

import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { kfactoryEnabled, getKFactoryAccess } from './runtime';

const PERSONAL_SESSION_CREDENTIALS = new Set(['session', 'uts_session']);
const NO_STORE = 'private, no-store';

export type KFactoryApiCredential = 'browser' | 'bearer';

export type KFactoryApiAdmission =
  | { allowed: true; ownerId: string; credential: KFactoryApiCredential }
  | { allowed: false; response: Response };

function refusal(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': NO_STORE } });
}

export function isPersonalKFactoryCredential(auth: GetAuthResponse): boolean {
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

export async function admitKFactoryApiRequest(request: Request): Promise<KFactoryApiAdmission> {
  if (!kfactoryEnabled()) return { allowed: false, response: refusal(404) };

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
  if (!isPersonalKFactoryCredential(auth)) {
    return { allowed: false, response: refusal(404) };
  }

  const access = await getKFactoryAccess(auth.user.id);
  if (access === 'allowed') {
    return {
      allowed: true,
      ownerId: auth.user.id,
      credential: PERSONAL_SESSION_CREDENTIALS.has(auth.credential ?? '') ? 'browser' : 'bearer',
    };
  }
  return { allowed: false, response: refusal(access === 'denied' ? 404 : 503) };
}
