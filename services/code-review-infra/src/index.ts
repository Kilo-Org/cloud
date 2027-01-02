/**
 * Code Review Worker - HTTP API
 *
 * HTTP API that receives code review requests and creates Durable Objects
 * to manage the review lifecycle.
 *
 * Architecture:
 * - POST /review - Create and start a code review (returns 202 immediately)
 * - GET /reviews/:reviewId/status - Read a review's status
 * - POST /reviews/:reviewId/cancel - Cancel a running review
 * - POST /reviews/:reviewId/retry-fresh - Retry a review on a fresh session
 * - GET /health - Health check endpoint
 *
 * Every review route needs web's STS service token (`src/backend-auth.ts`) for the route's scope;
 * `/health` and unmatched paths are public.
 *
 * Features:
 * - Durable Objects dispatch Cloud Agent Next sessions with callback completion
 * - Concurrency control handled in Next.js (dispatch logic)
 * - Fire-and-forget from Next.js dispatch
 */

import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  CodeReviewRequestSchema,
  RetryFreshRequestSchema,
  type Env,
  type CodeReviewRequest,
  type CodeReviewResponse,
} from './types';
import { createErrorHandler, createNotFoundHandler } from '@kilocode/worker-utils';
import {
  CANCEL_REVIEW_TERMINAL_REASONS,
  type CancelReviewTerminalReason,
  type CodeReviewWorkerActionResponse,
} from '@kilocode/app-shared/code-review';
import { doNameForAttempt } from './do-name';
import { parseTraceContext, traceLogFields } from './trace';
import {
  REVIEW_ROUTES,
  RESOURCE_METADATA_PATH,
  createBackendAuth,
  protectedResourceMetadata,
} from './backend-auth';

// Import base Durable Object
import {
  CodeReviewOrchestrator as CodeReviewOrchestratorBase,
  isBitbucketCloudReviewSessionInput,
} from './code-review-orchestrator';
// Export Durable Object (with Sentry instrumentation in production)
export const CodeReviewOrchestrator = CodeReviewOrchestratorBase;

// Create Hono app with Env type
type HonoEnv = { Bindings: Env };
const app = new Hono<HonoEnv>();

// The RFC 9728 document the STS challenge names, served only while an STS mode is configured;
// otherwise the path falls through to the guard and the not-found handler, as any unmatched path.
app.get(
  RESOURCE_METADATA_PATH,
  async (c, next) => protectedResourceMetadata(c.env) ?? (await next())
);

// Authentication middleware: only the review routes carry a credential (their scoped STS
// service token). `/health` and unmatched paths pass through; the not-found handler answers the
// latter.
app.use('*', createBackendAuth<HonoEnv>());

// Route: POST /review
app.post(
  REVIEW_ROUTES.dispatch.path,
  bodyLimit({ maxSize: 1024 * 1024 }),
  async (c: Context<HonoEnv>) => {
    const traceContext = parseTraceContext(c.req.raw.headers);
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = CodeReviewRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid review request body' }, 400);
    }
    const body: CodeReviewRequest = parsed.data;

    if (
      body.sessionInput.platform === 'bitbucket' &&
      (!isBitbucketCloudReviewSessionInput(body.sessionInput) ||
        body.owner.type !== 'org' ||
        body.owner.id !== body.sessionInput.kilocodeOrganizationId ||
        body.sessionInput.gitToken !== undefined)
    ) {
      return c.json({ error: 'Invalid Bitbucket review request' }, 400);
    }

    console.log('[POST /review] Received review request', {
      reviewId: body.reviewId,
      owner: body.owner,
      ...traceLogFields(traceContext),
    });

    // Create DO name from reviewId (concurrency controlled by Next.js dispatch)
    const doName = doNameForAttempt(body.reviewId, body.attemptId);

    console.log('[POST /review] Creating DO', {
      reviewId: body.reviewId,
      doName,
      ...traceLogFields(traceContext),
    });

    // Get Durable Object ID
    const id = c.env.CODE_REVIEW_ORCHESTRATOR.idFromName(doName);

    // Start the review via RPC (saves state, returns immediately)
    const result = await c.env.CODE_REVIEW_ORCHESTRATOR.get(id).start({
      reviewId: body.reviewId,
      attemptId: body.attemptId,
      authToken: body.authToken,
      sessionInput: body.sessionInput,
      owner: body.owner,
      skipBalanceCheck: body.skipBalanceCheck,
      previousCloudAgentSessionId: body.previousCloudAgentSessionId,
      repositorySize: body.repositorySize,
      reviewAgents: body.reviewAgents,
      ...(traceContext ? { traceContext } : {}),
    });

    console.log('[POST /review] Review started', {
      reviewId: body.reviewId,
      owner: body.owner,
      status: result.status,
      ...traceLogFields(traceContext),
    });

    // Return 202 Accepted with review details
    const response: CodeReviewResponse = {
      reviewId: body.reviewId,
      attemptId: body.attemptId,
      status: result.status,
    };

    return c.json(response, 202);
  }
);

// Route: GET /reviews/:reviewId/status
app.get(REVIEW_ROUTES.statusRead.path, async (c: Context<HonoEnv>) => {
  const reviewId = c.req.param('reviewId');
  const attemptId = c.req.query('attemptId') ?? undefined;
  const traceContext = parseTraceContext(c.req.raw.headers);

  if (!reviewId) {
    return c.json({ error: 'reviewId parameter required' }, 400);
  }

  console.log('[GET /reviews/:reviewId/status] Fetching status', {
    reviewId,
    ...traceLogFields(traceContext),
  });

  const id = c.env.CODE_REVIEW_ORCHESTRATOR.idFromName(doNameForAttempt(reviewId, attemptId));

  const result = await c.env.CODE_REVIEW_ORCHESTRATOR.get(id).getStatus();

  if (!result) {
    return c.json({ error: 'Review not found' }, 404);
  }

  return c.json(result);
});

// Route: POST /reviews/:reviewId/cancel
app.post(
  REVIEW_ROUTES.cancel.path,
  bodyLimit({ maxSize: 16 * 1024 }),
  async (c: Context<HonoEnv>) => {
    const reviewId = c.req.param('reviewId');
    const traceContext = parseTraceContext(c.req.raw.headers);

    if (!reviewId) {
      return c.json({ error: 'reviewId parameter required' }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      return c.json({ error: 'Invalid cancel request body' }, 400);
    }
    const body = rawBody as { reason?: unknown; attemptId?: unknown; terminalReason?: unknown };
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const attemptId =
      c.req.query('attemptId') ?? (typeof body.attemptId === 'string' ? body.attemptId : undefined);
    const terminalReason = parseCancelTerminalReason(body.terminalReason);
    if (body.terminalReason !== undefined && terminalReason === undefined) {
      // A cancellation may carry only a reason from the cancellation subset. Never let a
      // failure reason or free text reach the status callback's terminal_reason column. A
      // malformed value is a caller bug, so answer it instead of cancelling with no reason
      // and leaving the outcome unattributed.
      console.warn('[POST /reviews/:reviewId/cancel] Rejected an invalid terminal reason', {
        reviewId,
        errorCode: 'invalid_terminal_reason',
        ...traceLogFields(traceContext),
      });
      return c.json({ error: 'Invalid terminalReason' }, 400);
    }

    console.log('[POST /reviews/:reviewId/cancel] Cancelling review', {
      reviewId,
      reason,
      terminalReason,
      ...traceLogFields(traceContext),
    });

    // Get Durable Object ID
    const id = c.env.CODE_REVIEW_ORCHESTRATOR.idFromName(doNameForAttempt(reviewId, attemptId));

    // Cancel via RPC
    const stub = c.env.CODE_REVIEW_ORCHESTRATOR.get(id);
    const result = traceContext
      ? await stub.cancel(reason, terminalReason, traceContext)
      : await stub.cancel(reason, terminalReason);

    return c.json({ success: result, reviewId } satisfies CodeReviewWorkerActionResponse);
  }
);

/**
 * The cancelling caller's structured reason, or undefined when the body carries
 * none or a value outside the cancellation subset.
 */
function parseCancelTerminalReason(value: unknown): CancelReviewTerminalReason | undefined {
  if (typeof value !== 'string') return undefined;
  return (CANCEL_REVIEW_TERMINAL_REASONS as readonly string[]).includes(value)
    ? (value as CancelReviewTerminalReason)
    : undefined;
}

// Route: POST /reviews/:reviewId/retry-fresh
app.post(
  REVIEW_ROUTES.retryFresh.path,
  bodyLimit({ maxSize: 16 * 1024 }),
  async (c: Context<HonoEnv>) => {
    const reviewId = c.req.param('reviewId');
    const traceContext = parseTraceContext(c.req.raw.headers);

    if (!reviewId) {
      return c.json({ error: 'reviewId parameter required' }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = RetryFreshRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid retry-fresh request body' }, 400);
    }
    const body = parsed.data;

    const reason = body.reason;
    if (!reason) {
      return c.json({ error: 'Missing required field: reason' }, 400);
    }

    // The caller mints a fresh workflow token for every retry: the token minted for
    // the original dispatch expires one hour after that dispatch, so a retry that
    // starts later would fail at prepareSession with 401. A web release that predates
    // this field omits it entirely during a rollout; only that case falls back to the
    // stored token, so worker-first deployment does not drop retries that can still
    // run. An empty or non-string value is a malformed request, never a fallback.
    // Invariant: the web caller mints this token for the stored review owner. The STS
    // retryFresh scope and cloud-agent-next authorization checks are the trust boundary,
    // so the worker forwards the token without re-parsing its claims.
    let freshAuthToken: string | undefined;
    const authToken: unknown = body.authToken;
    if (authToken !== undefined) {
      if (typeof authToken !== 'string' || authToken.length === 0) {
        console.warn(
          '[POST /reviews/:reviewId/retry-fresh] Rejected retry with an invalid workflow token',
          {
            event: 'retry_fresh_auth_token_invalid',
            reviewId,
            ...traceLogFields(traceContext),
          }
        );
        return c.json({ error: 'Invalid field: authToken' }, 400);
      }
      freshAuthToken = authToken;
    } else {
      console.warn(
        '[POST /reviews/:reviewId/retry-fresh] Retry has no workflow token; using the stored token',
        {
          event: 'retry_fresh_auth_token_missing_fallback',
          reviewId,
          ...traceLogFields(traceContext),
        }
      );
    }

    console.log('[POST /reviews/:reviewId/retry-fresh] Retrying review with fresh session', {
      reviewId,
      reason,
      sessionId: body.sessionId,
      authTokenSource: freshAuthToken === undefined ? 'stored' : 'request',
      ...traceLogFields(traceContext),
    });

    const failedId = c.env.CODE_REVIEW_ORCHESTRATOR.idFromName(
      doNameForAttempt(reviewId, body.failedAttemptId)
    );
    const result = await c.env.CODE_REVIEW_ORCHESTRATOR.get(failedId).retryFreshAfterInfraFailure({
      sessionId: body.sessionId,
      reason,
      authToken: freshAuthToken,
      retryAttemptId: body.retryAttemptId,
      ...(traceContext ? { traceContext } : {}),
    });

    return c.json({ success: result, reviewId } satisfies CodeReviewWorkerActionResponse);
  }
);

// Health check endpoint
app.get('/health', (c: Context<HonoEnv>) => {
  return c.json({ status: 'ok', service: 'code-review-worker' });
});

// Global error handler
app.onError(createErrorHandler());

// 404 handler
app.notFound(createNotFoundHandler());

export { app };

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
