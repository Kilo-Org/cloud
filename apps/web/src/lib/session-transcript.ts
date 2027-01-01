import 'server-only';

import {
  fetchNativeSnapshot,
  projectNativeSnapshot,
  type NativeSnapshotProjection,
} from '@kilocode/cloud-agent-sdk/native-sync-snapshot';
import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { isServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  createSessionTranscriptClaims,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  signSessionTranscriptToken,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { z } from 'zod';
import {
  fetchSessionMessagesPage,
  fetchSessionSnapshot,
  type SessionMessage,
  type SessionSnapshot,
} from '@/lib/session-ingest-client';
import { fetchCloudAgentSessionHistory } from '@/lib/cloud-agent-session-history';
import { sortSessionMessagesForDisplay } from '@/lib/cloud-agent-next/message-ordering';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readJsonWithinBudget,
  ServiceFetchTimeoutError,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import { pauseBeforeReplay, readPageWithRetry } from '@/lib/control-plane-page-retry';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';

type TranscriptSession = {
  sessionId: string;
  userId: string;
  organizationId: string | null;
  version: number;
};

/**
 * A transcript read from one of its two mirrors. `null` is a tombstone
 * (deleted in Session Sync); `missing` means this mirror has no record, which
 * does not prove the session is gone, so the caller may read another source.
 */
export type SessionTranscript =
  | {
      source: 'sync';
      messages: NativeSnapshotProjection['messages'];
      incompleteMessageCount: number;
    }
  | { source: 'ingest'; messages: SessionSnapshot['messages'] }
  | { source: 'missing' };

const syncErrorSchema = z.object({ error: z.object({ code: z.string() }) });

/**
 * Whether a failed sync read was the deadline abort itself rather than an
 * upstream outcome that was already recorded when a sibling read held the
 * snapshot open until the deadline. Coded sync errors keep their identity, so
 * `session_deleted` still answers its tombstone and other codes are not
 * misreported as timeouts.
 */
function isDeadlineAbortError(error: unknown, deadlineError: ServiceFetchTimeoutError): boolean {
  if (error === deadlineError || isServiceFetchTimeoutError(error)) return true;
  if (typeof error !== 'object' || error === null) return false;
  if ('name' in error && error.name === 'AbortError') return true;
  if (
    'cause' in error &&
    typeof error.cause === 'object' &&
    error.cause !== null &&
    'name' in error.cause &&
    error.cause.name === 'AbortError'
  ) {
    return true;
  }
  if ('code' in error && error.code !== undefined) return false;
  return 'message' in error && error.message === 'Native snapshot read canceled';
}

async function fetchSyncedTranscript({ sessionId, userId, organizationId }: TranscriptSession) {
  const deadlineController = new AbortController();
  const deadlineError = new ServiceFetchTimeoutError(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const deadlineAt = performance.now() + CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const deadlineSignal = deadlineController.signal;
  const timer = setTimeout(
    () => deadlineController.abort(deadlineError),
    CONTROL_PLANE_UPSTREAM_BUDGET_MS
  );
  const remainingBudgetMs = () => Math.max(0, deadlineAt - performance.now());

  try {
    const signingKey = new TextEncoder().encode(
      await untilAborted(readNextAuthSecret(), deadlineSignal)
    );
    const environment = process.env.VERCEL_TARGET_ENV ?? process.env.NODE_ENV;

    async function request(path: string, init?: RequestInit) {
      const signal = init?.signal ? AbortSignal.any([deadlineSignal, init.signal]) : deadlineSignal;
      signal.throwIfAborted();
      const now = Math.floor(Date.now() / 1000);
      const token = await signSessionTranscriptToken(
        createSessionTranscriptClaims({
          userId,
          sessionId,
          organizationId,
          environment,
          now,
        }),
        signingKey
      );
      signal.throwIfAborted();
      const response = await untilAborted(
        fetch(new URL(path, SESSION_SYNC_WORKER_URL), {
          ...init,
          cache: 'no-store',
          redirect: 'error',
          headers: { Authorization: `${SESSION_TRANSCRIPT_TOKEN_SCHEME} ${token}` },
          signal,
        }),
        signal
      );
      if (!response.ok) {
        let body: unknown;
        try {
          body = await readJsonWithinBudget(
            response,
            remainingBudgetMs(),
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            signal
          );
        } catch (error) {
          if (isServiceFetchTimeoutError(error) || signal.aborted) throw error;
          body = null;
        }
        const parsed = syncErrorSchema.safeParse(body);
        throw Object.assign(new Error(`Session sync transcript read failed (${response.status})`), {
          code: parsed.success ? parsed.data.error.code : undefined,
        });
      }
      return { response, signal };
    }

    return await fetchNativeSnapshot(
      async <T>(path: string, init?: RequestInit, advertisedBytes?: number): Promise<T> => {
        const { response, signal } = await request(path, init);
        if (advertisedBytes !== undefined) {
          if (!response.body) {
            throw Object.assign(new Error('Session sync entity blob is missing a response body'), {
              code: 'blob_hash_mismatch',
            });
          }
          const result = await readBoundedBody(response.body, advertisedBytes, {
            signal,
            deadlineMs: remainingBudgetMs(),
          });
          if (!result.ok) {
            if (result.reason === 'too_large') {
              throw Object.assign(
                new Error('Session sync entity blob exceeds its advertised size'),
                { code: 'blob_hash_mismatch' }
              );
            }
            if (result.reason === 'aborted' || result.reason === 'timeout') {
              throw signal.reason instanceof Error ? signal.reason : deadlineError;
            }
            throw new Error('Session sync entity blob read failed');
          }
          if (result.bytes.byteLength !== advertisedBytes) {
            throw Object.assign(
              new Error('Session sync entity blob does not match its advertised size'),
              { code: 'blob_hash_mismatch' }
            );
          }
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)) as T;
        }
        return readJsonWithinBudget<T>(
          response,
          remainingBudgetMs(),
          CONTROL_PLANE_UPSTREAM_BUDGET_MS,
          signal
        );
      },
      sessionId,
      deadlineSignal,
      async (path, size, init) => {
        const { response, signal } = await request(path, init);
        if (!response.body) {
          throw new Error('Session sync attachment is missing a response body');
        }
        const result = await readBoundedBody(response.body, size, { signal });
        if (!result.ok) {
          if (result.reason === 'too_large') {
            throw new Error('Session sync attachment exceeds its advertised size');
          }
          if (result.reason === 'aborted' || result.reason === 'timeout') {
            throw signal.reason instanceof Error ? signal.reason : deadlineError;
          }
          throw new Error('Session sync attachment read failed');
        }
        return result.bytes.slice().buffer;
      }
    );
  } catch (error) {
    if (deadlineSignal.aborted && isDeadlineAbortError(error, deadlineError)) {
      throw deadlineError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSessionTranscript(
  session: TranscriptSession
): Promise<SessionTranscript | null> {
  if (session.version === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2 && SESSION_SYNC_WORKER_URL) {
    try {
      const snapshot = await fetchSyncedTranscript(session);
      if (!snapshot.session) return { source: 'missing' as const };
      const { messages, incompleteMessageIDs } = projectNativeSnapshot(snapshot);
      return {
        source: 'sync' as const,
        messages,
        incompleteMessageCount: incompleteMessageIDs.length,
      };
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'session_deleted') return null;
      if (code !== 'session_not_found') throw error;
    }
  }

  const snapshot = await fetchSessionSnapshot(session.sessionId, session.userId);
  return snapshot
    ? { source: 'ingest' as const, messages: snapshot.messages }
    : { source: 'missing' as const };
}

export type SessionTranscriptReadFailure = {
  source: 'transcript' | 'cloud-agent' | 'ingest-history';
  error: unknown;
};

export type SessionTranscriptRead = {
  /** Display messages in conversation order. Empty only when no mirror has messages. */
  messages: SessionMessage[];
  /**
   * Missing-content count to show. When a mirror returns messages, that mirror's
   * count; otherwise the largest count any mirror reported. 0 when none.
   */
  incompleteMessageCount: number;
  /** Which mirror answered; `empty` when no readable mirror had messages. */
  source: 'sync' | 'ingest' | 'cloud-agent' | 'ingest-history' | 'empty';
  /** Mirrors that did not answer, in read order. A later mirror may still serve the rows. */
  failures: SessionTranscriptReadFailure[];
};

/**
 * Read the messages a transcript viewer should show, tolerating a mirror gap.
 *
 * A Session Sync entity or a Session Ingest export that has no messages is not
 * proof of an empty session: the export can be empty while the native messages
 * are materialized, and a hosted workspace keeps them in its Cloud Agent DO.
 * Both the admin trace and the Code Review terminal therefore fall back to the
 * Cloud Agent DO (`workspace_` sessions) and then the bounded paged Session
 * Ingest history the web transcript uses. An answer that reports omitted content
 * without messages keeps its count and does not end the chain, because another
 * mirror can still hold the rows; if no mirror returns messages, the largest
 * count seen is returned. `null` is a Session Sync tombstone and stays
 * empty: a deleted session is never resurrected from another mirror.
 */
export async function readSessionTranscriptForDisplay(
  session: TranscriptSession & { cloudAgentSessionId: string | null }
): Promise<SessionTranscriptRead> {
  const failures: SessionTranscriptReadFailure[] = [];
  let transcript: SessionTranscript | null | undefined;
  try {
    transcript = await fetchSessionTranscript(session);
  } catch (error) {
    failures.push({ source: 'transcript', error });
  }

  if (transcript === null) {
    return { messages: [], incompleteMessageCount: 0, source: 'empty', failures };
  }

  let incompleteMessageCount =
    transcript?.source === 'sync' ? transcript.incompleteMessageCount : 0;

  if (
    transcript !== undefined &&
    transcript.source !== 'missing' &&
    transcript.messages.length > 0
  ) {
    return {
      messages:
        transcript.source === 'ingest'
          ? sortSessionMessagesForDisplay(transcript.messages)
          : transcript.messages,
      incompleteMessageCount,
      source: transcript.source,
      failures,
    };
  }

  const workspaceSessionId = session.cloudAgentSessionId;
  if (workspaceSessionId && isControlPlaneSessionId(workspaceSessionId)) {
    try {
      const history = await fetchCloudAgentSessionHistory({
        ownerUserId: session.userId,
        organizationId: session.organizationId,
        cloudAgentSessionId: workspaceSessionId,
        kiloSessionId: session.sessionId,
      });
      if (history && history.messages.length > 0) {
        return {
          // The control-plane page carries the same `{ info, parts }` rows as the
          // ingest snapshot; its SDK types are narrower than the loose wire shape.
          messages: history.messages as unknown as SessionMessage[],
          incompleteMessageCount: history.omittedItemCount,
          source: 'cloud-agent',
          failures,
        };
      }
      incompleteMessageCount = Math.max(incompleteMessageCount, history?.omittedItemCount ?? 0);
    } catch (error) {
      failures.push({ source: 'cloud-agent', error });
    }
  }

  try {
    const history = await fetchSessionIngestHistory(session.sessionId, session.userId);
    if (history && history.messages.length > 0) {
      return {
        messages: sortSessionMessagesForDisplay(history.messages),
        incompleteMessageCount: history.omittedItemCount,
        source: 'ingest-history',
        failures,
      };
    }
    incompleteMessageCount = Math.max(incompleteMessageCount, history?.omittedItemCount ?? 0);
  } catch (error) {
    failures.push({ source: 'ingest-history', error });
  }

  return {
    messages: [],
    incompleteMessageCount,
    source: 'empty',
    failures,
  };
}

const INGEST_HISTORY_MAX_PAGES = 20;
const INGEST_HISTORY_PAGE_LIMIT = 100;
/** A typed retryable page refusal names an over-budget DO read; halve toward this floor. */
const INGEST_HISTORY_MIN_PAGE_LIMIT = 10;

export type SessionIngestHistory = {
  messages: SessionMessage[];
  omittedItemCount: number;
};

/**
 * Read the bounded paged Session Ingest history the web and mobile transcripts
 * use. The admin trace's export snapshot is unbounded and can fail or return
 * no rows for a session this read still serves, so it is the fallback.
 * Pages are newest-first and rows inside a page are oldest-first.
 */
export async function fetchSessionIngestHistory(
  sessionId: string,
  userId: string
): Promise<SessionIngestHistory | null> {
  const pages: SessionMessage[][] = [];
  let omittedItemCount = 0;
  let before: string | undefined;
  let complete = false;
  let pageLimit = INGEST_HISTORY_PAGE_LIMIT;
  const deadlineAt = Date.now() + CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  for (let pageIndex = 0; pageIndex < INGEST_HISTORY_MAX_PAGES; pageIndex += 1) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('Session Ingest history exceeded the admin read budget');
    let pageReads = 0;
    const readPage = (limit: number) => {
      pageReads += 1;
      return fetchSessionMessagesPage(sessionId, userId, {
        limit,
        budgetMs: Math.max(0, deadlineAt - Date.now()),
        ...(before === undefined ? {} : { before }),
      });
    };
    let result = await readPageWithRetry(() => readPage(pageLimit), deadlineAt, 'session-ingest');
    // A typed retryable answer is the worker's own single-observation refusal,
    // not a verdict on the stored page; replay it once while the deadline holds.
    // The page read ran over the DO's budget, so a smaller page is the retry
    // that can actually succeed. One page gets one replay: when the thrown read
    // already used it, this answer must not buy a third read.
    if (
      result?.history != null &&
      'kind' in result.history &&
      result.history.kind === 'retryable_failure' &&
      pageReads === 1 &&
      (await pauseBeforeReplay(deadlineAt))
    ) {
      pageLimit = Math.max(INGEST_HISTORY_MIN_PAGE_LIMIT, Math.floor(pageLimit / 2));
      result = await readPage(pageLimit);
    }
    if (result === null || result.history === null) {
      if (pageIndex === 0) return null;
      throw new Error('Session Ingest history disappeared mid-read');
    }
    if ('kind' in result.history) {
      throw new Error(`Session Ingest history read failed: ${result.history.kind}`);
    }
    pages.push(result.history.messages);
    omittedItemCount += result.history.omittedItemCount;
    if (result.history.nextCursor === null) {
      complete = true;
      break;
    }
    before = result.history.nextCursor;
  }
  if (!complete) throw new Error('Session Ingest history exceeds the admin read cap');
  return { messages: pages.reverse().flat(), omittedItemCount };
}
