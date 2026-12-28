import 'server-only';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { OpenAiChatGptStoredConnection } from './store';
import {
  openAiChatGptConnectorCacheGeneration,
  openAiChatGptConnectorCacheKey,
  readOpenAiChatGptConnectorCache,
  writeOpenAiChatGptConnectorCache,
} from './connector-cache';

/**
 * Whether the person recorded as an organization's shared-services ChatGPT
 * connection is gone: the account row is missing, the account is blocked or
 * soft-deleted, it holds no usable email, or, when an organization is given,
 * it no longer holds an effective organization management role there (owner or
 * admin, direct or inherited from a live parent). The shared-services row is
 * the organization's connection, so a dead connector does not revoke it: the
 * row and its credential stay, and an organization owner or admin reconnects
 * it. A row that records no connector keeps serving.
 */
export async function openAiChatGptConnectorGone(
  stored: Pick<OpenAiChatGptStoredConnection, 'createdBy'>,
  fromDb: typeof db = readDb,
  organizationId?: string
): Promise<boolean> {
  const createdBy = stored.createdBy.trim();
  if (!createdBy) return false;

  const cacheKey = openAiChatGptConnectorCacheKey(createdBy, organizationId);
  // A caller reading the primary needs the immediate answer: a just-deleted or
  // just-reconnected account must not be hidden by a cached replica result.
  const cacheable = fromDb === readDb;
  const generation = openAiChatGptConnectorCacheGeneration();
  if (cacheable) {
    const cached = readOpenAiChatGptConnectorCache(cacheKey);
    if (cached !== null) return cached;
  }

  const gone = await isConnectorGone(createdBy, fromDb, organizationId);
  if (cacheable) writeOpenAiChatGptConnectorCache(cacheKey, gone, generation);
  return gone;
}

async function isConnectorGone(
  createdBy: string,
  fromDb: typeof db,
  organizationId?: string
): Promise<boolean> {
  const user = await findUserById(createdBy, fromDb);
  if (!user || isBlockedAccount(user)) return true;
  if (!user.google_user_email?.trim()) return true;
  if (organizationId !== undefined) {
    const memberships = await loadEffectiveMembershipRows(createdBy, organizationId, fromDb);
    return !memberships.some(membership => canManageOrganization(membership.role));
  }
  return false;
}
