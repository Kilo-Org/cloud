import 'server-only';

import { z } from 'zod';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { STS_SESSION_INGEST_SESSION_RENAME_NOTIFY } from '@kilocode/sts-contracts';
import { sessionIngestWebRequest } from '@/lib/session-ingest-web-request';

const RenameNotifyResponseSchema = z.object({
  delivered: z.boolean(),
});

type NotifyCliSessionRenamedInput = {
  sessionId: string;
  title: string;
  userId: string;
};

/**
 * Best-effort notify to the session-ingest worker that a CLI session was renamed
 * on the web. The worker relays `session.renamed` to the owning CLI connection.
 *
 * Callers must treat failure as non-fatal — the DB rename is the source of truth.
 * Callers own Sentry reporting; this helper only throws.
 */
export async function notifyCliSessionRenamed({
  sessionId,
  title,
  userId,
}: NotifyCliSessionRenamedInput): Promise<{ delivered: boolean }> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { url, init } = await sessionIngestWebRequest(
    `/api/session/${encodeURIComponent(sessionId)}/rename-notify`,
    userId,
    STS_SESSION_INGEST_SESSION_RENAME_NOTIFY
  );

  const response = await fetch(url, {
    ...init,
    method: 'POST',
    headers: {
      ...init.headers,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title }),
    signal: AbortSignal.timeout(30_000),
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
