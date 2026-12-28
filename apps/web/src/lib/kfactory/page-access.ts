import 'server-only';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { kfactoryPageSelection, resolveKFactoryWorkspaceAccess } from './workspace';

export type KFactoryPageAccess =
  | { status: 'allowed'; ownerId: string; actorUserId: string }
  | { status: 'unavailable' }
  | { status: 'not_found' };

export async function resolveKFactoryPageAccess(input: {
  kind: 'personal' | 'organization';
  organizationId?: string;
  callbackPath: string;
  requestHeaders?: Headers;
}): Promise<KFactoryPageAccess> {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  if (auth.authFailedResponse?.status === 401) {
    redirect(`/users/sign_in?callbackPath=${input.callbackPath}`);
  }
  if (!auth.user) return { status: 'not_found' };

  const requestHeaders = input.requestHeaders ?? (await headers());
  const selection = kfactoryPageSelection({
    kind: input.kind,
    ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
    requestHeaders,
  });
  if (selection === null) return { status: 'not_found' };

  const resolution = await resolveKFactoryWorkspaceAccess(auth, selection, { browserOnly: true });
  if (resolution.status === 'denied') return { status: 'not_found' };
  if (resolution.status === 'unavailable') return { status: 'unavailable' };
  return {
    status: 'allowed',
    ownerId: resolution.workspace.ownerId,
    actorUserId: resolution.actorUserId,
  };
}
