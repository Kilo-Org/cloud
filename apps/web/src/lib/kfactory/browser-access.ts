import 'server-only';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  resolveKFactoryBrowserCredentialWorkspace,
  type KFactoryWorkspaceSelection,
} from './workspace';

export async function getKFactoryBrowserAccess(
  userId: string,
  credential: PrivilegedCredentialKind | undefined,
  selection: KFactoryWorkspaceSelection = { kind: 'personal' }
) {
  if (!isBrowserSessionCredential(credential)) return 'denied';
  return resolveKFactoryBrowserCredentialWorkspace(userId, credential, selection);
}
