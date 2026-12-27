import 'server-only';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { classifyConnectionConnector } from '@kilocode/web-shared/lib/ai-gateway/connector';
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
 * soft-deleted/deleting, it holds no usable email, or when an organization is
 * supplied, it no longer holds an organization management role there (direct
 * or inherited from a live parent organization). The shared-services row is
 * the organization's connection, so a dead connector does not revoke it: the
 * row and its credential stay, and an organization owner or admin reconnects
 * it. A row that records no connector keeps serving.
 */
export async function openAiChatGptConnectorGone(
  stored: Pick<OpenAiChatGptStoredConnection, 'createdBy'>,
  organizationId?: string,
  fromDb: typeof db = readDb
): Promise<boolean> {
  const createdBy = stored.createdBy.trim();
  if (!createdBy) return false;

  // A caller reading the primary needs the immediate answer: a just-blocked,
  // removed, or reconnected account must not be hidden by a cached replica
  // result.
  if (fromDb !== readDb) {
    return await resolveConnectorGone(createdBy, organizationId, fromDb);
  }

  const key = openAiChatGptConnectorCacheKey(createdBy, organizationId);
  const generation = openAiChatGptConnectorCacheGeneration();
  const cached = readOpenAiChatGptConnectorCache(key);
  if (cached !== null) return cached;

  const gone = await resolveConnectorGone(createdBy, organizationId, fromDb);
  writeOpenAiChatGptConnectorCache(key, gone, generation);
  return gone;
}

async function resolveConnectorGone(
  createdBy: string,
  organizationId: string | undefined,
  fromDb: typeof db
): Promise<boolean> {
  const user = await findUserById(createdBy, fromDb);
  if (
    !user ||
    isBlockedAccount(user) ||
    classifyConnectionConnector(createdBy, user).kind === 'gone'
  ) {
    return true;
  }
  if (!organizationId) return false;

  const memberships = await loadEffectiveMembershipRows(createdBy, organizationId, fromDb);
  return !memberships.some(membership => canManageOrganization(membership.role));
}
