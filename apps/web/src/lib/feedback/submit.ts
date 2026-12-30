import 'server-only';

import { TRPCError } from '@trpc/server';
import { escapeLiteral } from 'pg';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { FeedbackFor, FeedbackSource } from '@/lib/feedback/enums';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { waitUntil } from '@vercel/functions';
import { FEEDBACK_RATE_LIMIT_WINDOW_MS, FeedbackRateLimitError } from '@/lib/feedback/rate-limit';
import { feedbackPlainTextBlocks } from '@/lib/feedback/slack';
import { parseDbTimestamp } from '@/lib/feedback/timestamps';

/**
 * Shared feedback submission service.
 *
 * Both the `userFeedback.create` tRPC mutation (published in the MCP catalog and
 * reachable via `kilo_call`) and the HTTP `/feedback` endpoint funnel through
 * here so an authenticated agent gets the same storage and the same limit.
 *
 * Authentication is the caller's responsibility: it resolves the authenticated
 * user and passes the user id in. This module never reads auth headers itself.
 *
 * Storage: submissions are written to the existing `user_feedback` PostgreSQL
 * table in `apps/web`. `apps/web` has no Cloudflare D1 or R2 binding, so the
 * "d2" store maps to this table, which is where the repo already keeps
 * user feedback.
 */

export type SubmitUserFeedbackInput = {
  /** Resolved authenticated user id. */
  userId: string;
  feedbackText?: string;
  feedbackFor?: string;
  feedbackBatch?: string;
  source?: string;
  contextJson?: Record<string, unknown>;
};

export type SubmitUserFeedbackResult = {
  id: string;
};

export const MAX_FEEDBACK_TEXT_LENGTH = 50_000;
export const MAX_FEEDBACK_LABEL_LENGTH = 256;
export const MAX_FEEDBACK_CONTEXT_BYTES = 64 * 1024;

/** Refuses an oversized submission here, so every entry point shares one bound. */
function assertFeedbackWithinLimits(input: SubmitUserFeedbackInput, contextBytes: number): void {
  const refuse = (message: string): never => {
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message });
  };
  if ((input.feedbackText?.length ?? 0) > MAX_FEEDBACK_TEXT_LENGTH) {
    refuse(`Feedback text must be at most ${MAX_FEEDBACK_TEXT_LENGTH} characters`);
  }
  for (const label of [input.feedbackFor, input.feedbackBatch, input.source]) {
    if ((label?.length ?? 0) > MAX_FEEDBACK_LABEL_LENGTH) {
      refuse(`Feedback labels must be at most ${MAX_FEEDBACK_LABEL_LENGTH} characters`);
    }
  }
  if (input.contextJson === undefined) return;
  if (contextBytes > MAX_FEEDBACK_CONTEXT_BYTES) {
    refuse(`Feedback context must be at most ${MAX_FEEDBACK_CONTEXT_BYTES} bytes of JSON`);
  }
}

/**
 * Largest submission stored, as serialized UTF-8 bytes. The user data export reads feedback in
 * pages sized from this cap (`services/user-data-export/src/source-adapters.ts`).
 */
export const MAX_FEEDBACK_BYTES = 128 * 1024;

export const FEEDBACK_TOO_LARGE_MESSAGE =
  'Feedback is too large. Shorten the text or the context to less than 128 KB and try again.';

/** Callers map this to their transport error (tRPC `PAYLOAD_TOO_LARGE`, HTTP 413). */
export class FeedbackTooLargeError extends Error {
  constructor() {
    super(FEEDBACK_TOO_LARGE_MESSAGE);
    this.name = 'FeedbackTooLargeError';
  }
}

export function isFeedbackTooLargeError(error: unknown): error is FeedbackTooLargeError {
  return error instanceof FeedbackTooLargeError;
}

/**
 * Advisory-lock namespace for this surface. `cloudAgentNextFeedback.create`
 * uses its own, so the two feedback surfaces keep independent windows.
 */
const RATE_LIMIT_NAMESPACE = 'user_feedback_rate_limit';
const CONTEXT_SIZE_PLACEHOLDER = '__kilocode_feedback_context_placeholder__';

/**
 * Serialize the context once, then reuse the same text for its per-field size check, the
 * aggregate size check, and the SQL JSONB literal.
 */
function serializeContextForLimit(input: SubmitUserFeedbackInput): {
  contextJsonText: string | undefined;
  contextBytes: number;
  totalBytes: number;
} {
  const contextJsonText =
    input.contextJson === undefined ? undefined : JSON.stringify(input.contextJson);
  if (input.contextJson !== undefined && contextJsonText === undefined) {
    return {
      contextJsonText: undefined,
      contextBytes: Infinity,
      totalBytes: Buffer.byteLength(JSON.stringify(input), 'utf8'),
    };
  }
  const contextBytes =
    contextJsonText === undefined ? 0 : Buffer.byteLength(contextJsonText, 'utf8');

  if (contextJsonText === undefined) {
    return {
      contextJsonText,
      contextBytes,
      totalBytes: Buffer.byteLength(JSON.stringify(input), 'utf8'),
    };
  }

  const placeholderText = JSON.stringify(CONTEXT_SIZE_PLACEHOLDER);
  const withPlaceholder = JSON.stringify({
    ...input,
    contextJson: CONTEXT_SIZE_PLACEHOLDER,
  });
  return {
    contextJsonText,
    contextBytes,
    totalBytes:
      Buffer.byteLength(withPlaceholder, 'utf8') -
      Buffer.byteLength(placeholderText, 'utf8') +
      contextBytes,
  };
}

/**
 * Simple-query framing cannot carry a NUL byte, and PostgreSQL text/jsonb cannot store one.
 * Reject it explicitly before building the SQL text.
 */
function assertNoNulBytes(input: SubmitUserFeedbackInput, contextJsonText: string): void {
  const literals = [
    input.userId,
    input.feedbackText ?? '',
    input.feedbackFor ?? '',
    input.feedbackBatch ?? '',
    input.source ?? '',
    contextJsonText,
  ];
  if (literals.some(value => value.includes('\0'))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Feedback cannot contain NUL characters',
    });
  }
}

function escapePgLiteral(value: string): string {
  // escapeLiteral builds its result one character at a time, which is expensive for large
  // payloads. Strings with no single quote or backslash have the exact same representation.
  if (!value.includes("'") && !value.includes('\\')) {
    return `'${value}'`;
  }
  return escapeLiteral(value);
}

/**
 * Build the single simple-query request that submits feedback. The first statement waits on the
 * transaction-scoped advisory lock. The second statement runs with a fresh READ COMMITTED
 * snapshot, reads the latest submission, and conditionally inserts while that lock is held.
 * Keeping the read in a statement after the lock is required: a statement that both waits for
 * the lock and reads in a CTE takes its snapshot before the wait and can miss the row committed
 * by the writer that released the lock.
 */
function buildSubmitFeedbackSql(input: SubmitUserFeedbackInput, contextJsonText: string): string {
  const userId = escapePgLiteral(input.userId);
  const namespace = escapePgLiteral(RATE_LIMIT_NAMESPACE);
  const feedbackText = escapePgLiteral(input.feedbackText ?? '');
  const feedbackFor = escapePgLiteral(input.feedbackFor ?? FeedbackFor.Unknown);
  const feedbackBatch =
    input.feedbackBatch === undefined ? 'NULL' : escapePgLiteral(input.feedbackBatch);
  const source = escapePgLiteral(input.source ?? FeedbackSource.Unknown);
  const contextJson = escapePgLiteral(contextJsonText);
  const windowInterval = escapePgLiteral(`${FEEDBACK_RATE_LIMIT_WINDOW_MS} milliseconds`);

  return [
    `SELECT pg_advisory_xact_lock(hashtext(${namespace}), hashtext(${userId}))`,
    [
      'WITH "latest" AS MATERIALIZED (',
      '  SELECT "created_at"',
      '  FROM "user_feedback"',
      `  WHERE "kilo_user_id" = ${userId}`,
      '  ORDER BY "created_at" DESC',
      '  LIMIT 1',
      '), "checked" AS MATERIALIZED (',
      '  SELECT',
      '    (SELECT "created_at" FROM "latest") AS "created_at",',
      `    date_trunc('milliseconds', clock_timestamp()) AS "checked_at"`,
      '), "inserted" AS (',
      '  INSERT INTO "user_feedback" (',
      '    "kilo_user_id", "feedback_text", "feedback_for", "feedback_batch", "source", "context_json"',
      '  )',
      '  SELECT',
      `    ${userId}, ${feedbackText}, ${feedbackFor}, ${feedbackBatch}, ${source}, ${contextJson}::jsonb`,
      '  WHERE NOT EXISTS (',
      '    SELECT 1 FROM "checked"',
      '    WHERE "created_at" IS NOT NULL',
      `      AND date_trunc('milliseconds', "created_at") > "checked_at" - interval ${windowInterval}`,
      '  )',
      '  RETURNING "id"',
      ')',
      'SELECT',
      '  (SELECT "id" FROM "inserted") AS "id",',
      '  (SELECT "created_at"::text FROM "checked") AS "created_at",',
      '  (SELECT (FLOOR(EXTRACT(EPOCH FROM "checked_at") * 1000))::bigint::text FROM "checked") AS "checked_at_ms"',
    ].join('\n'),
  ].join(';\n');
}

/**
 * Best-effort notification to the Kilo Slack workspace. Uses an Incoming Webhook
 * URL so it is not coupled to any user/org Slack installation, and never blocks
 * or fails the submission.
 */
async function notifySlack(input: SubmitUserFeedbackInput): Promise<void> {
  const url = await readServerSecret('SLACK_USER_FEEDBACK_WEBHOOK_URL');
  if (!url) return;

  const textLines = [
    'New user feedback:',
    `• user: ${input.userId}`,
    `• for: ${input.feedbackFor ?? FeedbackFor.Unknown}`,
    `• source: ${input.source ?? FeedbackSource.Unknown}`,
    input.feedbackBatch ? `• batch: ${input.feedbackBatch}` : null,
    '• raw feedback:',
    input.feedbackText || '<empty>',
  ].filter((line): line is string => !!line);

  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'New user feedback',
      mrkdwn: false,
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
      blocks: feedbackPlainTextBlocks(textLines.join('\n')),
    }),
  });
}

type FeedbackSubmissionRow = {
  id?: string | null;
  created_at?: string | null;
  checked_at_ms?: string | number | null;
};

/**
 * Persist one feedback submission for an authenticated user.
 *
 * The rate-limit read and the insert run under the advisory lock in one database request, so two
 * concurrent submissions from the same user serialize: the second waits for the first to commit
 * and then observes its row in a fresh statement snapshot.
 *
 * Throws {@link FeedbackRateLimitError} when the user submitted feedback within
 * the last {@link FEEDBACK_RATE_LIMIT_WINDOW_MS}, {@link FeedbackTooLargeError} above
 * {@link MAX_FEEDBACK_BYTES}, and a `PAYLOAD_TOO_LARGE` `TRPCError` when a field passes its
 * per-field size limit.
 */
export async function submitUserFeedback(
  input: SubmitUserFeedbackInput
): Promise<SubmitUserFeedbackResult> {
  const { contextJsonText, contextBytes, totalBytes } = serializeContextForLimit(input);
  if (totalBytes > MAX_FEEDBACK_BYTES) {
    throw new FeedbackTooLargeError();
  }
  assertFeedbackWithinLimits(input, contextBytes);
  const storedContextJson = input.contextJson == null ? '{}' : (contextJsonText ?? '{}');
  assertNoNulBytes(input, storedContextJson);

  const sqlText = buildSubmitFeedbackSql(input, storedContextJson);
  const results = (await db.$client.query(sqlText)) as unknown as Array<{
    rows: FeedbackSubmissionRow[];
  }>;
  const row = results[1]?.rows[0];

  if (!row?.id) {
    const submittedAt = parseDbTimestamp(row?.created_at);
    const checkedAtRaw = row?.checked_at_ms;
    if (submittedAt && checkedAtRaw !== undefined && checkedAtRaw !== null) {
      const checkedAtMs = Number(checkedAtRaw);
      if (Number.isFinite(checkedAtMs)) {
        const elapsedMs = checkedAtMs - submittedAt.getTime();
        if (elapsedMs < FEEDBACK_RATE_LIMIT_WINDOW_MS) {
          throw new FeedbackRateLimitError(FEEDBACK_RATE_LIMIT_WINDOW_MS - Math.max(elapsedMs, 0));
        }
      }
    }
    throw new Error('Feedback submission was not inserted');
  }

  waitUntil(
    notifySlack(input).catch(() => {
      console.error('[UserFeedback] Failed to post to Slack webhook');
    })
  );

  return { id: row.id };
}
