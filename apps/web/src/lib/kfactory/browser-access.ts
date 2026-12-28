import 'server-only';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import type { BrowserSsoContext } from '@kilocode/app-shared/organizations/sso-policy';
import {
  resolveKFactoryBrowserCredentialWorkspace,
  type KFactoryWorkspaceSelection,
} from './workspace';

export async function getKFactoryBrowserAccess(
  userId: string,
  credential: PrivilegedCredentialKind | undefined,
  selection: KFactoryWorkspaceSelection = { kind: 'personal' },
  options: { browserSso?: BrowserSsoContext } = {}
) {
  if (!isBrowserSessionCredential(credential)) return 'denied';
  return resolveKFactoryBrowserCredentialWorkspace(userId, credential, selection, options);
}
