import 'server-only';

import type { CodeReviewPayload } from '../triggers/prepare-review-payload';
import { CODE_REVIEW_WORKER_SENDER_AUTH } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
  type ServiceSenderAuth,
} from '@kilocode/web-shared/lib/service-sender-auth';
import * as z from 'zod';

// One deadline per call, in milliseconds: the credential read (a cold STS mint included) and the
// request share it.
const FETCH_TIMEOUT_MS = 10000;

/**
 * Marks a call that passed its deadline. A timeout is ambiguous: the Worker may
 * have accepted the request, so the dispatch path probes the review status
 * before it decides whether the call failed.
 */
const CODE_REVIEW_WORKER_TIMEOUT_CODE = 'CODE_REVIEW_WORKER_TIMEOUT';

function workerTimeoutError(): Error {
  return Object.assign(new Error(`Request timeout after ${FETCH_TIMEOUT_MS}ms`), {
    code: CODE_REVIEW_WORKER_TIMEOUT_CODE,
  });
}

export function isCodeReviewWorkerTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { code?: unknown }).code === CODE_REVIEW_WORKER_TIMEOUT_CODE
  );
}

const CODE_REVIEW_WORKER_URL = process.env.CODE_REVIEW_WORKER_URL;
const CODE_REVIEW_PRODUCTION_ORIGIN = 'https://kilo-code-review-worker.engineering-e11.workers.dev';

/** An STS token is for the Worker's origin only: a redirect fails rather than carry it on. */
const STS_REQUEST: RequestInit = { redirect: 'error' };

/**
 * The STS audience and scopes of the Code Review Worker's routes (E4, p4's scope handoff): one
 * scope per action, granted to the `web` workload only. They join `STS_SCOPE_REGISTRY` in
 * `@kilocode/sts-contracts` with the registry-and-grants change; until then STS refuses them as
 * `unknown_scope`.
 */
const CODE_REVIEW_AUDIENCE = 'code-review';
export const CODE_REVIEW_WORKER_SCOPES = {
  dispatch: { audience: CODE_REVIEW_AUDIENCE, scope: 'code-review:review.dispatch' },
  statusRead: { audience: CODE_REVIEW_AUDIENCE, scope: 'code-review:review.status-read' },
  cancel: { audience: CODE_REVIEW_AUDIENCE, scope: 'code-review:review.cancel' },
  retryFresh: { audience: CODE_REVIEW_AUDIENCE, scope: 'code-review:review.retry-fresh' },
} as const;

type CodeReviewWorkerAction = keyof typeof CODE_REVIEW_WORKER_SCOPES;

// Types for API responses
export type DispatchReviewResponse = {
  reviewId: string;
  attemptId?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
};

export type CancelReviewResponse = {
  success: boolean;
  reviewId: string;
};

export type RetryReviewFreshResponse = {
  success: boolean;
  reviewId: string;
};

const DispatchReviewResponseSchema = z.object({
  reviewId: z.string(),
  attemptId: z.string().optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
});

const ReviewActionResponseSchema = z.looseObject({
  success: z.boolean(),
  reviewId: z.string(),
});

const ReviewStatusResponseSchema = z.object({
  reviewId: z.string(),
  attemptId: z.string().optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  sessionId: z.string().optional(),
  cliSessionId: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  model: z.string().optional(),
  totalTokensIn: z.number().optional(),
  totalTokensOut: z.number().optional(),
  totalCost: z.number().optional(),
  errorMessage: z.string().optional(),
  terminalReason: z.string().optional(),
});

export type ReviewStatusResponse = z.infer<typeof ReviewStatusResponseSchema>;

async function parseWorkerResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch {
    throw new Error('Code review worker returned an invalid response');
  }
}

/**
 * Code Review Worker API Client
 * Handles all communication with the Cloudflare Worker for code reviews.
 *
 * `CODE_REVIEW_WORKER_SENDER_AUTH` (`service-sender-auth.ts`) picks the credential outside Vercel
 * production: `legacy` sends `CODE_REVIEW_WORKER_AUTH_TOKEN` as the bearer, as before (also when
 * unset); explicit `sts` sends only a `code-review` STS service token scoped to the route's action.
 * Production always sends the STS token, whatever the switch says.
 */
class CodeReviewWorkerClient {
  private readonly baseUrl: string;
  private readonly sender: ServiceSenderAuth;

  constructor() {
    if (!CODE_REVIEW_WORKER_URL) {
      throw new Error('CODE_REVIEW_WORKER_URL not configured');
    }
    this.sender = resolveServiceSenderAuth({
      auth: process.env.VERCEL_ENV === 'production' ? 'sts' : CODE_REVIEW_WORKER_SENDER_AUTH,
      url: CODE_REVIEW_WORKER_URL,
      productionOrigin: CODE_REVIEW_PRODUCTION_ORIGIN,
      runtime: process.env,
    });
    this.baseUrl =
      this.sender.kind === 'sts' && this.sender.environment === 'production'
        ? CODE_REVIEW_PRODUCTION_ORIGIN
        : CODE_REVIEW_WORKER_URL;
  }

  /**
   * The headers of one request: its credential for `action` plus `additionalHeaders`. Throws
   * rather than send without a credential.
   */
  private async getHeaders(
    action: CodeReviewWorkerAction,
    additionalHeaders?: Record<string, string>
  ): Promise<Record<string, string>> {
    const credential = await serviceSenderHeaders({
      sender: this.sender,
      variable: 'CODE_REVIEW_WORKER_SENDER_AUTH',
      label: 'code review worker client',
      request: CODE_REVIEW_WORKER_SCOPES[action],
      legacyHeaders: async () => {
        const token = await readServerSecret('CODE_REVIEW_WORKER_AUTH_TOKEN');
        if (!token) throw new Error('CODE_REVIEW_WORKER_AUTH_TOKEN not configured');
        return { Authorization: providerApiKeyHeaderValue(token, 'bearer') };
      },
    });
    return { ...credential, ...additionalHeaders };
  }

  /**
   * One call to the Worker under one `FETCH_TIMEOUT_MS` deadline that starts before the credential
   * read, so a cold STS mint, the request and reading its body share it rather than add up. Past
   * the deadline the call fails with the same timeout error as before, the request is aborted and
   * an unread body is cancelled. An STS token is for this origin only, so a redirect is an error
   * rather than a hop that would carry it elsewhere; the legacy credential keeps the default
   * behaviour.
   */
  private async fetchWorker<T>(
    url: string,
    action: CodeReviewWorkerAction,
    init: { method?: 'POST'; body?: string },
    consume: (response: Response) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      deadline.reject(workerTimeoutError());
      controller.abort();
    }, FETCH_TIMEOUT_MS);
    try {
      const headersRead = this.getHeaders(
        action,
        init.body === undefined ? undefined : { 'Content-Type': 'application/json' }
      );
      // A credential read that rejects after the deadline won must not surface as unhandled.
      void headersRead.catch(() => undefined);
      const headers = await Promise.race([headersRead, deadline.promise]);
      const request = fetch(url, {
        ...init,
        headers,
        signal: controller.signal,
        ...(this.sender.kind === 'sts' ? STS_REQUEST : {}),
      });
      // A fetch that rejects after the deadline won must not surface as unhandled.
      void request.catch(() => undefined);
      let response: Response;
      try {
        response = await Promise.race([request, deadline.promise]);
      } catch (error) {
        if (controller.signal.aborted) {
          throw workerTimeoutError();
        }
        const failure = new Error('Code review worker request failed');
        const cause: unknown = error instanceof Error ? error.cause : undefined;
        // Manual review recovery needs to distinguish connection refusal from an ambiguous failure.
        if (
          (error instanceof Error && 'code' in error && error.code === 'ECONNREFUSED') ||
          (cause instanceof Error && 'code' in cause && cause.code === 'ECONNREFUSED')
        ) {
          throw Object.assign(failure, { code: 'ECONNREFUSED' });
        }
        throw failure;
      }
      try {
        return await Promise.race([consume(response), deadline.promise]);
      } catch (error) {
        if (isCodeReviewWorkerTimeout(error)) {
          // The body this call was reading past the deadline is released rather than left open.
          void response.body?.cancel().catch(() => undefined);
        }
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private buildReviewUrl(reviewId: string, suffix: string, attemptId?: string): string {
    const url = new URL(`${this.baseUrl}/reviews/${reviewId}/${suffix}`);
    if (attemptId) {
      url.searchParams.set('attemptId', attemptId);
    }
    return url.toString();
  }

  /**
   * Dispatch a code review to the worker
   * Creates a CodeReviewOrchestrator Durable Object and starts the review
   */
  async dispatchReview(payload: CodeReviewPayload): Promise<DispatchReviewResponse> {
    const data = await this.fetchWorker(
      `${this.baseUrl}/review`,
      'dispatch',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      async response => {
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Worker returned ${response.status}`);
        }
        return parseWorkerResponse(response, DispatchReviewResponseSchema);
      }
    );

    if (data.status !== 'queued' && data.status !== 'running') {
      throw new Error('Dispatch returned a terminal status');
    }
    return data;
  }

  /**
   * Cancel a running or queued code review
   * Signals the orchestrator to stop processing and marks the review as cancelled
   */
  async cancelReview(
    reviewId: string,
    reason?: string,
    attemptId?: string
  ): Promise<CancelReviewResponse> {
    return await this.fetchWorker(
      this.buildReviewUrl(reviewId, 'cancel', attemptId),
      'cancel',
      { method: 'POST', body: JSON.stringify({ reason, attemptId }) },
      async response => {
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Worker returned ${response.status}`);
        }
        return parseWorkerResponse(response, ReviewActionResponseSchema);
      }
    );
  }

  async retryReviewFresh(
    reviewId: string,
    input: {
      sessionId?: string;
      reason: string;
      failedAttemptId?: string;
      retryAttemptId?: string;
    }
  ): Promise<RetryReviewFreshResponse> {
    return await this.fetchWorker(
      `${this.baseUrl}/reviews/${reviewId}/retry-fresh`,
      'retryFresh',
      { method: 'POST', body: JSON.stringify(input) },
      async response => {
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Worker returned ${response.status}`);
        }
        return parseWorkerResponse(response, ReviewActionResponseSchema);
      }
    );
  }

  async getReviewStatus(
    reviewId: string,
    attemptId?: string
  ): Promise<ReviewStatusResponse | null> {
    return await this.fetchWorker(
      this.buildReviewUrl(reviewId, 'status', attemptId),
      'statusRead',
      {},
      async response => {
        if (response.status === 404) {
          void response.body?.cancel().catch(() => {});
          return null;
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Failed to fetch review status: ${response.status}`);
        }
        return parseWorkerResponse(response, ReviewStatusResponseSchema);
      }
    );
  }
}

// Export a singleton instance
export const codeReviewWorkerClient = new CodeReviewWorkerClient();
