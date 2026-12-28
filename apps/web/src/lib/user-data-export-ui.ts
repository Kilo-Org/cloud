import 'server-only';

import { isReleaseToggleEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';

export async function isCloudDataExportUIEnabled(userId: string): Promise<boolean> {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId || normalizedUserId.includes('@')) return false;

  return isReleaseToggleEnabled('cloud-data-export-ui', normalizedUserId);
}
