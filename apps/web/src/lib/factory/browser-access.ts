import 'server-only';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { getFactoryAccess } from './runtime';

export async function getFactoryBrowserAccess(
  userId: string,
  credential: PrivilegedCredentialKind | undefined
) {
  if (!isBrowserSessionCredential(credential)) return 'denied';
  return getFactoryAccess(userId);
}
