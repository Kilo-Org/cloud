import 'server-only';

import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { factoryEnabled, getFactoryAccess } from './runtime';

const PERSONAL_CREDENTIALS = new Set(['session', 'uts_session', 'human_bearer']);
const NO_STORE = 'private, no-store';

export type FactoryApiAdmission =
  | { allowed: true; ownerId: string }
  | { allowed: false; response: Response };

function refusal(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': NO_STORE } });
}

export function isPersonalFactoryCredential(auth: GetAuthResponse): boolean {
  if (!auth.user || !auth.credential || !PERSONAL_CREDENTIALS.has(auth.credential)) {
    return false;
  }
  if (auth.cloudAgentAuthority !== undefined) return false;
  if (auth.cloudAgentRuntimeProxied) return false;
  if (auth.internalApiUse) return false;
  if (auth.botId !== undefined) return false;
  if (auth.organizationId !== undefined) return false;
  if (auth.signedOrganizationId !== undefined) return false;
  if (auth.scopedUtsBrowserSession === true) return false;
  if (auth.tokenSource !== undefined) return false;
  return true;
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
  if (access === 'allowed') return { allowed: true, ownerId: auth.user.id };
  return { allowed: false, response: refusal(access === 'denied' ? 404 : 503) };
}
