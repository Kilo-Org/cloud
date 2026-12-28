import 'server-only';

import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { kfactoryEnabled } from './runtime';
import {
  parseKFactoryOrganizationHeader,
  resolveKFactoryWorkspaceAccess,
  type KFactoryApiCredential,
  type KFactoryWorkspace,
  type KFactoryWorkspaceSelection,
} from './workspace';

const NO_STORE = 'private, no-store';

export type { KFactoryApiCredential };

export type KFactoryApiAdmission =
  | {
      allowed: true;
      actorUserId: string;
      ownerId: string;
      workspace: KFactoryWorkspace;
      credential: KFactoryApiCredential;
    }
  | { allowed: false; response: Response };

function refusal(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': NO_STORE } });
}

export async function admitKFactoryApiRequest(
  request: Request,
  options: { browserOnly?: boolean } = {}
): Promise<KFactoryApiAdmission> {
  if (!kfactoryEnabled()) return { allowed: false, response: refusal(404) };

  const header = parseKFactoryOrganizationHeader(request.headers);
  // The workspace selector must never reach shared auth as implicit organization
  // context: this resolver validates live membership and signed bindings itself.
  const authHeaders = new Headers(request.headers);
  authHeaders.delete(ORGANIZATION_ID_HEADER);
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: authHeaders,
    requestPathname: new URL(request.url).pathname,
    requestMethod: request.method,
    organizationMembership: 'route',
  });
  if (auth.authFailedResponse) {
    auth.authFailedResponse.headers.set('Cache-Control', NO_STORE);
    return { allowed: false, response: auth.authFailedResponse };
  }
  if (header.status === 'invalid') {
    return { allowed: false, response: refusal(404) };
  }

  const selection: KFactoryWorkspaceSelection =
    header.status === 'absent'
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId: header.organizationId };
  const resolution = await resolveKFactoryWorkspaceAccess(auth, selection, options);
  if (resolution.status !== 'allowed') {
    return {
      allowed: false,
      response: refusal(resolution.status === 'denied' ? 404 : 503),
    };
  }

  return {
    allowed: true,
    actorUserId: resolution.actorUserId,
    ownerId: resolution.workspace.ownerId,
    workspace: resolution.workspace,
    credential: resolution.credential,
  };
}
