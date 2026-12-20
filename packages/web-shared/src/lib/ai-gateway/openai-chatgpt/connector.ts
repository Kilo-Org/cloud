import 'server-only';
import { openai_chatgpt_connections } from '@kilocode/db/schema';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';
import { resolveConnectionConnector } from '@kilocode/web-shared/lib/ai-gateway/connector';
import {
  openAiChatGptOwnerWhere,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnection,
} from './store';

/**
 * Whether the person recorded as an organization's shared-services ChatGPT
 * connection is gone: the account row is missing, the account is soft-deleted
 * or being deleted, or it holds no usable email. The shared-services row is the
 * organization's connection, so a dead connector does not revoke it: the row
 * and its credential stay, and an organization owner or admin reconnects it. A
 * row that records no connector keeps serving.
 */
export async function openAiChatGptConnectorGone(
  stored: Pick<OpenAiChatGptStoredConnection, 'createdBy'>,
  fromDb: typeof db = readDb
): Promise<boolean> {
  const createdBy = stored.createdBy.trim();
  if (!createdBy) return false;
  return (await resolveConnectionConnector(createdBy, fromDb)).kind === 'gone';
}

/**
 * Resolves the shared connection's connector live from the current row, without decrypting its
 * payload, so catalog tagging observes a connector that became gone or usable without a row write.
 * A missing row means the connection was deleted or cascaded away, so it is gone too.
 */
export async function openAiChatGptSharedConnectorGone(
  owner: Extract<OpenAiChatGptOwner, { scope: 'shared_services' }>,
  fromDb: typeof db = readDb
): Promise<boolean> {
  const [row] = await fromDb
    .select({ created_by: openai_chatgpt_connections.created_by })
    .from(openai_chatgpt_connections)
    .where(openAiChatGptOwnerWhere(owner))
    .limit(1);
  if (!row) return true;
  return await openAiChatGptConnectorGone({ createdBy: row.created_by }, fromDb);
}
