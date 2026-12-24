import 'server-only';

import { TRPCError } from '@trpc/server';
import { desc, eq } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { user_feedback } from '@kilocode/db/schema';
import { FeedbackFor, FeedbackSource } from '@/lib/feedback/enums';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { waitUntil } from '@vercel/functions';
import { enforceFeedbackRateLimit } from '@/lib/feedback/rate-limit';
import { feedbackPlainTextBlocks } from '@/lib/feedback/slack';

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
function assertFeedbackWithinLimits(input: SubmitUserFeedbackInput): void {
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
  let contextBytes: number;
  try {
    contextBytes = Buffer.byteLength(JSON.stringify(input.contextJson));
  } catch {
    // Nesting too deep to serialize.
    contextBytes = Infinity;
  }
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

/**
 * Persist one feedback submission for an authenticated user.
 *
 * The rate-limit read and the insert run in one transaction under the advisory
 * lock taken by {@link enforceFeedbackRateLimit}, so a concurrent submission
 * cannot slip between the read and the write.
 *
 * Throws {@link FeedbackRateLimitError} when the user submitted feedback within
 * the last {@link FEEDBACK_RATE_LIMIT_WINDOW_MS}, {@link FeedbackTooLargeError} above
 * {@link MAX_FEEDBACK_BYTES}, and a `PAYLOAD_TOO_LARGE` `TRPCError` when a field passes its
 * per-field size limit.
 */
export async function submitUserFeedback(
  input: SubmitUserFeedbackInput
): Promise<SubmitUserFeedbackResult> {
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_FEEDBACK_BYTES) {
    throw new FeedbackTooLargeError();
  }
  assertFeedbackWithinLimits(input);
  const inserted = await db.transaction(async (tx: DrizzleTransaction) => {
    await enforceFeedbackRateLimit(tx, {
      namespace: RATE_LIMIT_NAMESPACE,
      userId: input.userId,
      readMostRecentCreatedAt: async () => {
        const [mostRecent] = await tx
          .select({ created_at: user_feedback.created_at })
          .from(user_feedback)
          .where(eq(user_feedback.kilo_user_id, input.userId))
          .orderBy(desc(user_feedback.created_at))
          .limit(1);
        return mostRecent?.created_at;
      },
    });

    const [row] = await tx
      .insert(user_feedback)
      .values({
        kilo_user_id: input.userId,
        feedback_text: input.feedbackText ?? '',
        feedback_for: input.feedbackFor ?? FeedbackFor.Unknown,
        feedback_batch: input.feedbackBatch,
        source: input.source ?? FeedbackSource.Unknown,
        context_json: input.contextJson ?? {},
      })
      .returning({ id: user_feedback.id });

    return row;
  });

  waitUntil(
    notifySlack(input).catch(() => {
      console.error('[UserFeedback] Failed to post to Slack webhook');
    })
  );

  return { id: inserted.id };
}
