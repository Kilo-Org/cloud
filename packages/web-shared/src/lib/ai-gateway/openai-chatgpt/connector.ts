import 'server-only';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { OpenAiChatGptStoredConnection } from './store';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  writeOpenAiChatGptConnectorCache,
} from './connector-cache';

/**
 * Whether the person recorded as an organization's shared-services ChatGPT
 * connection is gone: the account row is missing or blocked, it holds no
 * usable email, or it no longer holds an effective organization management
 * role (owner or admin, directly or through a live parent organization). The
 * shared-services row is the organization's connection, so a dead connector
 * does not revoke it: the row and its credential stay, and an organization
 * owner or admin reconnects it. A row that records no connector keeps serving.
 */
export async function openAiChatGptConnectorGone(
  stored: Pick<OpenAiChatGptStoredConnection, 'createdBy'>,
  organizationId: string,
  fromDb: typeof db = readDb
): Promise<boolean> {
  const createdBy = stored.createdBy.trim();
  if (!createdBy) return false;

  const isGone = async (): Promise<boolean> => {
    const user = await findUserById(createdBy, fromDb);
    if (!user || isBlockedAccount(user)) return true;
    if (!user.google_user_email?.trim()) return true;
    const memberships = await loadEffectiveMembershipRows(createdBy, organizationId, fromDb);
    return !memberships.some(membership => canManageOrganization(membership.role));
  };

  // A caller reading the primary needs the immediate answer: a just-deleted or
  // just-reconnected account must not be hidden by a cached replica result.
  if (fromDb !== readDb) {
    return isGone();
  }

  const generation = openAiChatGptConnectorCacheGeneration();
  const cached = readOpenAiChatGptConnectorCache(createdBy, organizationId);
  if (cached !== null) return cached;

  const gone = await isGone();
  writeOpenAiChatGptConnectorCache(createdBy, gone, generation, organizationId);
  return gone;
}
