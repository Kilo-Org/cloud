import 'server-only';

import { z } from 'zod';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { after } from 'next/server';
import { captureException } from '@sentry/nextjs';
import pLimit from 'p-limit';
import {
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
} from '@kilocode/sts-contracts';
import { sessionRenameNotifyPath } from '@kilocode/session-ingest-contracts';
import { withinBudget } from '@/lib/bounded-service-fetch';
import {
  assertSessionIngestWebDestination,
  sessionIngestWebRequest,
  sessionIngestWebRequestWithUserBearer,
} from '@/lib/session-ingest-web-request';
import type { SessionIngestUserCredential } from '@/lib/auth/interactive-session-ingest';

/** The notify's whole wait: a cold STS mint and the request it precedes share it. */
const NOTIFY_TIMEOUT_MS = 30_000;

const RenameNotifyResponseSchema = z.object({
  delivered: z.boolean(),
});

async function notifyWorkspaceUpdates({
  userId,
  organizationId,
  worktreeIds,
}: {
  userId: string;
  organizationId: string | null;
  worktreeIds: readonly string[];
}): Promise<void> {
  let status: number | undefined;
  try {
    if (!SESSION_INGEST_WORKER_URL) {
      assertSessionIngestWebDestination();
      return;
    }
    const signal = AbortSignal.timeout(NOTIFY_TIMEOUT_MS);
    const { url, init } = await withinBudget(
      sessionIngestWebRequest(
        '/api/workspaces/notify',
        userId,
        STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY
      ),
      NOTIFY_TIMEOUT_MS
    );
    const response = await fetch(url, {
      ...init,
      method: 'POST',
      headers: { ...init.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId, worktreeIds }),
      signal,
    });
    if (response.ok) return;
    status = response.status;
    throw new Error(`Workspace notification failed: ${status}`);
  } catch (error) {
    console.warn({ event: 'workspace_update_notify_failed', status });
    captureException(error, { tags: { source: 'workspace-update-notification' } });
  }
}

export function queueWorkspaceUpdates(
  scope: { userId: string; organizationId: string | null },
  worktreeIds: readonly string[]
): void {
  after(async () => {
    const limit = pLimit(4);
    const ids = [...new Set(worktreeIds)];
    const batches: string[][] = [];
    for (let offset = 0; offset < ids.length; offset += 200)
      batches.push(ids.slice(offset, offset + 200));
    await Promise.all(
      batches.map(worktreeIds => limit(() => notifyWorkspaceUpdates({ ...scope, worktreeIds })))
    );
  });
}

type NotifyCliSessionRenamedInput = {
  sessionId: string;
  title: string;
  /** The tenant the rename committed under; null means the caller's personal session. */
  organizationId: string | null;
  credential: SessionIngestUserCredential;
};

/**
 * Best-effort notify to the session-ingest worker that a CLI session was renamed
 * on the web. The worker relays `session.renamed` to the owning CLI connection.
 *
 * A user ID selects the existing workload sender (legacy user assertion, or its
 * route-scoped STS service bearer). A minted browser bearer is sent alone, to the
 * registered Session Ingest origin only.
 *
 * Callers must treat failure as non-fatal — the DB rename is the source of truth.
 * Callers own Sentry reporting; this helper only throws.
 */
export async function notifyCliSessionRenamed({
  sessionId,
  title,
  organizationId,
  credential,
}: NotifyCliSessionRenamedInput): Promise<{ delivered: boolean }> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const path = sessionRenameNotifyPath(sessionId);
  // One deadline for the credential and the notify: a cold mint must not add
  // its own wait to the request's, and a mint that never settles fails this
  // best-effort notify inside it instead of holding the caller open.
  const signal = AbortSignal.timeout(NOTIFY_TIMEOUT_MS);
  // The scoped arm carries both proofs: the UTS browser bearer as the user, and the route's STS
  // service bearer as the Web workload. The legacy arm keeps its existing single credential.
  const { url, init } = await withinBudget(
    typeof credential === 'string'
      ? sessionIngestWebRequest(path, credential, STS_SESSION_INGEST_SESSION_RENAME_NOTIFY)
      : sessionIngestWebRequestWithUserBearer(
          path,
          credential.token,
          STS_SESSION_INGEST_SESSION_RENAME_NOTIFY
        ),
    NOTIFY_TIMEOUT_MS
  );

  const response = await fetch(url, {
    ...init,
    method: 'POST',
    headers: {
      ...init.headers,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title, organization_id: organizationId }),
    signal,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(
      `Session ingest rename-notify failed: ${response.status} ${response.statusText}${errorText ? ` - ${errorText}` : ''}`
    );
  }

  const body = RenameNotifyResponseSchema.parse(await response.json());
  return { delivered: body.delivered };
}
