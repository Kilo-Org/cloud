import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { Owner } from '@/lib/integrations/core/types';

/**
 * Build the browser URL for a cloud agent session based on the owner type.
 * @param dbSessionId - The database UUID (session_id from cli_sessions table)
 * @param owner - The owner of the installation (user or org)
 */
export function buildSessionUrl(dbSessionId: string, owner: Owner): string {
  const basePath = owner.type === 'org' ? `/organizations/${owner.id}/cloud` : '/cloud';
  return `${APP_URL}${basePath}/chat?sessionId=${dbSessionId}`;
}
