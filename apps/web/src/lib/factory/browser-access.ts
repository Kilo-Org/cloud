import 'server-only';
import type { PrivilegedCredentialKind } from '@kilocode/web-shared/lib/admin/privileged-access';
import { getFactoryAccess } from './runtime';

export async function getFactoryBrowserAccess(
  userId: string,
  credential: PrivilegedCredentialKind | undefined
) {
  if (credential !== 'session' && credential !== 'uts_session') return 'denied';
  return getFactoryAccess(userId);
}
