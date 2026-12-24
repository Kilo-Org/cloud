import 'server-only';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { getKFactoryAccess } from './runtime';

export async function getKFactoryBrowserAccess(
  userId: string,
  credential: PrivilegedCredentialKind | undefined
) {
  if (!isBrowserSessionCredential(credential)) return 'denied';
  return getKFactoryAccess(userId);
}
