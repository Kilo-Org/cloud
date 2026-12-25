import 'server-only';

import { eq } from 'drizzle-orm';
import {
  type CloudAgentSessionId,
  type CloudSessionSnapshotPage,
  type ProcessedMessage,
} from '@kilocode/cloud-agent-sdk';
import { cloudSessionMessagesPageSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import { readPageWithRetry } from '@/lib/control-plane-page-retry';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

/**
 * `workspace_` Cloud Agent sessions serve the web transcript from the Session
 * DO. Admin traces and the Code Review terminal read it when the Session Sync
 * and Session Ingest mirrors have no messages or fail, so a mirror gap is not
 * shown as an empty session.
 *
 * Only `workspace_` ids reach the page procedure; legacy `agent_` ids keep using
 * the ingest path. Reads use preview tool bodies, one whole-call deadline the
 * transport enforces on a stalled attempt, and a page cap; a longer history is
 * refused rather than shown truncated.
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
  if (cloudAgentSessionId == null || !isControlPlaneSessionId(cloudAgentSessionId)) return null;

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
  const deadlineAt = Date.now() + CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  for (let pageIndex = 0; pageIndex < HISTORY_MAX_PAGES; pageIndex += 1) {
    if (Date.now() >= deadlineAt) {
      throw new Error('Cloud Agent session history exceeded the admin read budget');
    }
    const wirePage = await readPageWithRetry(
      () =>
        client.getSessionMessagesPage(
          {
            sessionId,
            kiloSessionId: input.kiloSessionId,
            limit: HISTORY_PAGE_LIMIT,
            toolDisplay: 'preview',
            ...(cursor === undefined ? {} : { cursor }),
          },
          input.organizationId ?? undefined,
          { deadlineAt }
        ),
      deadlineAt,
      'cloud-agent'
    );
    if (wirePage === null) {
      if (pageIndex === 0) return null;
      throw new Error('Cloud Agent session history disappeared mid-read');
    }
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
