import 'server-only';

import { eq } from 'drizzle-orm';
import {
  type CloudAgentSessionId,
  type CloudSessionSnapshotPage,
  type ProcessedMessage,
} from '@kilocode/cloud-agent-sdk';
import { cloudSessionMessagesPageSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

/**
 * The Cloud Agent Session DO keeps the transcript the customer actually sees:
 * the live runtime writes it there, and a v1 session hydrates it from Session
 * Ingest on first read. Session Ingest and Session Sync are mirrors, and an old
 * session can be missing from both while its DO history is intact. Admin traces
 * read the DO as a fallback so they never claim a session is empty when the
 * Cloud Agent UI shows messages.
 *
 * Only `workspace_` ids reach the page procedure; legacy `agent_` ids keep using
 * the ingest path. Reads use preview tool bodies and are page-capped; a longer
 * history is refused rather than shown truncated.
 */
const HISTORY_MAX_PAGES = 20;
const HISTORY_PAGE_LIMIT = 100;

export type CloudAgentSessionHistory = {
  messages: ProcessedMessage[];
  /** Items the worker filtered out; never a silently shortened transcript. */
  omittedItemCount: number;
};

export async function fetchCloudAgentSessionHistory(input: {
  ownerUserId: string;
  organizationId: string | null;
  cloudAgentSessionId: string | null;
  kiloSessionId: string;
}): Promise<CloudAgentSessionHistory | null> {
  const cloudAgentSessionId = input.cloudAgentSessionId;
  if (!cloudAgentSessionId?.startsWith('workspace_')) return null;

  const [owner] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, input.ownerUserId))
    .limit(1);
  if (!owner) return null;

  const token = await generateApiToken(
    owner,
    {
      tokenSource: 'cloud-agent',
      ...(input.organizationId === null ? {} : { organizationId: input.organizationId }),
    },
    { expiresIn: TOKEN_EXPIRY.fiveMinutes }
  );
  const client = createCloudAgentNextClient(token);
  const sessionId = cloudAgentSessionId as CloudAgentSessionId;

  // The worker returns the newest page first; older pages follow its cursor.
  const pages: ProcessedMessage[][] = [];
  let omittedItemCount = 0;
  let cursor: string | undefined;
  let complete = false;
  for (let pageIndex = 0; pageIndex < HISTORY_MAX_PAGES; pageIndex += 1) {
    const wirePage = await client.getSessionMessagesPage(
      {
        sessionId,
        kiloSessionId: input.kiloSessionId,
        limit: HISTORY_PAGE_LIMIT,
        toolDisplay: 'preview',
        ...(cursor === undefined ? {} : { cursor }),
      },
      input.organizationId ?? undefined
    );
    if (wirePage === null) return null;
    let page: CloudSessionSnapshotPage;
    try {
      const parsed = cloudSessionMessagesPageSchema.safeParse(wirePage);
      if (!parsed.success || parsed.data === null)
        throw new Error('Unreadable Cloud Agent session history page');
      page = parsed.data;
    } catch {
      throw new Error('Unreadable Cloud Agent session history page');
    }
    pages.push(page.messages);
    omittedItemCount += page.omittedItemCount;
    if (page.nextCursor === null) {
      complete = true;
      break;
    }
    cursor = page.nextCursor;
  }
  if (!complete) throw new Error('Cloud Agent session history exceeds the admin read cap');

  // The worker returns pages newest-first, but each page's rows oldest-first.
  // The admin thread renders oldest-first, so only the pages are reversed.
  return { messages: pages.reverse().flat(), omittedItemCount };
}
