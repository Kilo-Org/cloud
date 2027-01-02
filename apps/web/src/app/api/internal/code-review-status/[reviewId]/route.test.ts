import { describe, expect, it, jest, afterEach, beforeEach } from '@jest/globals';
import { NextRequest } from 'next/server';
import type * as nextServerModule from 'next/server';
import type * as codeReviewsDbModule from '@/lib/code-reviews/db/code-reviews';
import type * as recordPublicationOutcomeModule from '@/lib/code-reviews/summary/record-publication-outcome';
import type * as codeReviewLedgerModule from '@/lib/code-reviews/code-review-ledger';
import type * as publicationStatusModule from '@/lib/code-reviews/summary/publication-status';
import { gitLabPublicationMarker } from '@/lib/code-reviews/summary/gitlab-publication-marker';
import type * as analyticsDbModule from '@/lib/code-reviews/analytics/db';
import type * as platformIntegrationsModule from '@/lib/integrations/db/platform-integrations';
import type * as gitlabAdapterModule from '@/lib/integrations/platforms/gitlab/adapter';
import type * as internalApiAuthModule from '@/lib/internal-api-auth';
import type * as callbackAuthModule from './callback-auth';
import type {
  CloudAgentCodeReview,
  CloudAgentCodeReviewAttempt,
  PlatformIntegration,
} from '@kilocode/db/schema';
import {
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  deriveCallbackToken,
} from '@kilocode/worker-utils/callback-token';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  CALLBACK_DELIVERY_ATTEMPT_HEADER,
  CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER,
} from '@kilocode/worker-utils/callback-delivery-attempt';
import {
  COUNCIL_RESULT_MARKER_TAG,
  COUNCIL_VERDICT_BLOCK_START,
} from '@kilocode/worker-utils/code-review-council';
import { eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  analytics_event_outbox,
  cloud_agent_code_reviews,
  kilocode_users,
  operation_ledgers,
  platform_integrations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admitOperation } from '@kilocode/db/operation-ledger';
import { MODEL_NOT_FOUND_SUMMARY_BODY } from '@/lib/code-reviews/terminal-reason-copy';
import {
  GitLabCommitStatusPermissionError,
  GitLabNotesObservationError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { GitLabInstanceUrlError } from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
  GITHUB_CHECK_RUN_UPDATE_REQUEST,
  GitHubCheckRunUpdateError,
} from '@/lib/integrations/platforms/github/check-run-update-error';

// --- Mock functions ---

const mockGetCodeReviewById = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.getCodeReviewById
>;
const mockUpdateCodeReviewStatus = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.updateCodeReviewStatus
>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockUpdateCodeReviewStatusIfNonTerminal = jest.fn<any>();
const mockBackfillCodeReviewUsage = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.backfillCodeReviewUsage
>;
const mockGetSessionUsageFromBilling = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.getSessionUsageFromBilling
>;
const mockUpdateCodeReviewAttemptForCallback = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.updateCodeReviewAttemptForCallback
>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockTransitionCodeReviewCallback = jest.fn<any>();
const mockGetLatestCodeReviewAttempt = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.getLatestCodeReviewAttempt
>;
const mockGetCodeReviewAttemptForReview = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.getCodeReviewAttemptForReview
>;
const mockGetCodeReviewCallbackContext = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.getCodeReviewCallbackContext
>;
const mockListCodeReviewAttempts = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.listCodeReviewAttempts
>;
const mockCreateInfraRetryAttemptIfMissing = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.createInfraRetryAttemptIfMissing
>;
const mockRecordCodeReviewAttemptPublicationStatus = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.recordCodeReviewAttemptPublicationStatus
>;
const mockRecordGitLabRunningStatus = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.recordGitLabRunningStatus
>;
const mockSetCodeReviewCouncilResult = jest.fn() as jest.MockedFunction<
  typeof codeReviewsDbModule.setCodeReviewCouncilResult
>;
const mockFinalizeCompletedCodeReviewWithAnalytics = jest.fn() as jest.MockedFunction<
  typeof analyticsDbModule.finalizeCompletedCodeReviewWithAnalytics
>;
const mockGetIntegrationById = jest.fn() as jest.MockedFunction<
  typeof platformIntegrationsModule.getIntegrationById
>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockTryDispatchPendingReviews = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetBotUserId = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockUpdateCheckRun = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockAddReactionToPR = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockFindKiloReviewComment = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockUpdateKiloReviewComment = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockReadKiloReviewCommentIfFresh = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCreateGitHubInstallationClientScope = jest.fn<any>();
const mockGitHubClientScope = { get: jest.fn() };
const mockGitHubAdapterScopes: Record<string, unknown[]> = {
  updateCheckRun: [],
  addReactionToPR: [],
  createPRComment: [],
  hasPRCommentWithMarker: [],
  findKiloReviewComment: [],
  updateKiloReviewComment: [],
  readKiloReviewCommentIfFresh: [],
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockSetCommitStatus = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockResolveGitLabCommitStatusRef = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockAddReactionToMR = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockFindKiloReviewNote = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockObserveKiloReviewNotes = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockFailCodeReviewAttemptAndParentForMissingPublication = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockUpdateKiloReviewNote = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCreatePRComment = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockHasPRCommentWithMarker = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCreateMRNote = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockHasMRNoteWithMarker = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCaptureException = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCaptureMessage = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockAppendPreviousReviewSummaryHistory = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockAppendReviewSummaryFooter = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBuildReviewSummaryFooter = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockRetryReviewFresh = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockMintRetryWorkflowToken = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockDisableCodeReviewForActionRequiredFailure = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockDisableCodeReviewForRepeatedCloneTimeoutsToday = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockClassifyCodeReviewPublication = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockRecordCodeReviewPublicationOutcome = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockSettleCodeReviewLedgerRow = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetCodeReviewAttemptPublicationStatus = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockClaimCodeReviewAttemptPublicationOutcome = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockResolveConfirmedReviewThreads = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockVerifyBitbucketReviewSummaryForCompletion = jest.fn<any>();
const mockGetValidGitLabProjectAccessToken = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockLogExceptInTest = jest.fn();
const mockWarnExceptInTest = jest.fn();
const mockAuthState: { credential: { credential: 'sts'; scope: string } | null } = {
  credential: null,
};

// --- Module mocks ---

jest.mock('next/server', () => {
  const actual = jest.requireActual<typeof nextServerModule>('next/server');
  return {
    ...actual,
    // The route hands `after()` an already-started promise (dispatch is
    // kicked off immediately, not deferred behind it) so it can keep the
    // serverless invocation alive until the promise settles. Outside a real
    // request scope `after()` throws, so just swallow the task here; the
    // dispatch call itself already ran by the time this is invoked.
    after: (task: Promise<unknown> | (() => Promise<void> | void)) => {
      if (typeof task === 'function') {
        void task();
      }
    },
  };
});

beforeEach(() => {
  process.env.CALLBACK_TOKEN_SECRET = 'test-callback-token-secret';
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: mockLogExceptInTest,
  errorExceptInTest: jest.fn(),
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
  sentryLogger: () => (): void => {},
}));

jest.mock('@/lib/code-reviews/thread-resolution/completion', () => ({
  resolveConfirmedReviewThreads: (...args: unknown[]) => mockResolveConfirmedReviewThreads(...args),
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => ({
  getCodeReviewById: mockGetCodeReviewById,
  updateCodeReviewStatus: mockUpdateCodeReviewStatus,
  updateCodeReviewStatusIfNonTerminal: jest.fn(() => Promise.resolve(true)),
  backfillCodeReviewUsage: mockBackfillCodeReviewUsage,
  getSessionUsageFromBilling: mockGetSessionUsageFromBilling,
  updateCodeReviewAttemptForCallback: mockUpdateCodeReviewAttemptForCallback,
  transitionCodeReviewCallback: mockTransitionCodeReviewCallback,
  getLatestCodeReviewAttempt: mockGetLatestCodeReviewAttempt,
  getCodeReviewAttemptForReview: mockGetCodeReviewAttemptForReview,
  getCodeReviewCallbackContext: mockGetCodeReviewCallbackContext,
  listCodeReviewAttempts: mockListCodeReviewAttempts,
  createInfraRetryAttemptIfMissing: mockCreateInfraRetryAttemptIfMissing,
  setCodeReviewCouncilResult: mockSetCodeReviewCouncilResult,
  recordCodeReviewAttemptPublicationStatus: mockRecordCodeReviewAttemptPublicationStatus,
  getCodeReviewAttemptPublicationStatus: (...args: unknown[]) =>
    mockGetCodeReviewAttemptPublicationStatus(...args),
  claimCodeReviewAttemptPublicationOutcome: (...args: unknown[]) =>
    mockClaimCodeReviewAttemptPublicationOutcome(...args),
  recordGitLabRunningStatus: mockRecordGitLabRunningStatus,
  failCodeReviewAttemptAndParentForMissingPublication:
    mockFailCodeReviewAttemptAndParentForMissingPublication,
}));

jest.mock('@/lib/code-reviews/analytics/db', () => ({
  finalizeCompletedCodeReviewWithAnalytics: mockFinalizeCompletedCodeReviewWithAnalytics,
}));

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    retryReviewFresh: mockRetryReviewFresh,
  },
}));

jest.mock('@/lib/code-reviews/workflow-token', () => ({
  mintRetryWorkflowToken: mockMintRetryWorkflowToken,
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: mockGetIntegrationById,
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: mockTryDispatchPendingReviews,
}));

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: mockGetBotUserId,
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => {
  const wrap =
    (name: string, mock: jest.Mock) =>
    (...args: unknown[]) => {
      const last = args.at(-1);
      if (last && typeof last === 'object' && 'get' in last && typeof last.get === 'function') {
        mockGitHubAdapterScopes[name]?.push(last);
        return mock(...args.slice(0, -1));
      }
      return mock(...args);
    };
  return {
    updateCheckRun: wrap('updateCheckRun', mockUpdateCheckRun),
    addReactionToPR: wrap('addReactionToPR', mockAddReactionToPR),
    createPRComment: wrap('createPRComment', mockCreatePRComment),
    hasPRCommentWithMarker: wrap('hasPRCommentWithMarker', mockHasPRCommentWithMarker),
    findKiloReviewComment: wrap('findKiloReviewComment', mockFindKiloReviewComment),
    updateKiloReviewComment: wrap('updateKiloReviewComment', mockUpdateKiloReviewComment),
    readKiloReviewCommentIfFresh: wrap(
      'readKiloReviewCommentIfFresh',
      mockReadKiloReviewCommentIfFresh
    ),
    createGitHubInstallationClientScope: mockCreateGitHubInstallationClientScope,
  };
});

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => {
  const actual = jest.requireActual<typeof gitlabAdapterModule>(
    '@/lib/integrations/platforms/gitlab/adapter'
  );
  return {
    GitLabCommitStatusPermissionError: actual.GitLabCommitStatusPermissionError,
    GitLabListingTimeoutError: actual.GitLabListingTimeoutError,
    GitLabNotesObservationError: actual.GitLabNotesObservationError,
    setCommitStatus: mockSetCommitStatus,
    addReactionToMR: mockAddReactionToMR,
    createMRNote: mockCreateMRNote,
    hasMRNoteWithMarker: mockHasMRNoteWithMarker,
    findKiloReviewNote: mockFindKiloReviewNote,
    observeKiloReviewNotes: mockObserveKiloReviewNotes,
    updateKiloReviewNote: mockUpdateKiloReviewNote,
  };
});

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: jest.fn<() => Promise<string>>().mockResolvedValue('mock-token'),
  getValidGitLabProjectAccessToken: (...args: unknown[]) =>
    mockGetValidGitLabProjectAccessToken(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/commit-status-ref', () => ({
  resolveGitLabCommitStatusRef: (...args: unknown[]) => mockResolveGitLabCommitStatusRef(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: mockCaptureException,
  captureMessage: mockCaptureMessage,
}));

jest.mock('@/lib/code-reviews/summary/history', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/code-reviews/summary/history');
  return {
    ...actual,
    appendPreviousReviewSummaryHistory: (...args: unknown[]) =>
      mockAppendPreviousReviewSummaryHistory(...args),
  };
});

jest.mock('@/lib/code-reviews/summary/publication-status', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/code-reviews/summary/publication-status'
  );
  return {
    ...actual,
    classifyCodeReviewPublication: (...args: unknown[]) =>
      mockClassifyCodeReviewPublication(...args),
  };
});

jest.mock('@/lib/code-reviews/summary/record-publication-outcome', () => ({
  recordCodeReviewPublicationOutcome: (...args: unknown[]) =>
    mockRecordCodeReviewPublicationOutcome(...args),
}));

jest.mock('@/lib/internal-api-auth', () => {
  const actual = jest.requireActual<typeof internalApiAuthModule>('@/lib/internal-api-auth');
  return {
    ...actual,
    authorizeInternalServiceRequest: (
      ...args: Parameters<typeof actual.authorizeInternalServiceRequest>
    ) =>
      mockAuthState.credential
        ? Promise.resolve(mockAuthState.credential)
        : actual.authorizeInternalServiceRequest(...args),
    authorizeInternalStsOnlyRequest: (
      ...args: Parameters<typeof actual.authorizeInternalStsOnlyRequest>
    ) =>
      mockAuthState.credential
        ? Promise.resolve(mockAuthState.credential)
        : actual.authorizeInternalStsOnlyRequest(...args),
  };
});

jest.mock('./callback-auth', () => {
  const actual = jest.requireActual<typeof callbackAuthModule>('./callback-auth');
  const { NextResponse } = jest.requireActual<typeof nextServerModule>('next/server');
  return {
    authorizeCodeReviewCallback: (
      request: Request,
      reviewId: string,
      attemptId: string | undefined
    ) => {
      const headers = new Headers(request.headers);
      if (!headers.has(CODE_REVIEW_ATTEMPT_PROOF_HEADER)) {
        if (!headers.has('x-callback-token')) {
          return Promise.resolve({
            kind: 'refused',
            response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
          });
        }
        return Promise.all([
          mockGetCodeReviewById(reviewId),
          mockGetLatestCodeReviewAttempt(reviewId),
        ]).then(([review, latestAttempt]) => {
          if (!review || !latestAttempt) {
            throw new Error('Test callback auth mocks must resolve a review and attempt');
          }
          return {
            kind: 'admitted' as const,
            proofAttempt: latestAttempt,
            preloaded: { review, latestAttempt },
          };
        });
      }
      return actual.authorizeCodeReviewCallback(request, reviewId, attemptId);
    },
  };
});

jest.mock('@/lib/code-reviews/code-review-ledger', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/code-reviews/code-review-ledger'
  );
  return {
    ...actual,
    settleCodeReviewLedgerRow: (...args: unknown[]) => mockSettleCodeReviewLedgerRow(...args),
  };
});

jest.mock('@/lib/code-reviews/summary/bitbucket-publication', () => ({
  verifyBitbucketReviewSummaryForCompletion: (...args: unknown[]) =>
    mockVerifyBitbucketReviewSummaryForCompletion(...args),
}));

jest.mock('@/lib/code-reviews/summary/usage-footer', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/code-reviews/summary/usage-footer'
  );
  return {
    ...actual,
    appendReviewSummaryFooter: (...args: unknown[]) => mockAppendReviewSummaryFooter(...args),
    buildReviewSummaryFooter: (...args: unknown[]) => mockBuildReviewSummaryFooter(...args),
  };
});

jest.mock('@/lib/code-reviews/action-required', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/code-reviews/action-required');
  return {
    ...actual,
    disableCodeReviewForActionRequiredFailure: (...args: unknown[]) =>
      mockDisableCodeReviewForActionRequiredFailure(...args),
    disableCodeReviewForRepeatedCloneTimeoutsToday: (...args: unknown[]) =>
      mockDisableCodeReviewForRepeatedCloneTimeoutsToday(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'https://test.kilo.ai',
}));

jest.mock('@/lib/integrations/core/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/integrations/core/constants'),
  PLATFORM: { GITHUB: 'github', GITLAB: 'gitlab', BITBUCKET: 'bitbucket' },
}));

// --- Helpers ---

const CALLBACK_SECRET = 'test-callback-token-secret';
const REVIEW_ID = '00000000-0000-0000-0000-000000000001';
const STS_REVIEW_ID = '00000000-0000-4000-8000-000000000701';
const STS_ATTEMPT_ID = '00000000-0000-4000-8000-000000000702';

async function makeStsProof(reviewId: string, attemptId: string): Promise<string> {
  return deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'code-review-attempt-proof',
    resourceParts: [reviewId, attemptId],
  });
}

/** A genuine GitLab summary note; fake adapter evidence returns it by default. */
const VERIFIED_GITLAB_NOTE_BODY =
  '<!-- kilo-review -->\n## Code Review Summary\n\n**Status:** No Issues Found';
const GITLAB_NOTE_UPDATED_AT = '2025-01-01T00:01:00Z';
let defaultCallbackToken: string;

function makeRequest(
  body: Record<string, unknown>,
  options: {
    callbackToken?: string | null;
    attemptId?: string;
    reviewId?: string;
    proof?: string;
    callbackDelivery?: { attempt: number; limit: number };
  } = {}
): NextRequest {
  const reviewId = options.reviewId ?? REVIEW_ID;
  const url = new URL(`https://test.kilo.ai/api/internal/code-review-status/${reviewId}`);
  if (options.attemptId) {
    url.searchParams.set('attemptId', options.attemptId);
  }

  const headers = new Headers();
  const callbackToken =
    options.callbackToken === undefined ? defaultCallbackToken : options.callbackToken;
  if (callbackToken !== null) headers.set('x-callback-token', callbackToken);
  if (options.proof) headers.set(CODE_REVIEW_ATTEMPT_PROOF_HEADER, options.proof);
  if (options.callbackDelivery) {
    headers.set(CALLBACK_DELIVERY_ATTEMPT_HEADER, String(options.callbackDelivery.attempt));
    headers.set(CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER, String(options.callbackDelivery.limit));
  }
  return new NextRequest(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

function makeParams(reviewId: string): { params: Promise<{ reviewId: string }> } {
  return { params: Promise.resolve({ reviewId }) };
}

function makeReview(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
  return {
    id: REVIEW_ID,
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    platform_integration_id: 'int-1',
    repo_full_name: 'owner/repo',
    pr_number: 1,
    pr_url: 'https://github.com/owner/repo/pull/1',
    pr_title: 'Test PR',
    pr_author: 'author',
    pr_author_github_id: null,
    base_ref: 'main',
    head_ref: 'feature',
    head_sha: 'abc123',
    platform: 'github',
    platform_project_id: null,
    provider_repository_id: null,
    gitlab_instance_url: overrides.platform === 'gitlab' ? 'https://gitlab.com' : null,
    session_id: null,
    cli_session_id: null,
    status: 'running',
    dispatch_reservation_id: null,
    error_message: null,
    terminal_reason: null,
    agent_version: 'v2',
    check_run_id: 12345,
    gitlab_running_status_sha: null,
    gitlab_running_status_attempt_id: null,
    repository_review_instructions_used: false,
    repository_review_instructions_ref: null,
    repository_review_instructions_truncated: false,
    repository_review_instructions_imports: null,
    previous_summary_body: null,
    previous_summary_head_sha: null,
    previous_summary_observed: null,
    manual_config: null,
    manual_operation_key: null,
    review_type: 'standard',
    trigger_source: null,
    council_result: null,
    model: null,
    total_tokens_in: null,
    total_tokens_out: null,
    total_cost_musd: null,
    started_at: '2025-01-01T00:00:00Z',
    completed_at: null,
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeAttempt(
  overrides: Partial<CloudAgentCodeReviewAttempt> = {}
): CloudAgentCodeReviewAttempt {
  return {
    id: '00000000-0000-0000-0000-000000000101',
    code_review_id: REVIEW_ID,
    attempt_number: 1,
    retry_of_attempt_id: null,
    retry_reason: null,
    session_id: null,
    cli_session_id: null,
    execution_id: null,
    analytics_enabled_at_dispatch: null,
    status: 'running',
    error_message: null,
    terminal_reason: null,
    started_at: '2025-01-01T00:00:00Z',
    completed_at: null,
    publication_status: null,
    thread_resolution: null,
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeIntegration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: 'int-1',
    platform_installation_id: 'inst-1',
    platform: 'github',
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    created_by_user_id: null,
    integration_type: 'github_app',
    platform_account_id: null,
    platform_account_login: null,
    permissions: null,
    scopes: null,
    repository_access: null,
    repositories: null,
    repositories_synced_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    metadata: null,
    kilo_requester_user_id: null,
    platform_requester_account_id: null,
    integration_status: 'active',
    suspended_at: null,
    suspended_by: null,
    github_app_type: 'standard',
    github_installation_id: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
    github_authorized_by_user_id: null,
    github_authorized_user_id: null,
    github_authorized_at: null,
    installed_at: '2025-01-01T00:00:00Z',
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function mockGitLabReviewIntegration() {
  mockGetIntegrationById.mockResolvedValue(
    makeIntegration({ platform: 'gitlab', platform_installation_id: null })
  );
}

function mockCreatedInfraRetryFlow(
  overrides: {
    failedAttemptId?: string;
    retryAttemptId?: string;
    sessionId?: string;
    cliSessionId?: string | null;
  } = {}
) {
  const failedAttemptId = overrides.failedAttemptId ?? '00000000-0000-0000-0000-000000000601';
  const retryAttemptId = overrides.retryAttemptId ?? '00000000-0000-0000-0000-000000000602';
  const sessionId = overrides.sessionId ?? 'agent-old';
  const cliSessionId = overrides.cliSessionId ?? null;
  const failedAttempt = makeAttempt({
    id: failedAttemptId,
    status: 'failed',
    session_id: sessionId,
    cli_session_id: cliSessionId,
  });

  mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(failedAttempt);
  mockGetLatestCodeReviewAttempt.mockResolvedValue(failedAttempt);
  mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
    outcome: 'created',
    attempt: makeAttempt({
      id: retryAttemptId,
      attempt_number: 2,
      retry_reason: 'infra_failure',
      retry_of_attempt_id: failedAttemptId,
      status: 'pending',
    }),
  });

  return { failedAttemptId, retryAttemptId, sessionId, cliSessionId };
}

// --- Tests ---

import type { deriveCouncilManifestNonce as deriveCouncilManifestNonceType } from '@/lib/code-reviews/council/finalize-council-result';
import type {
  POST as POSTType,
  isWorkspaceCapacityFailure as isWorkspaceCapacityFailureType,
  getGitHubFailureStatus as getGitHubFailureStatusType,
} from './route';

let POST: typeof POSTType;
let isWorkspaceCapacityFailure: typeof isWorkspaceCapacityFailureType;
let getGitHubFailureStatus: typeof getGitHubFailureStatusType;
let deriveCouncilManifestNonce: typeof deriveCouncilManifestNonceType;
let USAGE_LAG_RECHECK_DELAY_MS: number;
let AUTOMATIC_RETRY_ATTEMPT_LIMIT: number;

beforeEach(async () => {
  jest.clearAllMocks();
  mockAuthState.credential = null;
  defaultCallbackToken = await deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'code-review-status-callback',
    resourceParts: [REVIEW_ID, ''],
  });
  mockUpdateCodeReviewAttemptForCallback.mockImplementation(async params =>
    makeAttempt({
      status: params.status,
      session_id: params.sessionId ?? null,
      cli_session_id: params.cliSessionId ?? null,
      execution_id: params.executionId ?? null,
      error_message: params.errorMessage ?? null,
      terminal_reason: params.terminalReason ?? null,
    })
  );
  mockTransitionCodeReviewCallback.mockImplementation(
    async (params: {
      codeReviewId: string;
      attemptId?: string;
      verifiedAttempt?: unknown;
      status: string;
      sessionId?: string;
      cliSessionId?: string;
      executionId?: string;
      errorMessage?: string;
      terminalReason?: string;
      startedAt?: Date;
      completedAt?: Date;
      parent?: { updates: Record<string, unknown> };
      deferInfraRetryAttempt?: boolean;
      retryAttempt?: { retryReason?: string };
    }) => {
      const attempt = await mockUpdateCodeReviewAttemptForCallback({
        codeReviewId: params.codeReviewId,
        attemptId: params.attemptId,
        verifiedAttempt: params.verifiedAttempt as Parameters<
          typeof mockUpdateCodeReviewAttemptForCallback
        >[0]['verifiedAttempt'],
        status: params.status as Parameters<
          typeof mockUpdateCodeReviewAttemptForCallback
        >[0]['status'],
        sessionId: params.sessionId,
        cliSessionId: params.cliSessionId,
        executionId: params.executionId,
        errorMessage: params.errorMessage,
        terminalReason: params.terminalReason as Parameters<
          typeof mockUpdateCodeReviewAttemptForCallback
        >[0]['terminalReason'],
        startedAt: params.startedAt,
        completedAt: params.completedAt,
      });
      const latestAttempt = await mockGetLatestCodeReviewAttempt(params.codeReviewId);
      if (latestAttempt && attempt.id !== latestAttempt.id) {
        return { outcome: 'stale-attempt', attempt, latestAttempt, committedUsage: null };
      }
      if (params.status === 'running' && attempt.status !== 'running') {
        return {
          outcome: 'attempt-not-claimed',
          attempt,
          latestAttempt,
          committedUsage: null,
        };
      }
      if (params.status !== 'running' && attempt.status !== params.status) {
        return {
          outcome: 'attempt-not-claimed',
          attempt,
          latestAttempt,
          committedUsage: null,
        };
      }
      if (!params.parent) {
        const retryAttemptResult = params.retryAttempt
          ? await mockCreateInfraRetryAttemptIfMissing({
              codeReviewId: params.codeReviewId,
              retryOfAttemptId: attempt.id,
              retryReason: params.retryAttempt.retryReason ?? 'infra_failure',
            })
          : undefined;
        return {
          outcome: 'attempt-updated',
          attempt,
          latestAttempt,
          committedUsage: null,
          ...(retryAttemptResult ? { retryAttemptResult } : {}),
        };
      }
      const parentUpdate = await mockUpdateCodeReviewStatusIfNonTerminal(
        params.codeReviewId,
        params.status,
        params.parent.updates
      );
      if (!parentUpdate?.updated) {
        return { outcome: 'parent-not-claimed', attempt, latestAttempt, committedUsage: null };
      }
      return {
        outcome: 'updated',
        attempt,
        latestAttempt,
        committedUsage: parentUpdate.committedUsage ?? null,
      };
    }
  );
  mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt());
  mockGetCodeReviewAttemptForReview.mockResolvedValue(null);
  mockListCodeReviewAttempts.mockResolvedValue([makeAttempt()]);
  mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
    outcome: 'existing-for-review',
    attempt: makeAttempt({
      id: '00000000-0000-0000-0000-000000000102',
      attempt_number: 2,
      retry_reason: 'infra_failure',
      status: 'pending',
    }),
  });
  mockRetryReviewFresh.mockResolvedValue({ success: true, reviewId: REVIEW_ID });
  mockMintRetryWorkflowToken.mockResolvedValue('retry-workflow-token');
  mockTryDispatchPendingReviews.mockResolvedValue(undefined);
  mockGetBotUserId.mockResolvedValue(null);
  mockGetValidGitLabProjectAccessToken.mockResolvedValue('mock-token');
  mockGetIntegrationById.mockResolvedValue(makeIntegration());
  mockUpdateCheckRun.mockResolvedValue(undefined);
  mockSetCommitStatus.mockResolvedValue(undefined);
  mockResolveGitLabCommitStatusRef.mockImplementation(
    async ({ fallbackRef }: { fallbackRef: string }) => fallbackRef
  );
  mockAddReactionToPR.mockResolvedValue(undefined);
  mockCreatePRComment.mockResolvedValue(undefined);
  mockHasPRCommentWithMarker.mockResolvedValue(false);
  mockCreateMRNote.mockResolvedValue(undefined);
  mockHasMRNoteWithMarker.mockResolvedValue(false);
  mockFindKiloReviewComment.mockResolvedValue({ commentId: 99, body: 'existing body' });
  mockReadKiloReviewCommentIfFresh.mockResolvedValue(null);
  mockCreateGitHubInstallationClientScope.mockReturnValue(mockGitHubClientScope);
  for (const calls of Object.values(mockGitHubAdapterScopes)) calls.length = 0;
  mockUpdateKiloReviewComment.mockResolvedValue(undefined);
  mockFindKiloReviewNote.mockResolvedValue({ noteId: 88, body: 'existing note body' });
  mockObserveKiloReviewNotes.mockResolvedValue({
    complete: true,
    trustedNotes: [
      { noteId: 88, body: VERIFIED_GITLAB_NOTE_BODY, updatedAt: GITLAB_NOTE_UPDATED_AT },
    ],
    otherAuthorMarker: false,
  });
  mockFailCodeReviewAttemptAndParentForMissingPublication.mockResolvedValue('applied');
  mockUpdateKiloReviewNote.mockResolvedValue(undefined);
  mockGetSessionUsageFromBilling.mockResolvedValue(null);
  mockBackfillCodeReviewUsage.mockResolvedValue(undefined);
  mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: true });
  mockSetCodeReviewCouncilResult.mockResolvedValue(undefined);
  mockRecordCodeReviewAttemptPublicationStatus.mockResolvedValue('recorded');
  mockRecordGitLabRunningStatus.mockResolvedValue(undefined);
  mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
    result: 'recorded',
    observation: { kind: 'not_read' },
  });
  const actualCodeReviewLedger = jest.requireActual<typeof codeReviewLedgerModule>(
    '@/lib/code-reviews/code-review-ledger'
  );
  mockSettleCodeReviewLedgerRow.mockImplementation(
    (params: Parameters<typeof codeReviewLedgerModule.settleCodeReviewLedgerRow>[0]) =>
      actualCodeReviewLedger.settleCodeReviewLedgerRow(params)
  );
  mockGetCodeReviewAttemptPublicationStatus.mockResolvedValue(null);
  mockClaimCodeReviewAttemptPublicationOutcome.mockResolvedValue('recorded');
  mockClassifyCodeReviewPublication.mockImplementation((observation: { kind: string }) => {
    if (observation.kind === 'not_applicable') return 'not_applicable';
    if (observation.kind === 'unknown') return 'unknown';
    return 'published';
  });
  mockVerifyBitbucketReviewSummaryForCompletion.mockResolvedValue({
    kind: 'unknown',
    reason: 'summary_read_failed',
  });
  mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({ outcome: 'applied' });
  mockAppendPreviousReviewSummaryHistory.mockImplementation((body: string) => body);
  mockBuildReviewSummaryFooter.mockImplementation(
    (footer: { usage?: unknown; reviewGuidance?: { used: boolean } }) =>
      footer.usage || footer.reviewGuidance?.used ? '\n\nfooter' : ''
  );
  mockAppendReviewSummaryFooter.mockImplementation(
    (body: string, footer: { usage?: unknown; reviewGuidance?: { used: boolean } }) =>
      footer.usage || footer.reviewGuidance?.used ? 'body with footer' : body
  );
  mockDisableCodeReviewForActionRequiredFailure.mockResolvedValue(undefined);
  mockDisableCodeReviewForRepeatedCloneTimeoutsToday.mockResolvedValue(null);
  // Load after the module mocks above are registered so the council persistence write stays mocked.
  ({ deriveCouncilManifestNonce } =
    await import('@/lib/code-reviews/council/finalize-council-result'));
  ({ POST, isWorkspaceCapacityFailure, getGitHubFailureStatus, USAGE_LAG_RECHECK_DELAY_MS } =
    await import('./route'));
  ({ AUTOMATIC_RETRY_ATTEMPT_LIMIT } = await import('@/lib/code-reviews/retry-review'));
});

afterEach(() => {
  jest.useRealTimers();
});

describe('getGitHubFailureStatus', () => {
  it('reads the wrapped adapter status, a raw Octokit status, and nothing else', () => {
    expect(getGitHubFailureStatus({ httpStatus: 404 })).toBe(404);
    expect(getGitHubFailureStatus({ status: 500 })).toBe(500);
    expect(getGitHubFailureStatus(new Error('boom'))).toBeUndefined();
    expect(getGitHubFailureStatus(null)).toBeUndefined();
  });
});

describe('isWorkspaceCapacityFailure', () => {
  it('detects a full-disk failure from the structured subtype or the message', () => {
    expect(
      isWorkspaceCapacityFailure(undefined, 'Workspace setup failed: sandbox storage full')
    ).toBe(true);
    // Orchestrator session-start path reports it inside a "(500)" message.
    expect(
      isWorkspaceCapacityFailure(
        undefined,
        'initiate failed (500): Workspace admission rejected: 1036 MB available below 2048 MB threshold after cleanup'
      )
    ).toBe(true);
  });

  it('ignores unrelated failures', () => {
    expect(isWorkspaceCapacityFailure(undefined, 'The message could not be delivered')).toBe(false);
    expect(isWorkspaceCapacityFailure(undefined, undefined)).toBe(false);
  });
});

describe('POST /api/internal/code-review-status/[reviewId]', () => {
  it.each(['callback', 'billing'] as const)(
    'recovers a late GitLab row before %s gate finalization',
    async mode => {
      const user = await insertTestUser();
      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_user_id: user.id,
          platform: 'gitlab',
          integration_type: 'pat',
          integration_status: 'active',
          metadata: { gitlab_instance_url: 'https://gitlab.example.com/work' },
        })
        .returning();
      try {
        const [review] = await db
          .insert(cloud_agent_code_reviews)
          .values(
            makeReview({
              owned_by_user_id: user.id,
              platform_integration_id: integration.id,
              platform: 'gitlab',
              platform_project_id: 42,
              gitlab_instance_url: null,
              pr_url: 'https://gitlab.example.com/work/owner/repo/-/merge_requests/1',
            })
          )
          .returning();
        mockGetIntegrationById.mockResolvedValue(integration);
        mockGetCodeReviewById.mockResolvedValue(review);
        if (mode === 'callback') {
          const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
          expect(response.status).toBe(200);
        } else {
          const { finalizeCodeReviewBillingFailure } = await import('@/lib/code-reviews/billing');
          await finalizeCodeReviewBillingFailure(review);
        }
        expect(mockSetCommitStatus).toHaveBeenCalledWith(
          'mock-token',
          42,
          'abc123',
          mode === 'callback' ? 'success' : 'failed',
          expect.anything(),
          'https://gitlab.example.com/work'
        );
        const [stored] = await db
          .select({ instance: cloud_agent_code_reviews.gitlab_instance_url })
          .from(cloud_agent_code_reviews)
          .where(eq(cloud_agent_code_reviews.id, review.id));
        expect(stored?.instance).toBe('https://gitlab.example.com/work');
      } finally {
        await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, REVIEW_ID));
        await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    }
  );

  describe('STS callback reads', () => {
    function makeCallbackContext() {
      const proofAttempt = makeAttempt({
        id: STS_ATTEMPT_ID,
        code_review_id: STS_REVIEW_ID,
        status: 'running',
      });
      return {
        review: makeReview({ id: STS_REVIEW_ID, status: 'running' }),
        proofAttempt,
        latestAttempt: proofAttempt,
      };
    }

    it('reads review, proof attempt, and latest attempt in one context query', async () => {
      const contextGate =
        Promise.withResolvers<
          Awaited<ReturnType<typeof codeReviewsDbModule.getCodeReviewCallbackContext>>
        >();
      const contextStarted = Promise.withResolvers<void>();
      mockGetCodeReviewCallbackContext.mockImplementation(() => {
        contextStarted.resolve();
        return contextGate.promise;
      });
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);

      const pendingResponse = POST(
        makeRequest(
          {
            status: 'completed',
            sessionId: 'agent-sts',
            lastAssistantMessageText: 'Review complete.',
          },
          { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
        ),
        makeParams(STS_REVIEW_ID)
      );
      await contextStarted.promise;

      expect(mockGetCodeReviewCallbackContext).toHaveBeenCalledWith(STS_REVIEW_ID, STS_ATTEMPT_ID);
      expect(mockGetCodeReviewAttemptForReview).not.toHaveBeenCalled();
      expect(mockGetCodeReviewById).not.toHaveBeenCalled();
      expect(mockGetLatestCodeReviewAttempt).not.toHaveBeenCalled();

      contextGate.resolve(makeCallbackContext());
      const response = await pendingResponse;

      expect(response.status).toBe(200);
      expect(mockGetCodeReviewCallbackContext).toHaveBeenCalledTimes(1);
      expect(mockGetCodeReviewAttemptForReview).not.toHaveBeenCalled();
      expect(mockGetCodeReviewById).not.toHaveBeenCalled();
      // The transition callback mock performs its own latest-attempt read. A
      // second call would mean authorization regressed to a split read.
      expect(mockGetLatestCodeReviewAttempt).toHaveBeenCalledTimes(1);
    });

    it('returns 401 when the proof attempt row is missing before parsing an invalid body', async () => {
      mockGetCodeReviewCallbackContext.mockResolvedValue(null);
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);
      const request = makeRequest(
        { status: 'unknown' },
        { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
      );

      const response = await POST(request, makeParams(STS_REVIEW_ID));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
      expect(request.bodyUsed).toBe(false);
      expect(mockGetCodeReviewAttemptForReview).not.toHaveBeenCalled();
      expect(mockGetCodeReviewById).not.toHaveBeenCalled();
      expect(mockGetLatestCodeReviewAttempt).not.toHaveBeenCalled();
    });

    it('surfaces a rejected callback context read as 500', async () => {
      mockGetCodeReviewCallbackContext.mockRejectedValue(new Error('callback context read failed'));
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);

      const response = await POST(
        makeRequest(
          { status: 'running' },
          { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
        ),
        makeParams(STS_REVIEW_ID)
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        error: 'Failed to process status update',
      });
    });

    it('returns 400 for an invalid payload after proof verification', async () => {
      const proofAttempt = makeAttempt({
        id: STS_ATTEMPT_ID,
        code_review_id: STS_REVIEW_ID,
        status: 'running',
      });
      mockGetCodeReviewCallbackContext.mockResolvedValue({
        review: makeReview({ id: STS_REVIEW_ID, status: 'running' }),
        proofAttempt,
        latestAttempt: proofAttempt,
      });
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);

      const response = await POST(
        makeRequest(
          { status: 'unknown' },
          { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
        ),
        makeParams(STS_REVIEW_ID)
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid callback payload' });
      expect(mockGetCodeReviewCallbackContext).toHaveBeenCalledTimes(1);
    });

    it('fails closed before any database read when the proof is invalid', async () => {
      mockGetCodeReviewCallbackContext.mockResolvedValue(makeCallbackContext());
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, '00000000-0000-4000-8000-000000000799');

      const response = await POST(
        makeRequest(
          { status: 'running' },
          { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
        ),
        makeParams(STS_REVIEW_ID)
      );

      expect(response.status).toBe(401);
      expect(mockGetCodeReviewCallbackContext).not.toHaveBeenCalled();
      expect(mockGetCodeReviewAttemptForReview).not.toHaveBeenCalled();
      expect(mockGetCodeReviewById).not.toHaveBeenCalled();
      expect(mockGetLatestCodeReviewAttempt).not.toHaveBeenCalled();
    });
  });

  describe('analytics completion callbacks', () => {
    it('rejects invalid callback payloads at runtime', async () => {
      const proofAttempt = makeAttempt({
        id: STS_ATTEMPT_ID,
        code_review_id: STS_REVIEW_ID,
        status: 'running',
      });
      mockGetCodeReviewCallbackContext.mockResolvedValue({
        review: makeReview({ id: STS_REVIEW_ID, status: 'running' }),
        proofAttempt,
        latestAttempt: proofAttempt,
      });
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);

      const response = await POST(
        makeRequest(
          { status: 'unknown' },
          { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
        ),
        makeParams(STS_REVIEW_ID)
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid callback payload' });
      expect(mockGetCodeReviewById).not.toHaveBeenCalled();
    });

    it.each([
      ['critical', 'critical', 'failure'],
      ['warning', 'critical', 'success'],
      ['warning', 'warning', 'failure'],
      ['suggestion', 'all', 'failure'],
      ['critical', 'off', 'success'],
    ])(
      'gates a %s finding under the %s threshold as %s when the agent reports a pass',
      async (severity, gateThreshold, conclusion) => {
        const user = await insertTestUser();
        await db.insert(agent_configs).values({
          owned_by_user_id: user.id,
          agent_type: 'code_review',
          platform: 'github',
          config: { gate_threshold: gateThreshold },
          is_enabled: true,
          created_by: user.id,
        });
        try {
          mockGetCodeReviewById.mockResolvedValue(makeReview({ owned_by_user_id: user.id }));
          mockGetIntegrationById.mockResolvedValue(makeIntegration({ owned_by_user_id: user.id }));
          mockGetLatestCodeReviewAttempt.mockResolvedValue(
            makeAttempt({ analytics_enabled_at_dispatch: true })
          );
          const manifest = {
            schemaVersion: 1,
            taxonomyVersion: 1,
            change: { type: 'feature', impact: 'medium', complexity: 'high', confidence: 'high' },
            findings: [{ severity, category: 'correctness', securityClass: null }],
          };

          const response = await POST(
            makeRequest({
              status: 'completed',
              sessionId: 'agent-session',
              gateResult: 'pass',
              lastAssistantMessageText: `Done.\n<!-- kilo-review-analytics:v1 ${JSON.stringify(manifest)} -->`,
            }),
            makeParams(REVIEW_ID)
          );

          expect(response.status).toBe(200);
          expect(mockUpdateCheckRun.mock.calls.at(-1)?.[4]).toMatchObject({ conclusion });
        } finally {
          await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, user.id));
          await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
        }
      }
    );

    it('finalizes an enrolled captured result before provider side effects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const attempt = makeAttempt({ analytics_enabled_at_dispatch: true });
      mockGetLatestCodeReviewAttempt.mockResolvedValue(attempt);
      const marker =
        '<!-- kilo-review-analytics:v1 {"schemaVersion":1,"taxonomyVersion":1,"change":{"type":"feature","impact":"medium","complexity":"high","confidence":"high"},"findings":[{"severity":"warning","category":"correctness","securityClass":null}]} -->';

      const response = await POST(
        makeRequest({
          status: 'completed',
          sessionId: 'agent-session',
          lastAssistantMessageText: `Review complete.\n${marker}`,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockFinalizeCompletedCodeReviewWithAnalytics).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          capture: expect.objectContaining({
            status: 'captured',
            manifest: expect.objectContaining({ findings: [expect.any(Object)] }),
          }),
        })
      );
      expect(mockUpdateCodeReviewAttemptForCallback).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).toHaveBeenCalled();
    });

    it.each([
      ['missing', { lastAssistantMessageText: 'Review complete.' }],
      ['invalid', { lastAssistantMessageText: '<!-- kilo-review-analytics:v1 {bad-json} -->' }],
      [
        'omitted',
        {
          lastAssistantMessageTextTruncation: {
            originalUtf8ByteLength: 200000,
            retainedUtf8ByteLength: 0,
          },
        },
      ],
    ] as const)('maps assistant output to %s coverage', async (expectedStatus, payload) => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );

      await POST(makeRequest({ status: 'completed', ...payload }), makeParams(REVIEW_ID));

      expect(mockFinalizeCompletedCodeReviewWithAnalytics).toHaveBeenCalledWith(
        expect.objectContaining({ capture: { status: expectedStatus } })
      );
    });

    it('ignores stale analytics enrollment on Bitbucket completion', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          platform: 'bitbucket',
          check_run_id: null,
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          platform: 'bitbucket',
          integration_type: 'workspace_access_token',
          platform_installation_id: null,
        })
      );

      const response = await POST(
        makeRequest({
          status: 'completed',
          sessionId: 'agent-bitbucket',
          lastAssistantMessageText:
            '<!-- kilo-review-analytics:v1 {"schemaVersion":1,"taxonomyVersion":1} -->',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockFinalizeCompletedCodeReviewWithAnalytics).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ codeReviewId: REVIEW_ID, status: 'completed' })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.any(Object)
      );
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
    });

    it('does not replay provider completion side effects for analytics repair', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'completed', analytics_enabled_at_dispatch: true })
      );
      mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({ outcome: 'repaired' });

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('returns 500 for an analytics repair whose publication write failed without replaying effects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'completed', analytics_enabled_at_dispatch: true })
      );
      mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({ outcome: 'repaired' });
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'write_failed',
        observation: { kind: 'not_read' },
      });

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ reviewId: REVIEW_ID, platform: 'github' })
      );
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
    });
  });

  describe('normalization', () => {
    it('maps interrupted status to cancelled with interrupted terminal reason', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({ status: 'interrupted', errorMessage: 'User interrupted' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({
          errorMessage: 'User interrupted',
          terminalReason: 'interrupted',
        })
      );
    });

    it('preserves failed status for billing errors', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits: $1 minimum required',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'Insufficient credits: $1 minimum required',
          terminalReason: 'billing',
        })
      );
    });

    it('reclassifies interrupted billing errors as failed with billing reason', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'interrupted',
          errorMessage: 'This is a paid model. To use paid models, you need to add credits.',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'This is a paid model. To use paid models, you need to add credits.',
          terminalReason: 'billing',
        })
      );
    });

    it('infers billing terminalReason for failed status with billing error message', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Add credits to continue, or switch to a free model',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'Add credits to continue, or switch to a free model',
          terminalReason: 'billing',
        })
      );
    });

    it.each([
      'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
      'Payment Required: [BYOK] Your API account has insufficient funds. Please check your billing details with your API provider.',
      'Payment required to continue running this model.',
    ])('infers expanded billing terminalReason for %s', async errorMessage => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage,
          terminalReason: 'billing',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
    });

    it('infers BYOK invalid-key callbacks as action-required failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage:
            '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration.',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          terminalReason: 'byok_invalid_key',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: { type: 'user', id: 'user-1', userId: 'user-1' },
          platform: 'github',
          reviewId: REVIEW_ID,
          reason: 'byok_invalid_key',
        })
      );
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'action_required',
          output: expect.objectContaining({ title: 'Code Reviewer disabled: BYOK key issue' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('infers BYOK permission callbacks as action-required failures', async () => {
      const errorMessage =
        'Forbidden: [BYOK] Your API key does not have permission to access this model. Please check your API key permissions.';
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          terminalReason: 'byok_invalid_key',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'byok_invalid_key',
          errorMessage,
        })
      );
    });

    it('infers GitLab project-access callbacks as action-required failures', async () => {
      const errorMessage =
        'Dispatch failed: Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          terminalReason: 'gitlab_project_access_required',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: { type: 'user', id: 'user-1', userId: 'user-1' },
          platform: 'gitlab',
          reviewId: REVIEW_ID,
          platformProjectId: 42,
          reason: 'gitlab_project_access_required',
          errorMessage,
        })
      );
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({
          description: 'Code Reviewer disabled: GitLab token setup required',
        }),
        'https://gitlab.com'
      );
    });

    it('uses Bitbucket action-required config without GitHub provider mutation', async () => {
      const errorMessage =
        'prepareSession failed: Selected model is not available for this cloud agent session';
      mockGetBotUserId.mockResolvedValue('bitbucket-review-bot');
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
          platform: 'bitbucket',
          check_run_id: null,
        })
      );
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          platform: 'bitbucket',
          integration_type: 'workspace_access_token',
          platform_installation_id: null,
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith({
        owner: {
          type: 'org',
          id: '123e4567-e89b-12d3-a456-426614174099',
          userId: 'bitbucket-review-bot',
        },
        platform: 'bitbucket',
        reviewId: REVIEW_ID,
        platformProjectId: null,
        reason: 'selected_model_unavailable',
        errorMessage,
      });
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
    });

    it('infers selected-model-unavailable callbacks as action-required failures', async () => {
      const errorMessage =
        'prepareSession failed (400): {"error":{"message":"Selected model is not available for this cloud agent session","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"prepareSession"}}}';
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          errorMessage,
          terminalReason: 'selected_model_unavailable',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage,
          terminalReason: 'selected_model_unavailable',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: { type: 'user', id: 'user-1', userId: 'user-1' },
          platform: 'github',
          reviewId: REVIEW_ID,
          reason: 'selected_model_unavailable',
          errorMessage,
        })
      );
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'action_required',
          output: expect.objectContaining({ title: 'Code Reviewer disabled: model unavailable' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    });

    it('infers model-not-allowed callbacks as action-required failures', async () => {
      const errorMessage =
        'prepareSession failed (400): {"error":{"message":"Not Found: The requested model is not allowed for your team.","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"prepareSession"}}}';
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage,
          terminalReason: 'selected_model_unavailable',
        })
      );
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'selected_model_unavailable',
          errorMessage,
        })
      );
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'action_required',
          output: expect.objectContaining({ title: 'Code Reviewer disabled: model unavailable' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it.each([
      'No allowed providers are specified.',
      'No allowed providers are available for the selected model.',
      'Not Found: {"error":"No eligible provider can serve the selected model.","error_type":"provider_not_allowed","message":"No eligible provider can serve the selected model. Select another model or update the provider routing settings."}',
      'No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy',
    ])(
      'infers provider-policy callbacks as selected-model action-required failures',
      async errorMessage => {
        mockGetCodeReviewById.mockResolvedValue(makeReview());

        const response = await POST(
          makeRequest({
            status: 'failed',
            errorMessage,
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
          REVIEW_ID,
          'failed',
          expect.objectContaining({
            errorMessage,
            terminalReason: 'selected_model_unavailable',
          })
        );
        expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
        expect(mockRetryReviewFresh).not.toHaveBeenCalled();
        expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
          expect.objectContaining({
            reason: 'selected_model_unavailable',
            errorMessage,
          })
        );
      }
    );

    it('infers GitHub installation and IP allow-list callback failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage:
            'Dispatch failed: GitHub token or active app installation required for this repository (no_installation_found)',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenLastCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'github_installation_required' })
      );

      jest.clearAllMocks();
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewAttemptForCallback.mockImplementation(async params =>
        makeAttempt({
          status: params.status,
          error_message: params.errorMessage ?? null,
          terminal_reason: params.terminalReason ?? null,
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt());
      mockGetIntegrationById.mockResolvedValue(makeIntegration());
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: true });
      mockDisableCodeReviewForActionRequiredFailure.mockResolvedValue(undefined);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage:
            'Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 192.0.2.1 is not permitted.',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenLastCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'github_ip_allow_list' })
      );
    });

    it('keeps interrupted non-billing callbacks as cancelled', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'interrupted',
          errorMessage: 'User cancelled the review',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({
          errorMessage: 'User cancelled the review',
          terminalReason: 'interrupted',
        })
      );
    });

    it('reclassifies failed model-not-found callbacks as cancelled while preserving dashboard diagnostics', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue(null);
      const diagnostics = {
        requestedModel: 'kilo/retired-model',
        availableModelCount: 3,
        availableModels: ['vendor/alpha', 'vendor/beta', 'vendor/gamma'],
        suggestedModels: ['vendor/alpha', 'vendor/beta'],
        suggestionSource: 'fuzzy',
      };
      const detailedErrorMessage =
        'Model not found: kilo/retired-model. Available runtime models: 3. Closest matches: vendor/alpha, vendor/beta.';

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent_runtime_model_diagnostics',
          errorMessage: detailedErrorMessage,
          modelNotFoundRuntimeDiagnostics: diagnostics,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'cancelled',
          errorMessage: detailedErrorMessage,
          terminalReason: 'model_not_found',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({
          errorMessage: detailedErrorMessage,
          terminalReason: 'model_not_found',
        })
      );
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'Code review runtime model not found',
        expect.objectContaining({
          level: 'warning',
          tags: expect.objectContaining({
            source: 'code-review-runtime-model-not-found',
            review_id: REVIEW_ID,
            cloud_agent_session_id: 'agent_runtime_model_diagnostics',
          }),
          extra: expect.objectContaining({
            requestedModel: 'kilo/retired-model',
            availableModelCount: 3,
            availableModels: ['vendor/alpha', 'vendor/beta', 'vendor/gamma'],
            suggestedModels: ['vendor/alpha', 'vendor/beta'],
            suggestionSource: 'fuzzy',
          }),
        })
      );
      const publicOutputs = JSON.stringify({
        githubCheck: mockUpdateCheckRun.mock.calls,
        githubSummary: mockCreatePRComment.mock.calls,
        gitlabStatus: mockSetCommitStatus.mock.calls,
        gitlabSummary: mockCreateMRNote.mock.calls,
      });
      expect(publicOutputs).not.toContain('vendor/alpha');
      expect(publicOutputs).not.toContain('Available runtime models');
      expect(publicOutputs).not.toContain('retired-model');
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
    });

    it('recognizes model-not-found messages case-insensitively but not generic not-found messages', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'MODEL NOT FOUND: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenLastCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({ terminalReason: 'model_not_found' })
      );

      jest.clearAllMocks();
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewAttemptForCallback.mockImplementation(async params =>
        makeAttempt({
          status: params.status,
          error_message: params.errorMessage ?? null,
          terminal_reason: params.terminalReason ?? null,
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt());
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: true });
      mockGetIntegrationById.mockResolvedValue(makeIntegration());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Repository not found after execution exceeded maximum runtime',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenLastCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: undefined })
      );
    });

    it('preserves explicit terminalReason when already set', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits: $1 minimum required',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          terminalReason: 'billing',
        })
      );
    });
  });

  describe('terminal_reason persistence', () => {
    it('passes terminalReason to updateCodeReviewStatusIfNonTerminal', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Execution exceeded maximum runtime',
          terminalReason: 'timeout',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'timeout' })
      );
    });

    it('persists upstream_error for a prepareSession 500 Authentication unavailable callback', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage:
            'prepareSession failed (500): {"error":{"message":"Authentication unavailable","code":-32603,"data":{"code":"INTERNAL_SERVER_ERROR","httpStatus":500,"path":"prepareSession"}}}',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'upstream_error' })
      );
    });

    it('accepts sandbox_error terminalReason', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Execution exceeded maximum runtime',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
    });

    it('handles missing terminalReason gracefully', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.objectContaining({ terminalReason: undefined })
      );
    });

    it('persists a user cancellation with the caller terminal reason', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'cancelled',
          errorMessage: 'Review cancelled: Cancelled by user',
          terminalReason: 'user_cancelled',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({ terminalReason: 'user_cancelled' })
      );
    });

    it('keeps a superseded cancellation when a user cancellation arrives later', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'cancelled', terminal_reason: 'superseded' })
      );

      const response = await POST(
        makeRequest({
          status: 'cancelled',
          errorMessage: 'Review cancelled: Cancelled by user',
          terminalReason: 'user_cancelled',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Review already in terminal state',
        currentStatus: 'cancelled',
        terminalReason: 'superseded',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('derives the terminal reason from the structured failure payload', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'Agent wrapper failed while processing the message',
          failure: { stage: 'agent_activity', code: 'wrapper_error_after_activity' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', terminalReason: 'wrapper_failed' })
      );
    });

    it('keeps rate limiting distinct from generic assistant failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'Assistant request was rate limited',
          failure: { code: 'assistant_error', message: 'Assistant request was rate limited' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', terminalReason: 'assistant_rate_limited' })
      );
    });

    it('classifies a compute account limit separately from the container limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const errorMessage =
        'The AWS account reached an EC2 quota limit (volumes, vCPU, instances, IP addresses or Spot capacity). Free unused resources or request a quota increase in the AWS account, then try again.';

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage,
          failure: {
            stage: 'pre_dispatch',
            code: 'compute_account_limit_reached',
            message:
              'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          terminalReason: 'compute_account_limit_reached',
        })
      );
    });

    it('records a confirmed account quota separately from an unattributed rate limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'The usage limit for this account is reached. Try again later',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            assistantReason: 'account_quota_exceeded',
            message: 'The usage limit for this account is reached. Try again later',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          terminalReason: 'assistant_account_quota_exceeded',
        })
      );
    });

    it.each([
      {
        assistantReason: 'rate_limited',
        providerOwnership: 'byok',
        terminalReason: 'assistant_rate_limited_byok',
      },
      {
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
        terminalReason: 'assistant_rate_limited_managed',
      },
      {
        assistantReason: 'rate_limited',
        providerOwnership: 'unknown',
        terminalReason: 'assistant_rate_limited',
      },
      {
        assistantReason: 'provider_authentication',
        providerOwnership: 'byok',
        terminalReason: 'byok_invalid_key',
      },
      {
        assistantReason: 'provider_authentication',
        providerOwnership: 'managed',
        terminalReason: 'assistant_unauthorized',
      },
    ] as const)(
      'records $terminalReason on the status-update event for $assistantReason/$providerOwnership',
      async ({ assistantReason, providerOwnership, terminalReason }) => {
        mockGetCodeReviewById.mockResolvedValue(makeReview());
        const errorMessage =
          assistantReason === 'provider_authentication'
            ? 'Assistant request was not authorized'
            : 'Assistant request was rate limited';

        await POST(
          makeRequest({
            cloudAgentSessionId: 'agent_1',
            status: 'failed',
            errorMessage,
            failure: {
              code: 'assistant_error',
              assistantReason,
              providerOwnership,
              message: errorMessage,
            },
          }),
          makeParams(REVIEW_ID)
        );

        const logExceptInTest = (
          jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
            logExceptInTest: jest.Mock;
          }
        ).logExceptInTest;
        expect(logExceptInTest).toHaveBeenCalledWith(
          '[code-review-status] Received status update',
          expect.objectContaining({ status: 'failed', terminalReason })
        );
      }
    );

    it.each(['byok', 'managed', 'unknown', undefined] as const)(
      'handles invalid-request callback ownership %s without disabling reviews',
      async providerOwnership => {
        const retryFlow = mockCreatedInfraRetryFlow();
        mockGetCodeReviewById.mockResolvedValue(makeReview({ session_id: retryFlow.sessionId }));
        const byok = providerOwnership === 'byok';
        const errorMessage = byok
          ? 'Your provider rejected the request. Check your provider account and settings.'
          : 'Assistant request was invalid';
        const terminalReason = byok
          ? 'assistant_invalid_request_byok'
          : 'assistant_invalid_request';

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            errorMessage,
            failure: {
              code: 'assistant_error',
              assistantReason: 'invalid_request',
              providerOwnership,
              message: errorMessage,
            },
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'failed', terminalReason })
        );
        expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
        if (byok) {
          expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
          expect(mockRetryReviewFresh).not.toHaveBeenCalled();
          expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
            REVIEW_ID,
            'failed',
            expect.objectContaining({ terminalReason })
          );
          expect(mockUpdateCheckRun).toHaveBeenCalledWith(
            'inst-1',
            'owner',
            'repo',
            12345,
            expect.objectContaining({
              conclusion: 'failure',
              output: expect.objectContaining({
                title: 'Kilo Code Review request rejected by your provider',
                summary: errorMessage,
              }),
            }),
            'standard',
            'int-1',
            'workflow'
          );
          expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
            'inst-1',
            'owner',
            'repo',
            99,
            expect.stringContaining('Your provider rejected the request.'),
            'standard',
            'int-1',
            'workflow'
          );
        } else {
          await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
          expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
            codeReviewId: REVIEW_ID,
            retryOfAttemptId: retryFlow.failedAttemptId,
            retryReason: 'infra_failure',
          });
          expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
            sessionId: retryFlow.sessionId,
            reason: errorMessage,
            failedAttemptId: retryFlow.failedAttemptId,
            retryAttemptId: retryFlow.retryAttemptId,
            authToken: 'retry-workflow-token',
          });
          expect(mockUpdateCheckRun).not.toHaveBeenCalled();
        }
      }
    );

    it('accepts explicit assistant_invalid_request_byok without a fresh retry or action-required disable', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const response = await POST(
        makeRequest({
          status: 'failed',
          terminalReason: 'assistant_invalid_request_byok',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'assistant_invalid_request_byok' })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
    });

    // cloud-agent-next projects the raw provider body down to 'Assistant request
    // was not authorized' before the callback, so the message-based BYOK
    // detection can never fire. Ownership on the structured failure is the only
    // signal that routes this onto the actionable disable + email path.
    it('routes a structured BYOK provider-authentication failure to the actionable path', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'Assistant request was not authorized',
          failure: {
            code: 'assistant_error',
            assistantReason: 'provider_authentication',
            providerOwnership: 'byok',
            message: 'Assistant request was not authorized',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', terminalReason: 'byok_invalid_key' })
      );
      expect(mockDisableCodeReviewForActionRequiredFailure).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'byok_invalid_key' })
      );
    });

    it('keeps a managed provider-authentication failure generic and non-actionable', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'Assistant request was not authorized',
          failure: {
            code: 'assistant_error',
            assistantReason: 'provider_authentication',
            providerOwnership: 'managed',
            message: 'Assistant request was not authorized',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', terminalReason: 'assistant_unauthorized' })
      );
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
    });

    // model_missing arrives with the generic message 'No model was selected',
    // which the message-based model-not-found check cannot match. Without the
    // structured path re-applying normalization the row would stay 'failed' and
    // the customer would get generic copy instead of the actionable message.
    it('normalizes status to cancelled for a structured model_missing failure', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          errorMessage: 'No model was selected',
          failure: { stage: 'pre_dispatch', code: 'model_missing' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'cancelled', terminalReason: 'model_not_found' })
      );
    });

    // errorMessage is deliberately omitted. The real payment_required safe
    // message contains 'insufficient credits', which the earlier text-based
    // billing heuristic matches, so including it would set terminalReason before
    // the structured branch runs and the assertion would pass even if the
    // payment_required mapping were deleted.
    it('normalizes status to failed for a structured payment_required failure', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'interrupted',
          failure: { code: 'payment_required' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', terminalReason: 'billing' })
      );
    });
  });

  describe('attempt tracking and infra retry', () => {
    it('records running callbacks on the current attempt', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'queued' }));

      await POST(
        makeRequest({
          status: 'running',
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          status: 'running',
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'running',
        expect.objectContaining({
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        })
      );
    });

    it('passes the latest attempt read as the verified attempt for its explicit callback', async () => {
      const verifiedAttemptId = '00000000-0000-4000-8000-000000000515';
      const latestAttempt = makeAttempt({ id: verifiedAttemptId, status: 'running' });
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetLatestCodeReviewAttempt.mockResolvedValue(latestAttempt);
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({ id: verifiedAttemptId, status: 'failed' })
      );
      const callbackToken = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-status-callback',
        resourceParts: [REVIEW_ID, verifiedAttemptId],
      });

      const response = await POST(
        makeRequest(
          {
            status: 'failed',
            terminalReason: 'billing',
            errorMessage: 'Insufficient credits',
          },
          { attemptId: verifiedAttemptId, callbackToken }
        ),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId: verifiedAttemptId,
          verifiedAttempt: latestAttempt,
        })
      );
    });

    it('passes the STS proof attempt as the verified attempt when a newer attempt is latest', async () => {
      const reviewId = '00000000-0000-4000-8000-000000000591';
      const verifiedAttemptId = '00000000-0000-4000-8000-000000000592';
      const proofAttempt = makeAttempt({
        id: verifiedAttemptId,
        code_review_id: reviewId,
        status: 'running',
      });
      const laterAttempt = makeAttempt({
        id: '00000000-0000-4000-8000-000000000593',
        code_review_id: reviewId,
        status: 'failed',
      });
      mockGetCodeReviewCallbackContext.mockResolvedValue({
        review: makeReview({ id: reviewId, status: 'running', session_id: 'agent-sts' }),
        proofAttempt,
        latestAttempt: laterAttempt,
      });
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(proofAttempt);
      mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
      const proof = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-attempt-proof',
        resourceParts: [reviewId, verifiedAttemptId],
      });

      const response = await POST(
        makeRequest(
          {
            status: 'failed',
            terminalReason: 'billing',
            errorMessage: 'Insufficient credits',
          },
          { reviewId, attemptId: verifiedAttemptId, callbackToken: null, proof }
        ),
        makeParams(reviewId)
      );

      expect(response.status).toBe(200);
      expect(mockGetCodeReviewCallbackContext).toHaveBeenCalledWith(reviewId, verifiedAttemptId);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId: verifiedAttemptId,
          verifiedAttempt: proofAttempt,
        })
      );
    });

    it('posts one GitLab running status for the two running callbacks of an attempt', async () => {
      const queuedReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'queued',
        started_at: null,
        gitlab_running_status_sha: null,
      });
      const runningReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'running',
        session_id: 'agent-current',
        // The first callback's post was confirmed by GitLab for this attempt.
        gitlab_running_status_sha: 'abc123',
        gitlab_running_status_attempt_id: '00000000-0000-0000-0000-000000000101',
      });
      mockGetCodeReviewById
        .mockResolvedValueOnce(queuedReview)
        .mockResolvedValueOnce(runningReview);
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'running', session_id: 'agent-current' })
      );

      // The orchestrator posts running before session preparation...
      const first = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));
      expect(first.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId: '00000000-0000-0000-0000-000000000101',
        sha: 'abc123',
      });

      // ...and again after it with the session. GitLab has no running -> running
      // transition, so that callback must not post a second status.
      const second = await POST(
        makeRequest({
          status: 'running',
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        }),
        makeParams(REVIEW_ID)
      );
      expect(second.status).toBe(200);

      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'running',
        expect.objectContaining({ description: 'Kilo Code Review in progress' }),
        'https://gitlab.com'
      );
      // The later callback still records the session metadata.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenLastCalledWith(
        REVIEW_ID,
        'running',
        expect.objectContaining({
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        })
      );
    });

    it('retries the GitLab running post when the first post failed', async () => {
      const queuedReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'queued',
        started_at: null,
        gitlab_running_status_sha: null,
      });
      const runningReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'running',
        session_id: 'agent-current',
        // The failed first post wrote no confirmation.
        gitlab_running_status_sha: null,
      });
      mockGetCodeReviewById
        .mockResolvedValueOnce(queuedReview)
        .mockResolvedValueOnce(runningReview);
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'running', session_id: 'agent-current' })
      );
      mockSetCommitStatus.mockRejectedValueOnce(new Error('GitLab set commit status failed: 409'));

      const first = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));
      expect(first.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);

      const second = await POST(
        makeRequest({
          status: 'running',
          sessionId: 'agent-current',
          cliSessionId: 'ses_current',
        }),
        makeParams(REVIEW_ID)
      );
      expect(second.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(2);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledTimes(1);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId: '00000000-0000-0000-0000-000000000101',
        sha: 'abc123',
      });
    });

    it('keeps the confirmation write failure free of bound identifiers', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'queued',
        started_at: null,
        head_sha: 'invented-sha-9c1f',
        gitlab_running_status_sha: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'running' }));
      mockRecordGitLabRunningStatus.mockRejectedValueOnce(
        new Error(`write failed for ${REVIEW_ID} ${review.head_sha}: sensitive-write-detail`)
      );

      const response = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Failed to record GitLab running status',
        { reason: 'write_failed' }
      );
      const stableCall = logExceptInTest.mock.calls.find(
        ([message]) => message === '[code-review-status] Failed to record GitLab running status'
      );
      expect(JSON.stringify(stableCall)).not.toContain(REVIEW_ID);
      expect(JSON.stringify(stableCall)).not.toContain('invented-sha-9c1f');
      expect(JSON.stringify(stableCall)).not.toContain('sensitive-write-detail');
    });

    it('does not log a status update when GitLab accepts a duplicate', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'queued',
        started_at: null,
        repo_full_name: 'invented-org/invented-repo',
        pr_number: 4242,
        head_sha: 'invented-sha-7b21',
        gitlab_running_status_sha: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'running' }));
      mockSetCommitStatus.mockResolvedValueOnce('already-running');

      const response = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId: '00000000-0000-0000-0000-000000000101',
        sha: 'invented-sha-7b21',
      });

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      const serialized = JSON.stringify(logExceptInTest.mock.calls);
      expect(serialized).not.toContain('invented-org/invented-repo');
      expect(serialized).not.toContain('4242');
    });

    it('posts running for a migrated merge-commit head after the old commit ran', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          platform: 'gitlab',
          platform_project_id: 42,
          check_run_id: null,
          status: 'running',
          session_id: 'agent-current',
          head_sha: 'merge-sha',
          // The old commit's status was confirmed running before the migration.
          gitlab_running_status_sha: 'old-sha',
          gitlab_running_status_attempt_id: '00000000-0000-0000-0000-000000000101',
        })
      );
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'running', session_id: 'agent-current' })
      );

      const response = await POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
      expect(mockSetCommitStatus.mock.calls[0]?.slice(0, 4)).toEqual([
        'mock-token',
        42,
        'merge-sha',
        'running',
      ]);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId: '00000000-0000-0000-0000-000000000101',
        sha: 'merge-sha',
      });
    });

    it('posts for a retry after a delayed confirmation from the attempt it replaced', async () => {
      const replacedAttemptId = '00000000-0000-0000-0000-0000000001a1';
      const retryAttemptId = '00000000-0000-0000-0000-0000000002b2';
      const retryAttempt = makeAttempt({
        id: retryAttemptId,
        attempt_number: 2,
        retry_of_attempt_id: replacedAttemptId,
        retry_reason: 'user_retry',
        status: 'running',
        session_id: 'agent-retry',
      });
      // The retry was reset and its first post failed, so it wrote no confirmation.
      const resetReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'running',
        session_id: 'agent-retry',
        gitlab_running_status_sha: null,
        gitlab_running_status_attempt_id: null,
      });
      // The replaced attempt's confirmation write landed after the reset. Its
      // commit matches head, but GitLab still shows pending for the retry.
      const delayedConfirmationReview = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        status: 'running',
        session_id: 'agent-retry',
        gitlab_running_status_sha: 'abc123',
        gitlab_running_status_attempt_id: replacedAttemptId,
      });
      mockGetCodeReviewById
        .mockResolvedValueOnce(resetReview)
        .mockResolvedValueOnce(delayedConfirmationReview);
      mockGitLabReviewIntegration();
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(retryAttempt);
      mockGetLatestCodeReviewAttempt.mockResolvedValue(retryAttempt);
      mockSetCommitStatus.mockRejectedValueOnce(new Error('GitLab set commit status failed: 409'));

      const first = await POST(
        makeRequest({ status: 'running', sessionId: 'agent-retry' }),
        makeParams(REVIEW_ID)
      );
      expect(first.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
      expect(mockRecordGitLabRunningStatus).not.toHaveBeenCalled();

      const second = await POST(
        makeRequest({
          status: 'running',
          sessionId: 'agent-retry',
          cliSessionId: 'ses_retry',
        }),
        makeParams(REVIEW_ID)
      );
      expect(second.status).toBe(200);
      expect(mockSetCommitStatus).toHaveBeenCalledTimes(2);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledTimes(1);
      expect(mockRecordGitLabRunningStatus).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId: retryAttemptId,
        sha: 'abc123',
      });
    });

    it('retries a first SIGTERM infra failure without marking parent terminal', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-old' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000201',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000201',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'created',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000202',
          attempt_number: 2,
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000201',
          status: 'pending',
        }),
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          retryOfAttemptId: '00000000-0000-0000-0000-000000000201',
        })
      );
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: 'agent-old',
        reason: 'Container shutdown: SIGTERM',
        failedAttemptId: '00000000-0000-0000-0000-000000000201',
        retryAttemptId: '00000000-0000-0000-0000-000000000202',
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('retries a wrapper version mismatch infra failure without marking parent terminal', async () => {
      const errorMessage = 'Wrapper version mismatch after startup: expected 2.0.0, got 1.9.9';

      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-wrapper-mismatch-old' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000203',
          status: 'failed',
          session_id: 'agent-wrapper-mismatch-old',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000203',
          status: 'failed',
          session_id: 'agent-wrapper-mismatch-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'created',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000204',
          attempt_number: 2,
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000203',
          status: 'pending',
        }),
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-wrapper-mismatch-old',
          errorMessage,
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          retryOfAttemptId: '00000000-0000-0000-0000-000000000203',
        })
      );
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: 'agent-wrapper-mismatch-old',
        reason: errorMessage,
        failedAttemptId: '00000000-0000-0000-0000-000000000203',
        retryAttemptId: '00000000-0000-0000-0000-000000000204',
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('retries an unclassified failed callback without marking parent terminal', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000205',
        retryAttemptId: '00000000-0000-0000-0000-000000000206',
        sessionId: 'agent-unclassified-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage: 'Unexpected backend failure while publishing results',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: 'Unexpected backend failure while publishing results',
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('does not fresh-retry a compute account limit failure', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-compute-quota-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      const errorMessage =
        'The AWS account reached an EC2 quota limit (volumes, vCPU, instances, IP addresses or Spot capacity). Free unused resources or request a quota increase in the AWS account, then try again.';

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage,
          failure: {
            stage: 'pre_dispatch',
            code: 'compute_account_limit_reached',
            message:
              'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage,
          terminalReason: 'compute_account_limit_reached',
        })
      );
    });

    it.each([
      [
        'chatgpt_usage_limit',
        'unknown',
        'The ChatGPT usage limit was reached; check usage in ChatGPT settings',
        'assistant_chatgpt_usage_limit',
      ],
      [
        'organization_unavailable',
        'unknown',
        'The organization for this session is not available to this account',
        'organization_unavailable',
      ],
      [
        'variant_unsupported',
        'unknown',
        'The selected model does not support the selected variant',
        'model_variant_unsupported',
      ],
      [
        'rate_limited',
        'byok',
        '[BYOK] Assistant request was rate limited',
        'assistant_rate_limited_byok',
      ],
    ] as const)(
      'does not fresh-retry the deterministic %s failure with %s ownership',
      async (assistantReason, providerOwnership, errorMessage, terminalReason) => {
        const retryFlow = mockCreatedInfraRetryFlow();
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ status: 'running', session_id: retryFlow.sessionId })
        );

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            errorMessage,
            failure: {
              stage: 'agent_activity',
              code: 'assistant_error',
              assistantReason,
              providerOwnership,
              message: errorMessage,
            },
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
        expect(mockRetryReviewFresh).not.toHaveBeenCalled();
        expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
        expect(mockCreatePRComment).not.toHaveBeenCalled();
        expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
          REVIEW_ID,
          'failed',
          expect.objectContaining({ errorMessage, terminalReason })
        );
      }
    );

    it.each([
      ['rate_limited', 'unknown', 'Assistant request was rate limited', 'assistant_rate_limited'],
      [
        'rate_limited',
        'managed',
        'Assistant request was rate limited',
        'assistant_rate_limited_managed',
      ],
      ['unknown', 'unknown', 'Assistant request failed', 'assistant_failed'],
      [
        'model_catalog_unavailable',
        'unknown',
        'The Kilo model catalog could not be loaded',
        'model_catalog_unavailable',
      ],
      [
        'provider_unavailable',
        'unknown',
        'Assistant service is unavailable',
        'assistant_unavailable',
      ],
    ] as const)(
      'still fresh-retries the transient %s failure with %s ownership',
      async (assistantReason, providerOwnership, errorMessage, terminalReason) => {
        const retryFlow = mockCreatedInfraRetryFlow();
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ status: 'running', session_id: retryFlow.sessionId })
        );

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            errorMessage,
            failure: {
              stage: 'agent_activity',
              code: 'assistant_error',
              assistantReason,
              providerOwnership,
              message: errorMessage,
            },
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
        expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'failed', terminalReason })
        );
        expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
          sessionId: retryFlow.sessionId,
          reason: errorMessage,
          failedAttemptId: retryFlow.failedAttemptId,
          retryAttemptId: retryFlow.retryAttemptId,
          authToken: 'retry-workflow-token',
        });
      }
    );

    it('does not retry assistant authorization failures as infra failures', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000207',
        retryAttemptId: '00000000-0000-0000-0000-000000000208',
        sessionId: 'agent-auth-failed-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage: 'Assistant request was not authorized',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'Assistant request was not authorized',
          terminalReason: 'upstream_error',
        })
      );
    });

    it.each([
      'prepareSession failed (400): {"error":{"message":"[\n  {\n    "origin": "string",\n    "code": "invalid_format",\n    "format": "regex"\n  }\n]","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"prepareSession"}}}',
      'prepareSession failed (500): {"error":{"message":"Unexpected prepareSession server failure","code":-32603,"data":{"code":"INTERNAL_SERVER_ERROR","httpStatus":500,"path":"prepareSession"}}}',
      'Wrapper cleanup is required before delivery can launch',
      "ENOENT: no such file or directory, posix_spawn 'git'",
      'Failed to checkout pull ref refs/pull/68/head: error: Your local changes to the following files would be overwritten by checkout:\n\tbuild_gui_exe.bat\nPlease commit your changes or stash them before you switch branches.',
      'Session snapshot restore failed: kilo import failed exitCode=1',
      'prepareSession failed (500): {"error":{"message":"Internal error while starting up Durable Object storage caused object to be reset.","code":-32603,"data":{"code":"INTERNAL_SERVER_ERROR","httpStatus":500,"path":"prepareSession"}}}',
    ])('retries corrected retryable failed callback: %s', async errorMessage => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000207',
        retryAttemptId: '00000000-0000-0000-0000-000000000208',
        sessionId: 'agent-corrected-retryable-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: errorMessage,
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'cost and tokens exceed retry thresholds',
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          totalTokensIn: 100_001,
          totalTokensOut: 0,
          tokensIn: 100_001,
          tokensOut: 0,
          cachedTokens: 0,
          totalCostMusd: 200_000,
        },
      },
      {
        name: 'cost and tokens are exactly at retry thresholds',
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          totalTokensIn: 60_000,
          totalTokensOut: 40_000,
          tokensIn: 60_000,
          tokensOut: 40_000,
          cachedTokens: 0,
          totalCostMusd: 200_000,
        },
      },
      {
        name: 'cost is below the threshold but tokens exceed it',
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          totalTokensIn: 100_001,
          totalTokensOut: 0,
          tokensIn: 100_001,
          tokensOut: 0,
          cachedTokens: 0,
          totalCostMusd: 199_999,
        },
      },
      {
        name: 'tokens are below the threshold but cost is at it',
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          totalTokensIn: 99_999,
          totalTokensOut: 0,
          tokensIn: 99_999,
          tokensOut: 0,
          cachedTokens: 0,
          totalCostMusd: 200_000,
        },
      },
      { name: 'billing usage is unavailable', usage: null },
    ])('skips infra retry when failed session $name', async ({ usage }) => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000209',
        retryAttemptId: '00000000-0000-0000-0000-000000000210',
        sessionId: 'agent-expensive-old',
        cliSessionId: 'ses_expensive_failed',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(usage);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage: 'Unexpected backend failure after a long run',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_expensive_failed',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'upstream_error' })
      );
    });

    it('allows one infra retry for a zero-cost rate-limited failure over the token bound', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000213',
        retryAttemptId: '00000000-0000-0000-0000-000000000214',
        sessionId: 'agent-zero-cost-rate-limited',
        cliSessionId: 'ses_zero_cost_rate_limited',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'anthropic/claude-sonnet-4.6',
        totalTokensIn: 100_001,
        totalTokensOut: 0,
        tokensIn: 100_001,
        tokensOut: 0,
        cachedTokens: 0,
        totalCostMusd: 0,
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Assistant request was rate limited',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            assistantReason: 'rate_limited',
            providerOwnership: 'unknown',
            message: 'Assistant request was rate limited',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_zero_cost_rate_limited',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: 'Assistant request was rate limited',
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('allows one fresh retry for a pre-dispatch sandbox connection failure when usage is unavailable', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-sandbox-connect-failed',
        cliSessionId: 'ses_sandbox_connect_failed',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Could not connect to the sandbox',
          terminalReason: 'sandbox_error',
          failure: {
            stage: 'pre_dispatch',
            code: 'sandbox_connect_failed',
            attempts: 2,
            message: 'Sandbox connection failed after 2 attempts',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_sandbox_connect_failed',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: 'Could not connect to the sandbox',
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('allows one fresh retry for a pre-dispatch workspace setup failure when usage is unavailable', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-workspace-setup-failed',
        cliSessionId: 'ses_workspace_setup_failed',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Workspace setup failed',
          terminalReason: 'sandbox_error',
          failure: {
            stage: 'pre_dispatch',
            code: 'workspace_setup_failed',
            message: 'Workspace setup failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_workspace_setup_failed',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: 'Workspace setup failed',
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'runtime start failure',
        code: 'wrapper_start_failed',
        message: 'Environment preparation timed out',
      },
      {
        name: 'Kilo server failure',
        code: 'kilo_server_failed',
        message: 'Kilo server failed to start',
      },
    ])(
      'allows one fresh retry for a pre-dispatch $name when usage is unavailable',
      async ({ code, message }) => {
        // Both codes classify before the agent runs, so an unusable usage read
        // must not forfeit the retry.
        const retryFlow = mockCreatedInfraRetryFlow({
          sessionId: `agent-pre-dispatch-${code}`,
          cliSessionId: `ses_pre_dispatch_${code}`,
        });
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ status: 'running', session_id: retryFlow.sessionId })
        );
        mockGetSessionUsageFromBilling.mockResolvedValue(null);

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            kiloSessionId: retryFlow.cliSessionId,
            errorMessage: message,
            terminalReason: 'sandbox_error',
            failure: {
              stage: 'pre_dispatch',
              code,
              message,
            },
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
        expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
          codeReviewId: REVIEW_ID,
          retryOfAttemptId: retryFlow.failedAttemptId,
          retryReason: 'infra_failure',
        });
        expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
          sessionId: retryFlow.sessionId,
          reason: message,
          failedAttemptId: retryFlow.failedAttemptId,
          retryAttemptId: retryFlow.retryAttemptId,
          authToken: 'retry-workflow-token',
        });
        expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      }
    );

    it('does not infer the unavailable-usage exception from sandbox connection error text', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-sandbox-connect-text-only',
        cliSessionId: 'ses_sandbox_connect_text_only',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Could not connect to the sandbox',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_sandbox_connect_text_only',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
    });

    it.each([
      {
        name: 'sandbox connection failure after dispatch at the bound',
        failure: { stage: 'agent_activity', code: 'sandbox_connect_failed' },
        attempts: [makeAttempt({ retry_reason: 'usage_unavailable' }), makeAttempt()],
        usageReads: 1,
        warnReason: 'usage_unavailable_retries_exhausted',
      },
      {
        name: 'workspace setup failure after dispatch at the bound',
        failure: { stage: 'post_dispatch_no_activity', code: 'workspace_setup_failed' },
        attempts: [makeAttempt({ retry_reason: 'usage_unavailable' }), makeAttempt()],
        usageReads: 1,
        warnReason: 'usage_unavailable_retries_exhausted',
      },
      {
        name: 'incomplete failure data',
        failure: { stage: 'pre_dispatch' },
        attempts: [makeAttempt()],
        usageReads: 1,
        warnReason: 'usage_unavailable',
      },
      {
        name: 'future-shaped failure data',
        failure: {
          stage: 'pre_dispatch',
          code: 'sandbox_connect_failed',
          diagnostic: 'future field',
        },
        attempts: [makeAttempt()],
        usageReads: 1,
        warnReason: 'usage_unavailable',
      },
      {
        name: 'an interruption stage failure',
        failure: { stage: 'interruption', code: 'system_interrupt' },
        attempts: [makeAttempt()],
        usageReads: 1,
        warnReason: 'usage_unavailable',
      },
    ])(
      'keeps unavailable usage fail-closed for $name',
      async ({ failure, attempts, usageReads, warnReason }) => {
        const retryFlow = mockCreatedInfraRetryFlow({
          sessionId: 'agent-sandbox-connect-near-miss',
          cliSessionId: 'ses_sandbox_connect_near_miss',
        });
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ status: 'running', session_id: retryFlow.sessionId })
        );
        mockListCodeReviewAttempts.mockResolvedValue(attempts);
        mockGetSessionUsageFromBilling.mockResolvedValue(null);

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            kiloSessionId: retryFlow.cliSessionId,
            errorMessage: 'Could not connect to the sandbox',
            terminalReason: 'sandbox_error',
            failure,
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockListCodeReviewAttempts).toHaveBeenCalledWith(REVIEW_ID);
        expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
          'ses_sandbox_connect_near_miss',
          '2025-01-01T00:00:00Z'
        );
        expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(usageReads);
        expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
        expect(mockRetryReviewFresh).not.toHaveBeenCalled();
        expect(mockWarnExceptInTest).toHaveBeenCalledWith(
          '[code-review-status] Review needs a manual restart',
          expect.objectContaining({
            reviewId: REVIEW_ID,
            reason: warnReason,
          })
        );
        expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
          REVIEW_ID,
          'failed',
          expect.objectContaining({ terminalReason: 'sandbox_error' })
        );
      }
    );

    it('ignores structured failure fields on legacy orchestrator payloads', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-legacy-sandbox-connect',
        cliSessionId: 'ses_legacy_sandbox_connect',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          sessionId: retryFlow.sessionId,
          cliSessionId: retryFlow.cliSessionId,
          errorMessage: 'Could not connect to the sandbox',
          terminalReason: 'sandbox_error',
          failure: {
            stage: 'pre_dispatch',
            code: 'sandbox_connect_failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_legacy_sandbox_connect',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
    });

    it('applies measured usage thresholds to pre-dispatch sandbox connection failures', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-expensive-sandbox-connect',
        cliSessionId: 'ses_expensive_sandbox_connect',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'anthropic/claude-sonnet-4.6',
        totalTokensIn: 99_999,
        totalTokensOut: 0,
        tokensIn: 99_999,
        tokensOut: 0,
        cachedTokens: 0,
        totalCostMusd: 200_000,
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Could not connect to the sandbox',
          terminalReason: 'sandbox_error',
          failure: {
            stage: 'pre_dispatch',
            code: 'sandbox_connect_failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_expensive_sandbox_connect',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
    });

    it.each([
      {
        name: 'cost and tokens are below thresholds',
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          totalTokensIn: 99_999,
          totalTokensOut: 0,
          tokensIn: 99_999,
          tokensOut: 0,
          cachedTokens: 0,
          totalCostMusd: 199_999,
        },
      },
    ])('allows infra retry when failed session $name', async ({ usage }) => {
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000211',
        retryAttemptId: '00000000-0000-0000-0000-000000000212',
        sessionId: 'agent-allowed-old',
        cliSessionId: 'ses_allowed_failed',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(usage);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage: 'Unexpected backend failure after a bounded run',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_allowed_failed',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: 'Unexpected backend failure after a bounded run',
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('allows one bounded usage-unavailable retry for a post-dispatch agent activity failure', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-assistant-error' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      const boundRead = Promise.withResolvers<void>();
      mockListCodeReviewAttempts.mockImplementation(async () => {
        boundRead.resolve();
        return [makeAttempt()];
      });
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'created',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000602',
          attempt_number: 2,
          retry_reason: 'usage_unavailable',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000601',
          status: 'pending',
        }),
      });
      mockGetSessionUsageFromBilling.mockResolvedValue(null);
      jest.useFakeTimers();

      const responsePromise = POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-assistant-error',
          kiloSessionId: 'ses_assistant_error',
          errorMessage: 'Assistant request failed',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      // The callback token check awaits a WebCrypto job on the libuv threadpool,
      // which fake timers cannot flush. Advancing the clock before the bound
      // read lets the lag timer be scheduled after the jump, so it never fires.
      await boundRead.promise;
      // The bound still allows the retry, so the guard waits out the billing
      // lag and re-reads before treating the review as unmeasurable.
      await jest.advanceTimersByTimeAsync(USAGE_LAG_RECHECK_DELAY_MS);
      const response = await responsePromise;

      expect(response.status).toBe(200);
      // Both the first read and the lag re-read return nothing.
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(2);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_assistant_error',
        '2025-01-01T00:00:00Z'
      );
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: '00000000-0000-0000-0000-000000000601',
        retryReason: 'usage_unavailable',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: 'agent-assistant-error',
        reason: 'Assistant request failed',
        failedAttemptId: '00000000-0000-0000-0000-000000000601',
        retryAttemptId: '00000000-0000-0000-0000-000000000602',
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('stops the second usage-unavailable failure at the bound and warns', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-assistant-error' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      mockListCodeReviewAttempts.mockResolvedValue([
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000602',
          attempt_number: 2,
          retry_reason: 'usage_unavailable',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000601',
        }),
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000603',
          attempt_number: 3,
        }),
      ]);
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-assistant-error',
          kiloSessionId: 'ses_assistant_error',
          errorMessage: 'Assistant request failed',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // The bound is read before the lag wait and is spent, so the callback
      // skips without a second usage read or a 3s wait.
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Review needs a manual restart',
        expect.objectContaining({
          reviewId: REVIEW_ID,
          reason: 'usage_unavailable_retries_exhausted',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'assistant_failed' })
      );
    });

    it('fails closed when the persisted attempt rows for the bound are unreadable', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-assistant-error' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      mockListCodeReviewAttempts.mockRejectedValue(new Error('bound read unavailable'));
      mockGetSessionUsageFromBilling.mockResolvedValue(null);
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-assistant-error',
          kiloSessionId: 'ses_assistant_error',
          errorMessage: 'Assistant request failed',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // Without a readable bound the callback still fails the review; it must
      // not create an unbounded retry nor wait out the billing lag.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'assistant_failed' })
      );
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Review needs a manual restart',
        expect.objectContaining({
          reviewId: REVIEW_ID,
          reason: 'usage_unavailable',
        })
      );
    });

    it('stops the usage-unavailable retry when the attempt count hits the automatic limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-assistant-error' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );
      mockListCodeReviewAttempts.mockResolvedValue(
        Array.from({ length: AUTOMATIC_RETRY_ATTEMPT_LIMIT }, (_, index) =>
          makeAttempt({
            id: `00000000-0000-0000-0000-0000000007${`${index}`.padStart(2, '0')}`,
            attempt_number: index + 1,
          })
        )
      );
      mockGetSessionUsageFromBilling.mockResolvedValue(null);
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000601',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-assistant-error',
          kiloSessionId: 'ses_assistant_error',
          errorMessage: 'Assistant request failed',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'assistant_failed' })
      );
      // The attempt limit is spent even though no retry is tagged, so the
      // callback skips before the lag re-read.
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Review needs a manual restart',
        expect.objectContaining({
          reviewId: REVIEW_ID,
          reason: 'usage_unavailable_retries_exhausted',
        })
      );
    });

    it('warns when a tagged usage-unavailable retry attempt fails again', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-assistant-error' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000602',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error_retry',
          retry_reason: 'usage_unavailable',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000601',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000602',
          status: 'failed',
          session_id: 'agent-assistant-error',
          cli_session_id: 'ses_assistant_error_retry',
          retry_reason: 'usage_unavailable',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000601',
        })
      );

      await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-assistant-error',
          kiloSessionId: 'ses_assistant_error_retry',
          errorMessage: 'Assistant request failed again',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed again',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Review needs a manual restart',
        expect.objectContaining({
          reviewId: REVIEW_ID,
          reason: 'usage_unavailable_retries_exhausted',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'assistant_failed' })
      );
    });

    it('keeps the bail for a pre-dispatch unlisted failure at the usage-unavailable bound', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-pre-dispatch-near-miss',
        cliSessionId: 'ses_pre_dispatch_near_miss',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockListCodeReviewAttempts.mockResolvedValue([
        makeAttempt({ retry_reason: 'usage_unavailable' }),
      ]);
      mockGetSessionUsageFromBilling.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Could not connect to the sandbox',
          terminalReason: 'sandbox_error',
          failure: { stage: 'pre_dispatch', code: 'sandbox_connect_failed' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // A sessionless pre-dispatch failure is measured the same unchanged
      // single-read way: no lag re-read for a session that never dispatched.
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('does not retry when the parent review is already superseded', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'cancelled', terminal_reason: 'superseded' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000211',
          status: 'failed',
          terminal_reason: 'sandbox_error',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000211',
          status: 'failed',
          terminal_reason: 'sandbox_error',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Review already in terminal state',
        currentStatus: 'cancelled',
        terminalReason: 'superseded',
      });
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it.each([
      'Too Many Requests: [BYOK] Your API key has hit its rate limit. Please try again later or check your rate limit settings with your API provider.',
      'Dispatch failed: Code Reviewer is disabled for owner user:44444444-4444-4444-8444-444444444444 on github',
    ])('does not retry deterministic retry-suppression-only failures: %s', async errorMessage => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage,
          terminalReason: undefined,
        })
      );
    });

    it('retries low-disk workspace admission callbacks as transient infra failures', async () => {
      const errorMessage =
        'Failed to start wrapper: Workspace admission rejected: 1036 MB available below 2048 MB threshold after cleanup';
      const retryFlow = mockCreatedInfraRetryFlow({
        failedAttemptId: '00000000-0000-0000-0000-000000000213',
        retryAttemptId: '00000000-0000-0000-0000-000000000214',
        sessionId: 'agent-workspace-admission-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          errorMessage,
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        retryOfAttemptId: retryFlow.failedAttemptId,
        retryReason: 'infra_failure',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(REVIEW_ID, {
        sessionId: retryFlow.sessionId,
        reason: errorMessage,
        failedAttemptId: retryFlow.failedAttemptId,
        retryAttemptId: retryFlow.retryAttemptId,
        authToken: 'retry-workflow-token',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('does not start a fresh retry if the review becomes superseded before worker startup', async () => {
      mockGetCodeReviewById
        .mockResolvedValueOnce(makeReview({ status: 'running', session_id: 'agent-old' }))
        .mockResolvedValueOnce(makeReview({ status: 'running', session_id: 'agent-old' }))
        .mockResolvedValueOnce(makeReview({ status: 'cancelled', terminal_reason: 'superseded' }));
      mockUpdateCodeReviewAttemptForCallback
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000221',
            status: 'failed',
            session_id: 'agent-old',
          })
        )
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000221',
            status: 'failed',
            session_id: 'agent-old',
          })
        )
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000222',
            attempt_number: 2,
            status: 'cancelled',
            terminal_reason: 'superseded',
          })
        );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000221',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'created',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000222',
          attempt_number: 2,
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000221',
          status: 'pending',
        }),
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        retried: false,
        skipped: 'superseded',
      });
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenLastCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          attemptId: '00000000-0000-0000-0000-000000000222',
          status: 'cancelled',
          terminalReason: 'superseded',
        })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('does not retry when retry creation is skipped because the review is inactive', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-old' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000231',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000231',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'skipped-inactive',
        reviewStatus: 'cancelled',
        terminalReason: 'superseded',
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        retried: false,
        skipped: 'inactive',
      });
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('does not retry maximum runtime failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Execution exceeded maximum runtime',
          terminalReason: 'timeout',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'timeout' })
      );
    });

    it('updates stale attempt callbacks without changing the parent review', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-new' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000301',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000302',
          attempt_number: 2,
          status: 'running',
          session_id: 'agent-new',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
    });

    it('returns without provider side effects when another caller terminalized the parent', async () => {
      // A `completed` callback is the case that reaches the parent compare-and-set: a `failed`
      // one with a retryable reason is handled by the infra-retry branch above, which owns its
      // own gate, so it would never prove this path.
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: false });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Review already in terminal state',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.any(Object)
      );
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('omits a live currentStatus from the lost-compare-and-set body', async () => {
      // The caller parses `currentStatus` as an enum of terminal values, and the
      // row read at the top is non-terminal on this path, so a live re-read row
      // must make the body omit `currentStatus` entirely instead of answering
      // with a non-terminal status the parse would reject.
      mockGetCodeReviewById
        .mockResolvedValueOnce(makeReview({ status: 'running' }))
        .mockResolvedValueOnce(makeReview({ status: 'running' }));
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: false });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message).toBe('Review already in terminal state');
      // A live row answers without the field at all: the orchestrator schema
      // only accepts terminal values here.
      expect(body.currentStatus).toBeUndefined();
      expect(mockGetCodeReviewById).toHaveBeenCalledTimes(2);
    });

    it('answers a terminal re-read row when the parent compare-and-set loses', async () => {
      mockGetCodeReviewById
        .mockResolvedValueOnce(makeReview({ status: 'running' }))
        .mockResolvedValueOnce(makeReview({ status: 'failed', terminal_reason: 'upstream_error' }));
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: false });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Review already in terminal state',
        currentStatus: 'failed',
        terminalReason: 'upstream_error',
      });
    });

    it('returns without a parent update or provider side effects when a failed callback hits a terminal attempt', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));
      const terminalAttempt = makeAttempt({
        id: '00000000-0000-0000-0000-000000000311',
        status: 'cancelled',
      });
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(terminalAttempt);
      mockGetLatestCodeReviewAttempt.mockResolvedValue(terminalAttempt);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'timeout',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Stale callback for a terminal attempt',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('does not advance the parent when a running callback reads back a terminal attempt', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({ id: '00000000-0000-0000-0000-000000000312', status: 'failed' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ id: '00000000-0000-0000-0000-000000000312', status: 'failed' })
      );

      const response = await POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Callback attempt was not claimed',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    });

    it('does not report a stale terminal attempt for an unclaimed running callback', async () => {
      const failedAttempt = makeAttempt({
        id: '00000000-0000-0000-0000-000000000313',
        status: 'failed',
      });
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(failedAttempt);
      mockTransitionCodeReviewCallback.mockResolvedValueOnce({
        outcome: 'attempt-not-claimed',
        attempt: failedAttempt,
        latestAttempt: failedAttempt,
        committedUsage: null,
      });

      const response = await POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.message).not.toBe('Stale callback for a terminal attempt');
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('returns stale without parent effects when a callback transition detects a stale session', async () => {
      const attempt = makeAttempt({
        id: '00000000-0000-0000-0000-000000000314',
        status: 'running',
        session_id: 'agent-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-new' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(attempt);
      mockTransitionCodeReviewCallback.mockResolvedValueOnce({
        outcome: 'stale-session',
        attempt,
        latestAttempt: attempt,
        committedUsage: null,
      });

      const response = await POST(
        makeRequest({ status: 'completed', cloudAgentSessionId: 'agent-old' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Stale callback from superseded session',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    });

    it('stops before parent effects when a matching terminal attempt is not claimed', async () => {
      const attempt = makeAttempt({
        id: '00000000-0000-0000-0000-000000000315',
        status: 'completed',
      });
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'running' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(attempt);
      mockTransitionCodeReviewCallback.mockResolvedValueOnce({
        outcome: 'attempt-not-claimed',
        attempt,
        latestAttempt: attempt,
        committedUsage: null,
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Stale callback for a terminal attempt',
      });
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    });

    it('rejects a stale retry callback before retry evaluation or escalation', async () => {
      const failedAttempt = makeAttempt({
        id: '00000000-0000-0000-0000-000000000316',
        status: 'failed',
        session_id: 'agent-old',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-old' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ id: '00000000-0000-0000-0000-000000000317', status: 'running' })
      );
      mockTransitionCodeReviewCallback.mockResolvedValueOnce({
        outcome: 'stale-attempt',
        attempt: failedAttempt,
        latestAttempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000317',
          status: 'running',
        }),
        committedUsage: null,
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Stale callback from superseded attempt',
      });
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('rejects an already-terminal retry callback before retry escalation logging', async () => {
      const terminalRetry = makeAttempt({
        id: '00000000-0000-0000-0000-000000000318',
        status: 'failed',
        session_id: 'agent-retry',
        cli_session_id: 'ses_retry_failed',
        retry_reason: 'usage_unavailable',
        retry_of_attempt_id: '00000000-0000-0000-0000-000000000317',
        terminal_reason: 'assistant_failed',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-retry' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(terminalRetry);
      mockTransitionCodeReviewCallback.mockResolvedValueOnce({
        outcome: 'attempt-not-claimed',
        attempt: terminalRetry,
        latestAttempt: terminalRetry,
        committedUsage: null,
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-retry',
          kiloSessionId: 'ses_retry_failed',
          errorMessage: 'Assistant request failed',
          terminalReason: 'assistant_failed',
          failure: {
            stage: 'agent_activity',
            code: 'assistant_error',
            message: 'Assistant request failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        message: 'Stale callback for a terminal attempt',
      });
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('ignores duplicate failed callbacks after a fresh retry was already queued', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-old' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000401',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000401',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'existing-for-attempt',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000402',
          attempt_number: 2,
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000401',
          status: 'pending',
        }),
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
    });

    it('terminalizes a retry attempt with the targeted pre-dispatch sandbox failure', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-second-failure' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000403',
          status: 'failed',
          session_id: 'agent-second-failure',
          cli_session_id: 'ses_second_failure',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000402',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000403',
          status: 'failed',
          session_id: 'agent-second-failure',
          cli_session_id: 'ses_second_failure',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000402',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-second-failure',
          kiloSessionId: 'ses_second_failure',
          errorMessage: 'Unexpected backend failure after prior infra retry',
          terminalReason: 'upstream_error',
          failure: {
            stage: 'pre_dispatch',
            code: 'sandbox_connect_failed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetSessionUsageFromBilling).not.toHaveBeenCalled();
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'Unexpected backend failure after prior infra retry',
          terminalReason: 'upstream_error',
        })
      );
    });

    it('publishes a normal failure for a below-threshold repository clone timeout', async () => {
      const errorMessage = 'Repository clone timed out: termination hard_timeout, elapsed 300041ms';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-clone-timeout-retry' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000451',
          status: 'failed',
          session_id: 'agent-clone-timeout-retry',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000450',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000451',
          status: 'failed',
          session_id: 'agent-clone-timeout-retry',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000450',
        })
      );
      mockDisableCodeReviewForRepeatedCloneTimeoutsToday.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-clone-timeout-retry',
          errorMessage,
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ errorMessage, terminalReason: 'sandbox_error' })
      );
      expect(mockDisableCodeReviewForRepeatedCloneTimeoutsToday).toHaveBeenCalledWith({
        owner: { type: 'user', id: 'user-1', userId: 'user-1' },
        platform: 'github',
        reviewId: REVIEW_ID,
        errorMessage,
      });
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Kilo Code Review failed',
            summary: 'Review failed.',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
      expect(JSON.stringify(mockUpdateCheckRun.mock.calls)).not.toContain(errorMessage);
    });

    it('publishes action-required GitHub check output on the third repository clone timeout', async () => {
      const errorMessage = 'Repository clone timed out: termination hard_timeout, elapsed 300041ms';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-third-clone-timeout' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000461',
          status: 'failed',
          session_id: 'agent-third-clone-timeout',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000460',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000461',
          status: 'failed',
          session_id: 'agent-third-clone-timeout',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000460',
        })
      );
      mockDisableCodeReviewForRepeatedCloneTimeoutsToday.mockResolvedValue(
        'repeated_repository_clone_timeout'
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-third-clone-timeout',
          errorMessage,
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ errorMessage, terminalReason: 'sandbox_error' })
      );
      expect(mockDisableCodeReviewForRepeatedCloneTimeoutsToday).toHaveBeenCalledWith({
        owner: { type: 'user', id: 'user-1', userId: 'user-1' },
        platform: 'github',
        reviewId: REVIEW_ID,
        errorMessage,
      });
      expect(mockDisableCodeReviewForActionRequiredFailure).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'action_required',
          output: expect.objectContaining({
            title: 'Code Reviewer disabled: clone timeouts',
            summary:
              'Code Reviewer was disabled after three repository clone timeouts today. Contact hi@kilo.ai for help, then enable Code Reviewer again.',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('publishes action-required GitLab commit status on the third repository clone timeout', async () => {
      const errorMessage = 'Repository clone timed out: termination hard_timeout, elapsed 300041ms';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          status: 'running',
          session_id: 'agent-third-gitlab-clone-timeout',
          platform: 'gitlab',
          platform_project_id: 42,
          check_run_id: null,
        })
      );
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({ platform: 'gitlab', platform_installation_id: null })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000471',
          status: 'failed',
          session_id: 'agent-third-gitlab-clone-timeout',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000470',
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000471',
          status: 'failed',
          session_id: 'agent-third-gitlab-clone-timeout',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000470',
        })
      );
      mockDisableCodeReviewForRepeatedCloneTimeoutsToday.mockResolvedValue(
        'repeated_repository_clone_timeout'
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-third-gitlab-clone-timeout',
          errorMessage,
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockDisableCodeReviewForRepeatedCloneTimeoutsToday).toHaveBeenCalledWith({
        owner: { type: 'user', id: 'user-1', userId: 'user-1' },
        platform: 'gitlab',
        reviewId: REVIEW_ID,
        errorMessage,
      });
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({
          description: 'Code Reviewer disabled: three repository clone timeouts today',
        }),
        'https://gitlab.com'
      );
    });

    it('marks the retry attempt failed when retry startup fails', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-old' })
      );
      mockUpdateCodeReviewAttemptForCallback
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000501',
            status: 'failed',
            session_id: 'agent-old',
          })
        )
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000501',
            status: 'failed',
            session_id: 'agent-old',
          })
        )
        .mockResolvedValueOnce(
          makeAttempt({
            id: '00000000-0000-0000-0000-000000000502',
            attempt_number: 2,
            status: 'failed',
          })
        );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: '00000000-0000-0000-0000-000000000501',
          status: 'failed',
          session_id: 'agent-old',
        })
      );
      mockCreateInfraRetryAttemptIfMissing.mockResolvedValue({
        outcome: 'created',
        attempt: makeAttempt({
          id: '00000000-0000-0000-0000-000000000502',
          attempt_number: 2,
          retry_reason: 'infra_failure',
          retry_of_attempt_id: '00000000-0000-0000-0000-000000000501',
          status: 'pending',
        }),
      });
      mockRetryReviewFresh.mockRejectedValue(new Error('worker retry failed'));

      await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: 'agent-old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenLastCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          attemptId: '00000000-0000-0000-0000-000000000502',
          status: 'failed',
          sessionId: 'agent-old',
        })
      );
    });

    it('mints a fresh workflow token for the retry owner and passes it to the worker', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-token-refresh',
        cliSessionId: 'ses_token_refresh',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'test/model',
        totalTokensIn: 1_000,
        totalTokensOut: 100,
        tokensIn: 1_000,
        tokensOut: 100,
        cachedTokens: 0,
        totalCostMusd: 0,
      });

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Wrapper failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockMintRetryWorkflowToken).toHaveBeenCalledWith(REVIEW_ID, {
        type: 'user',
        id: 'user-1',
        userId: 'user-1',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ authToken: 'retry-workflow-token' })
      );
    });

    it('skips the retry and records a known reason when the workflow token cannot be minted', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-token-unavailable',
        cliSessionId: 'ses_token_unavailable',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: retryFlow.sessionId })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'test/model',
        totalTokensIn: 1_000,
        totalTokensOut: 100,
        tokensIn: 1_000,
        tokensOut: 100,
        cachedTokens: 0,
        totalCostMusd: 0,
      });
      mockMintRetryWorkflowToken.mockResolvedValue(null);

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Wrapper failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          attemptId: retryFlow.retryAttemptId,
          status: 'failed',
          terminalReason: 'sandbox_error',
        })
      );
      // The callback carried no terminal reason; the review must not end with NULL.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
    });

    it('skips the retry and records a known reason when the owner lookup throws', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-owner-lookup',
        cliSessionId: 'ses_owner_lookup',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          status: 'running',
          session_id: retryFlow.sessionId,
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'test/model',
        totalTokensIn: 1_000,
        totalTokensOut: 100,
        tokensIn: 1_000,
        tokensOut: 100,
        cachedTokens: 0,
        totalCostMusd: 0,
      });
      // The organisation bot lookup keeps failing, and the review must still reach
      // the gate and check publication.
      mockGetBotUserId.mockRejectedValue(new Error('bot lookup unavailable'));
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Wrapper failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockMintRetryWorkflowToken).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Retry owner lookup failed; retry not dispatched',
        expect.objectContaining({
          event: 'code_review.retry_owner_lookup_failed',
          reviewId: REVIEW_ID,
        })
      );
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          attemptId: retryFlow.retryAttemptId,
          status: 'failed',
          terminalReason: 'sandbox_error',
        })
      );
      // The callback carried no terminal reason; the review must not end with NULL.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
      // The failing lookup must not stop the check publication.
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'failure',
          output: expect.objectContaining({ title: 'Kilo Code Review failed' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('still publishes the failed check when the owner lookup fails after the retry owner resolved', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-terminal-owner',
        cliSessionId: 'ses_terminal_owner',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          status: 'running',
          session_id: retryFlow.sessionId,
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'test/model',
        totalTokensIn: 1_000,
        totalTokensOut: 100,
        tokensIn: 1_000,
        tokensOut: 100,
        cachedTokens: 0,
        totalCostMusd: 0,
      });
      // The retry resolves the bot user, then the token mint fails and the
      // callback continues to its terminal handling. The later terminal owner
      // lookup rejects, which must not throw after the parent is terminalized.
      mockGetBotUserId
        .mockResolvedValueOnce('bot-1')
        .mockRejectedValue(new Error('bot lookup unavailable'));
      mockMintRetryWorkflowToken.mockResolvedValue(null);
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Wrapper failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] Terminal owner lookup failed',
        expect.objectContaining({
          event: 'code_review.terminal_owner_lookup_failed',
          reviewId: REVIEW_ID,
        })
      );
      // The callback carried no terminal reason; the review must not end with NULL.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ terminalReason: 'sandbox_error' })
      );
      // The failing lookup must not stop the check publication.
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'failure',
          output: expect.objectContaining({ title: 'Kilo Code Review failed' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('mints the retry token for the integration requester when the organization has no bot', async () => {
      const retryFlow = mockCreatedInfraRetryFlow({
        sessionId: 'agent-requester-retry',
        cliSessionId: 'ses_requester_retry',
      });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          status: 'running',
          session_id: retryFlow.sessionId,
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
        })
      );
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'test/model',
        totalTokensIn: 1_000,
        totalTokensOut: 100,
        tokensIn: 1_000,
        tokensOut: 100,
        cachedTokens: 0,
        totalCostMusd: 0,
      });
      // Dispatch attributes this organization's reviews to the integration requester
      // when the code-review bot user does not exist yet.
      mockGetBotUserId.mockResolvedValue(null);
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          owned_by_user_id: null,
          owned_by_organization_id: '123e4567-e89b-12d3-a456-426614174099',
          kilo_requester_user_id: 'requester-1',
        })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          cloudAgentSessionId: retryFlow.sessionId,
          kiloSessionId: retryFlow.cliSessionId,
          errorMessage: 'Wrapper failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, retried: true });
      expect(mockMintRetryWorkflowToken).toHaveBeenCalledWith(REVIEW_ID, {
        type: 'org',
        id: '123e4567-e89b-12d3-a456-426614174099',
        userId: 'requester-1',
      });
      expect(mockRetryReviewFresh).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ authToken: 'retry-workflow-token' })
      );
    });

    it.each([
      {
        outcome: 'declines the retry',
        arrange: () =>
          mockRetryReviewFresh.mockResolvedValue({ success: false, reviewId: REVIEW_ID }),
      },
      {
        outcome: 'fails to start the retry',
        arrange: () => mockRetryReviewFresh.mockRejectedValue(new Error('worker retry failed')),
      },
    ])(
      'records sandbox_error on the review when the worker $outcome and the callback has no reason',
      async ({ arrange }) => {
        const retryFlow = mockCreatedInfraRetryFlow({
          sessionId: 'agent-retry-no-start',
          cliSessionId: 'ses_retry_no_start',
        });
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ status: 'running', session_id: retryFlow.sessionId })
        );
        mockGetSessionUsageFromBilling.mockResolvedValue({
          model: 'test/model',
          totalTokensIn: 1_000,
          totalTokensOut: 100,
          tokensIn: 1_000,
          tokensOut: 100,
          cachedTokens: 0,
          totalCostMusd: 0,
        });
        arrange();

        const response = await POST(
          makeRequest({
            status: 'failed',
            cloudAgentSessionId: retryFlow.sessionId,
            kiloSessionId: retryFlow.cliSessionId,
            errorMessage: 'Wrapper failed',
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockRetryReviewFresh).toHaveBeenCalled();
        expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
          expect.objectContaining({
            codeReviewId: REVIEW_ID,
            attemptId: retryFlow.retryAttemptId,
            status: 'failed',
            terminalReason: 'sandbox_error',
          })
        );
        // A retry that did not start must not leave the review with NULL.
        expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
          REVIEW_ID,
          'failed',
          expect.objectContaining({ terminalReason: 'sandbox_error' })
        );
      }
    );

    it('records the retry attempt terminal outcome on the parent review', async () => {
      const retryAttemptId = '00000000-0000-0000-0000-000000000513';
      const retryOfAttemptId = '00000000-0000-0000-0000-000000000512';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'running', session_id: 'agent-retry-outcome' })
      );
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({
          id: retryAttemptId,
          status: 'failed',
          session_id: 'agent-retry-outcome',
          cli_session_id: 'ses_retry_outcome',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: retryOfAttemptId,
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: retryAttemptId,
          status: 'failed',
          session_id: 'agent-retry-outcome',
          cli_session_id: 'ses_retry_outcome',
          retry_reason: 'infra_failure',
          retry_of_attempt_id: retryOfAttemptId,
        })
      );
      // The callback arrives for the retry attempt, with the credential scoped to it.
      const callbackToken = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-status-callback',
        resourceParts: [REVIEW_ID, retryAttemptId],
      });

      const response = await POST(
        makeRequest(
          {
            status: 'failed',
            cloudAgentSessionId: 'agent-retry-outcome',
            kiloSessionId: 'ses_retry_outcome',
            errorMessage: 'Model request timed out',
            terminalReason: 'timeout',
          },
          { attemptId: retryAttemptId, callbackToken }
        ),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          codeReviewId: REVIEW_ID,
          attemptId: retryAttemptId,
          status: 'failed',
          terminalReason: 'timeout',
        })
      );
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      // The review keeps the reason the retry attempt actually ended with.
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({
          errorMessage: 'Model request timed out',
          terminalReason: 'timeout',
        })
      );
    });
  });

  describe('best-effort terminal gate publication', () => {
    const logExceptInTestMock = () =>
      (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;

    it('persists GitLab terminal status before failed publication and continues dispatch', async () => {
      const callOrder: string[] = [];
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockUpdateCodeReviewStatusIfNonTerminal.mockImplementation(async () => {
        callOrder.push('persist');
        return { updated: true };
      });
      mockSetCommitStatus.mockImplementation(async () => {
        callOrder.push('publish');
        throw new Error('GitLab unavailable');
      });

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'fail' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(callOrder.slice(0, 2)).toEqual(['persist', 'publish']);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.any(Object)
      );
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({
          description: 'Kilo Code Review found issues that require attention',
        }),
        'https://gitlab.com'
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: { source: 'code-review-status-gate-check' } })
      );
      expect(mockTryDispatchPendingReviews).toHaveBeenCalled();
    });

    it('persists GitHub terminal status when check run publication fails', async () => {
      const callOrder: string[] = [];
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewStatusIfNonTerminal.mockImplementation(async () => {
        callOrder.push('persist');
        return { updated: true };
      });
      mockUpdateCheckRun.mockImplementation(async () => {
        callOrder.push('publish');
        throw new Error('GitHub unavailable');
      });

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'fail' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(callOrder.slice(0, 2)).toEqual(['persist', 'publish']);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.any(Object)
      );
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({ title: 'Kilo Code Review found issues' }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: { source: 'code-review-status-gate-check' } })
      );
    });

    it('records a GitLab status permission refusal without a gate-check Sentry error', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockSetCommitStatus.mockRejectedValue(
        new GitLabCommitStatusPermissionError(
          42,
          'abc123',
          'failed',
          '/api/v4/projects/42/statuses/abc123',
          'permission_denied',
          403
        )
      );

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'fail' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockCaptureException).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tags: { source: 'code-review-status-gate-check' } })
      );
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_status_forbidden',
        expect.objectContaining({
          event: 'code_review_gitlab_status_forbidden',
          reviewId: REVIEW_ID,
          status: 'completed',
          projectId: 42,
          requestPath: '/api/v4/projects/42/statuses/abc123',
          reason: 'permission_denied',
        })
      );
      expect(mockTryDispatchPendingReviews).toHaveBeenCalled();
    });

    it('treats a missing check run as expected without reporting to Sentry', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCheckRun.mockRejectedValue(new GitHubCheckRunUpdateError(404, 1));

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'pass' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCheckRun).toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(logExceptInTestMock()).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'code_review_gate_check_missing',
          reviewId: REVIEW_ID,
          status: 'completed',
          checkRunId: '12345',
          stage: 'check_run_update',
          request: GITHUB_CHECK_RUN_UPDATE_REQUEST,
          reason: null,
          httpStatus: 404,
        })
      );
    });

    it('reports a persistent check run failure with its HTTP status and request', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const updateError = new GitHubCheckRunUpdateError(500, 3);
      mockUpdateCheckRun.mockRejectedValue(updateError);

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'pass' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(logExceptInTestMock()).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'code_review_gate_check_update_failed',
          reviewId: REVIEW_ID,
          status: 'completed',
          checkRunId: '12345',
          stage: 'check_run_update',
          request: GITHUB_CHECK_RUN_UPDATE_REQUEST,
          reason: null,
          httpStatus: 500,
        })
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        updateError,
        expect.objectContaining({
          tags: { source: 'code-review-status-gate-check' },
          extra: expect.objectContaining({
            stage: 'check_run_update',
            httpStatus: 500,
            request: GITHUB_CHECK_RUN_UPDATE_REQUEST,
          }),
        })
      );
    });

    it('still reports a token issuance 404 and labels the setup stage', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const tokenError = Object.assign(new Error('Not Found'), { status: 404 });
      mockUpdateCheckRun.mockRejectedValue(tokenError);

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'pass' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(logExceptInTestMock()).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'code_review_gate_check_update_failed',
          reviewId: REVIEW_ID,
          status: 'completed',
          checkRunId: '12345',
          stage: 'gate_check_setup',
          request: null,
          reason: null,
          httpStatus: 404,
        })
      );
      expect(logExceptInTestMock()).not.toHaveBeenCalledWith(
        expect.stringContaining('code_review_gate_check_missing')
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        tokenError,
        expect.objectContaining({
          tags: { source: 'code-review-status-gate-check' },
          extra: expect.objectContaining({
            stage: 'gate_check_setup',
            httpStatus: 404,
            request: null,
          }),
        })
      );
    });

    it('reports a check run update deadline as a failure, not as a missing check run', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const deadlineError = new GitHubCheckRunUpdateError(undefined, 2, {
        reason: GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
      });
      mockUpdateCheckRun.mockRejectedValue(deadlineError);

      const response = await POST(
        makeRequest({ status: 'completed', gateResult: 'pass' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(logExceptInTestMock()).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'code_review_gate_check_update_failed',
          reviewId: REVIEW_ID,
          status: 'completed',
          checkRunId: '12345',
          stage: 'check_run_update',
          request: GITHUB_CHECK_RUN_UPDATE_REQUEST,
          reason: GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
          httpStatus: null,
        })
      );
      expect(logExceptInTestMock()).not.toHaveBeenCalledWith(
        expect.stringContaining('code_review_gate_check_missing')
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        deadlineError,
        expect.objectContaining({
          tags: { source: 'code-review-status-gate-check' },
          extra: expect.objectContaining({
            stage: 'check_run_update',
            httpStatus: null,
            reason: GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
          }),
        })
      );
    });
  });

  describe('council decision gate', () => {
    const crit = [{ path: 'a.ts', line: 1, severity: 'critical', rationale: 'x' }];

    const councilManifest = (specialists: unknown[], nonce?: string | null): string => {
      const manifestNonce =
        nonce === undefined ? deriveCouncilManifestNonce(REVIEW_ID, CALLBACK_SECRET) : nonce;
      return `Council review complete.\n<!-- ${COUNCIL_RESULT_MARKER_TAG}${manifestNonce ? ` nonce=${manifestNonce}` : ''} ${JSON.stringify({ specialists })} -->`;
    };

    const makeCouncilReview = (
      aggregationStrategy: 'advisory' | 'unanimous' | 'majority',
      overrides: Partial<CloudAgentCodeReview> = {}
    ): CloudAgentCodeReview =>
      makeReview({
        review_type: 'council',
        manual_config: {
          instructions: null,
          outputMode: 'provider',
          agentConfig: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'base/model',
            council: {
              enabled: true,
              aggregation_strategy: aggregationStrategy,
              specialists: [
                {
                  id: 'security',
                  role: 'security',
                  name: 'Security',
                  enabled: true,
                  required: false,
                  lens: 'security',
                },
                {
                  id: 'performance',
                  role: 'performance',
                  name: 'Performance',
                  enabled: true,
                  required: false,
                  lens: 'performance',
                },
              ],
            },
          },
        },
        ...overrides,
      });

    const findCheckRunConclusion = (): string | undefined => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = mockUpdateCheckRun.mock.calls.at(-1) as any[] | undefined;
      return call?.[4]?.conclusion as string | undefined;
    };

    // The authorizer reads the secret first to verify the attempt proof; the council manifest
    // nonce reads it second.
    it.each([
      ['attempt proof', 1],
      ['council manifest nonce', 2],
    ])(
      'returns 503 without persisting a result when the %s secret read fails',
      async (_label, failingRead) => {
        mockAuthState.credential = { credential: 'sts', scope: 'web:code-review.status-callback' };
        const proofAttempt = makeAttempt({ id: STS_ATTEMPT_ID, code_review_id: STS_REVIEW_ID });
        mockGetCodeReviewCallbackContext.mockResolvedValue({
          review: makeCouncilReview('unanimous', { id: STS_REVIEW_ID }),
          proofAttempt,
          latestAttempt: proofAttempt,
        });
        const proof = await makeStsProof(STS_REVIEW_ID, STS_ATTEMPT_ID);
        const previousRead = globalThis.__kilocodeServerSecretRead;
        let callbackSecretReads = 0;
        installServerSecretRead(async (name, fallback) => {
          if (name !== 'CALLBACK_TOKEN_SECRET') return fallback;
          callbackSecretReads += 1;
          if (callbackSecretReads < failingRead) return fallback;
          throw Object.assign(new Error('synthetic secret outage'), {
            name: 'SecretUnavailableError',
          });
        });
        try {
          const response = await POST(
            makeRequest(
              {
                status: 'completed',
                lastAssistantMessageText: councilManifest(
                  [
                    { specialistId: 'security', findings: [] },
                    { specialistId: 'performance', findings: [] },
                  ],
                  deriveCouncilManifestNonce(STS_REVIEW_ID, CALLBACK_SECRET)
                ),
              },
              { reviewId: STS_REVIEW_ID, attemptId: STS_ATTEMPT_ID, callbackToken: null, proof }
            ),
            makeParams(STS_REVIEW_ID)
          );

          expect(response.status).toBe(503);
          expect(callbackSecretReads).toBe(failingRead);
          expect(mockSetCodeReviewCouncilResult).not.toHaveBeenCalled();
          expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
        } finally {
          globalThis.__kilocodeServerSecretRead = previousRead;
        }
      }
    );

    it('reports a block decision but does NOT gate a manual council run (check stays green)', async () => {
      // Council is manual-only today, so a council review is always a manual run. Manual runs never
      // enforce a merge gate (they report the decision only), so a block decision must NOT fail the
      // check — matching the "does not block merge" copy in the injected Council Review section.
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('unanimous'));

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // The decision is still computed and persisted as block...
      expect(mockSetCodeReviewCouncilResult).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ decision: 'block' })
      );
      // ...but a manual run does not enforce it, so the check is not failed.
      expect(findCheckRunConclusion()).toBe('success');
    });

    it('does NOT post a blocking GitLab commit status for a manual council block', async () => {
      // Finding: without a single gate flag, GitLab's branch would setCommitStatus('failed') on a
      // manual block (which can block MR merge) while the comment says it does not block. The gate
      // must resolve to a non-blocking status for a manual run on GitLab too.
      mockGetCodeReviewById.mockResolvedValue(
        makeCouncilReview('unanimous', {
          platform: 'gitlab',
          platform_project_id: 42,
          check_run_id: null,
        })
      );
      mockGitLabReviewIntegration();

      await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      const call = mockSetCommitStatus.mock.calls.at(-1);
      expect(call?.[3]).toBe('success'); // NOT 'failed'
    });

    it('fails the check for an automated council review when the owner has no agent config', async () => {
      const user = await insertTestUser();
      try {
        mockGetCodeReviewById.mockResolvedValue(
          makeCouncilReview('unanimous', {
            owned_by_user_id: user.id,
            manual_config: null,
          })
        );
        mockGetIntegrationById.mockResolvedValue(makeIntegration({ owned_by_user_id: user.id }));

        const response = await POST(
          makeRequest({
            status: 'completed',
            lastAssistantMessageText: councilManifest([
              { specialistId: 'security', findings: crit },
              { specialistId: 'performance', findings: [] },
            ]),
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockSetCodeReviewCouncilResult).not.toHaveBeenCalled();
        expect(findCheckRunConclusion()).toBe('failure');
      } finally {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    it('fails the check for an automated council review when the agent config has no council', async () => {
      const user = await insertTestUser();
      await db.insert(agent_configs).values({
        owned_by_user_id: user.id,
        agent_type: 'code_review',
        platform: 'github',
        config: { gate_threshold: 'off' },
        is_enabled: true,
        created_by: user.id,
      });
      try {
        mockGetCodeReviewById.mockResolvedValue(
          makeCouncilReview('unanimous', {
            owned_by_user_id: user.id,
            manual_config: null,
          })
        );
        mockGetIntegrationById.mockResolvedValue(makeIntegration({ owned_by_user_id: user.id }));

        const response = await POST(
          makeRequest({
            status: 'completed',
            lastAssistantMessageText: councilManifest([
              { specialistId: 'security', findings: [] },
              { specialistId: 'performance', findings: [] },
            ]),
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockSetCodeReviewCouncilResult).not.toHaveBeenCalled();
        expect(findCheckRunConclusion()).toBe('failure');
      } finally {
        await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, user.id));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    it('fails the GitLab commit status for an automated council review when the owner has no agent config', async () => {
      const user = await insertTestUser();
      try {
        mockGetCodeReviewById.mockResolvedValue(
          makeCouncilReview('unanimous', {
            owned_by_user_id: user.id,
            manual_config: null,
            platform: 'gitlab',
            platform_project_id: 42,
            check_run_id: null,
          })
        );
        mockGetIntegrationById.mockResolvedValue(
          makeIntegration({
            platform: 'gitlab',
            platform_installation_id: null,
            owned_by_user_id: user.id,
          })
        );

        const response = await POST(
          makeRequest({
            status: 'completed',
            lastAssistantMessageText: councilManifest([
              { specialistId: 'security', findings: crit },
              { specialistId: 'performance', findings: [] },
            ]),
          }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockSetCodeReviewCouncilResult).not.toHaveBeenCalled();
        const call = mockSetCommitStatus.mock.calls.at(-1);
        expect(call?.[3]).toBe('failed');
      } finally {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    it('keeps a manual council review green when its manual config has no council', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          review_type: 'council',
          manual_config: {
            instructions: null,
            outputMode: 'provider',
            agentConfig: {
              review_style: 'balanced',
              focus_areas: [],
              model_slug: 'base/model',
            },
          },
        })
      );

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockSetCodeReviewCouncilResult).not.toHaveBeenCalled();
      expect(findCheckRunConclusion()).toBe('success');
    });

    it('passes the check when every specialist passes under unanimous governance', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('unanimous'));

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: [] },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(findCheckRunConclusion()).toBe('success');
    });

    it('records a block decision when a second top-level marker is appended', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('unanimous'));

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: `${councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ])}\n${councilManifest([
            { specialistId: 'security', findings: [] },
            { specialistId: 'performance', findings: [] },
          ])}`,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockSetCodeReviewCouncilResult).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ decision: 'block' })
      );
    });

    it('records a block decision when the completion marker omits the run token', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('unanimous'));

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest(
            [
              { specialistId: 'security', findings: [] },
              { specialistId: 'performance', findings: [] },
            ],
            null
          ),
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockSetCodeReviewCouncilResult).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ decision: 'block' })
      );
    });

    it('never gates in advisory mode even with a blocking finding', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('advisory'));

      const response = await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockSetCodeReviewCouncilResult).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ decision: null })
      );
      expect(findCheckRunConclusion()).toBe('success');
    });

    const findCouncilSectionCall = () =>
      mockUpdateKiloReviewComment.mock.calls.find(
        call => typeof call[4] === 'string' && call[4].includes(COUNCIL_VERDICT_BLOCK_START)
      );

    it('injects the code-owned Council Review section, phrased as "would block" for a manual run', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('unanimous'));

      await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      const call = findCouncilSectionCall();
      expect(call).toBeDefined();
      // Manual jobs never create a check run, so the decision is reported but does not block.
      expect(call?.[4]).toContain('## Council Review');
      expect(call?.[4]).toContain('Would block merge');
      expect(call?.[4]).toContain('does not block merge');
      // Efficiency: the council section is folded into the summary footer update — one fetch,
      // one update, not a separate find+patch pass.
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledTimes(1);
    });

    it('injects an advisory Council Review section (governance info, no merge decision)', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeCouncilReview('advisory'));

      await POST(
        makeRequest({
          status: 'completed',
          lastAssistantMessageText: councilManifest([
            { specialistId: 'security', findings: crit },
            { specialistId: 'performance', findings: [] },
          ]),
        }),
        makeParams(REVIEW_ID)
      );

      const call = findCouncilSectionCall();
      expect(call).toBeDefined();
      expect(call?.[4]).toContain('Advisory review');
      expect(call?.[4]).not.toContain('Would block merge');
    });
  });

  describe('running callback gate check ownership', () => {
    it('skips the GitHub in-progress check run for the sessionless first running callback', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ codeReviewId: REVIEW_ID, status: 'running' })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'running',
        expect.any(Object)
      );
      expect(mockGetIntegrationById).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    });

    it('updates the GitHub check run to in_progress when the running callback carries a session', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({ status: 'in_progress', conclusion: undefined }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('sends the terminal GitHub check run when a failure arrives before any session callback', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'action_required',
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('still posts the GitLab running commit status for a sessionless callback', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();

      const response = await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'running',
        expect.objectContaining({ description: 'Kilo Code Review in progress' }),
        'https://gitlab.com'
      );
    });
  });

  describe('GitHub check run billing messaging', () => {
    it('uses action_required conclusion for billing failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'action_required',
          output: expect.objectContaining({
            title: 'Insufficient credits to run review',
            summary: 'Review could not start because the account has insufficient credits.',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    // Notification only: the customer is told the cause, but the check stays a
    // plain failure and Code Reviewer is not disabled. A provider rate limit is
    // transient and there is nothing to reconfigure.
    it('names the customer key for a byok rate limit without requiring action', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Assistant request was rate limited',
          terminalReason: 'assistant_rate_limited_byok',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Kilo Code Review rate limited',
            summary: 'Your provider API key hit its rate limit.',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    // A customer's exhausted quota will still be exhausted a moment later, so
    // retrying burns a second review against the same closed door.
    it('does not auto-retry a byok rate limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Assistant request was rate limited',
          terminalReason: 'assistant_rate_limited_byok',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
    });

    // The GitLab commit status is built by a separate function from the GitHub
    // check run, so it needs its own coverage.
    it('names the customer key in the GitLab commit status', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Assistant request was rate limited',
          terminalReason: 'assistant_rate_limited_byok',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({
          description: 'Your provider API key hit its rate limit.',
        }),
        'https://gitlab.com'
      );
    });

    // Our own capacity can free up, so this one stays retryable.
    it('still auto-retries a managed key rate limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Assistant request was rate limited',
          terminalReason: 'assistant_rate_limited_managed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreateInfraRetryAttemptIfMissing).toHaveBeenCalled();
    });

    it('uses failure conclusion for non-billing failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Execution exceeded maximum runtime',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Kilo Code Review failed',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('publishes fixed failure copy on the GitHub check run', async () => {
      const errorMessage =
        'Execution exceeded maximum runtime: upstream 502 from the assistant service; owner user:8f14e45f-ceea-467a-9f1a-2f3f4b8b7d21';
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Kilo Code Review failed',
            summary: 'Review failed.',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
      const published = JSON.stringify(mockUpdateCheckRun.mock.calls);
      expect(published).not.toContain('upstream 502');
      expect(published).not.toContain('8f14e45f');
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ errorMessage })
      );
    });

    it('publishes GitLab clone-failure guidance on the GitLab commit status', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Repository clone failed: 403 forbidden',
          terminalReason: 'repository_clone_failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({
          description: expect.stringContaining('GitLab integration has access'),
        }),
        'https://gitlab.com'
      );
    });

    it('publishes fixed failure copy on the GitLab commit status', async () => {
      const errorMessage =
        'Execution exceeded maximum runtime: upstream 502 from the assistant service; owner user:8f14e45f-ceea-467a-9f1a-2f3f4b8b7d21';
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({ platform: 'gitlab', platform_installation_id: null })
      );

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage,
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({ description: 'Kilo Code Review failed' }),
        'https://gitlab.com'
      );
      const published = JSON.stringify(mockSetCommitStatus.mock.calls);
      expect(published).not.toContain('upstream 502');
      expect(published).not.toContain('8f14e45f');
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'failed',
        expect.objectContaining({ errorMessage })
      );
    });

    it('passes the integration GitHub app type to check run updates', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetIntegrationById.mockResolvedValue(makeIntegration({ github_app_type: 'lite' }));

      await POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'in_progress',
          conclusion: undefined,
        }),
        'lite',
        'int-1',
        'workflow'
      );
    });

    it('detects billing from error_message when terminalReason is missing (historical)', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'This is a paid model, please add credits to your account',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          conclusion: 'action_required',
          output: expect.objectContaining({
            title: 'Insufficient credits to run review',
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
    });
  });

  describe('billing PR/MR comment', () => {
    it('posts billing notice on GitHub PR for billing failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockHasPRCommentWithMarker.mockResolvedValue(false);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockHasPRCommentWithMarker).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        '<!-- kilo-billing-notice -->',
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        expect.stringContaining('your account is out of credits'),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('skips billing notice if already posted on GitHub PR', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockHasPRCommentWithMarker.mockResolvedValue(true);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockHasPRCommentWithMarker).toHaveBeenCalled();
      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });

    it('does not post billing notice for non-billing failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Execution exceeded maximum runtime',
          terminalReason: 'upstream_error',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreatePRComment).not.toHaveBeenCalled();
      expect(mockHasPRCommentWithMarker).not.toHaveBeenCalled();
    });

    it('posts billing notice on GitLab MR for billing failures', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockHasMRNoteWithMarker.mockResolvedValue(false);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockHasMRNoteWithMarker).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        '<!-- kilo-billing-notice -->',
        'https://gitlab.com'
      );
      expect(mockCreateMRNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        expect.stringContaining('your account is out of credits'),
        'https://gitlab.com'
      );
    });

    it('skips billing notice if already posted on GitLab MR', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockHasMRNoteWithMarker.mockResolvedValue(true);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockHasMRNoteWithMarker).toHaveBeenCalled();
      expect(mockCreateMRNote).not.toHaveBeenCalled();
    });

    it('includes link to app.kilo.ai in the billing notice', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockHasPRCommentWithMarker.mockResolvedValue(false);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        expect.stringContaining('https://app.kilo.ai/'),
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('suggests switching to a free model in the billing notice', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockHasPRCommentWithMarker.mockResolvedValue(false);

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Insufficient credits',
          terminalReason: 'billing',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        expect.stringContaining('switch to a free model'),
        'standard',
        'int-1',
        'workflow'
      );
    });
  });

  describe('model-not-found provider output', () => {
    it('updates GitHub check runs with actionable cancelled copy', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue(null);
      const detailedErrorMessage =
        'Model not found: kilo/retired-model. Available runtime models: 3. Closest matches: vendor/alpha, vendor/beta.';

      await POST(
        makeRequest({ status: 'failed', errorMessage: detailedErrorMessage }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        12345,
        expect.objectContaining({
          status: 'completed',
          conclusion: 'cancelled',
          output: expect.objectContaining({
            title: 'Selected model is no longer available',
            summary: expect.stringContaining('https://app.kilo.ai/code-reviews'),
          }),
        }),
        'standard',
        'int-1',
        'workflow'
      );
      const publicOutputs = JSON.stringify({
        githubCheck: mockUpdateCheckRun.mock.calls,
        githubSummary: mockCreatePRComment.mock.calls,
      });
      expect(publicOutputs).not.toContain('retired-model');
      expect(publicOutputs).not.toContain('vendor/alpha');
      expect(publicOutputs).not.toContain('Available runtime models');
    });

    it('updates GitLab commit status with actionable cancelled copy', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockFindKiloReviewNote.mockResolvedValue(null);
      const detailedErrorMessage =
        'Model not found: kilo/retired-model. Available runtime models: 3. Closest matches: vendor/alpha, vendor/beta.';

      await POST(
        makeRequest({ status: 'failed', errorMessage: detailedErrorMessage }),
        makeParams(REVIEW_ID)
      );

      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'canceled',
        expect.objectContaining({
          description: expect.stringContaining('https://app.kilo.ai/code-reviews'),
        }),
        'https://gitlab.com'
      );
      const publicOutputs = JSON.stringify({
        gitlabStatus: mockSetCommitStatus.mock.calls,
        gitlabSummary: mockCreateMRNote.mock.calls,
      });
      expect(publicOutputs).not.toContain('retired-model');
      expect(publicOutputs).not.toContain('vendor/alpha');
      expect(publicOutputs).not.toContain('Available runtime models');
    });

    it('creates the canonical GitHub summary when absent', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue(null);

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(mockFindKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        expect.stringContaining('<!-- kilo-review -->'),
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        expect.stringContaining('https://app.kilo.ai/code-reviews'),
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockHasPRCommentWithMarker).not.toHaveBeenCalled();
    });

    it('updates the canonical GitHub summary when present', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue({ commentId: 123, body: 'old summary' });

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        123,
        expect.stringContaining('selected model is no longer available'),
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });

    it('continues model-unavailable summary publication after gate publication fails', async () => {
      const callOrder: string[] = [];
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewStatusIfNonTerminal.mockImplementation(async () => {
        callOrder.push('persist');
        return { updated: true };
      });
      mockUpdateCheckRun.mockImplementation(async () => {
        callOrder.push('publish-gate');
        throw new Error('GitHub unavailable');
      });
      mockFindKiloReviewComment.mockImplementation(async () => {
        callOrder.push('find-summary');
        return null;
      });
      mockCreatePRComment.mockImplementation(async () => {
        callOrder.push('create-summary');
      });

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(callOrder).toEqual(['persist', 'publish-gate', 'find-summary', 'create-summary']);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({ terminalReason: 'model_not_found' })
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: { source: 'code-review-status-gate-check' } })
      );
    });

    it('persists the cancellation if the model-unavailable summary fails to publish', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue(null);
      mockCreatePRComment.mockRejectedValue(new Error('GitHub unavailable'));

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'cancelled',
        expect.objectContaining({ terminalReason: 'model_not_found' })
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          tags: { source: 'code-review-status-failure-summary' },
        })
      );
    });

    it('creates and updates the canonical GitLab note through the same summary path', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockFindKiloReviewNote.mockResolvedValue(null);

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(mockCreateMRNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        expect.stringContaining('<!-- kilo-review -->'),
        'https://gitlab.com'
      );

      jest.clearAllMocks();
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: true });
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt());
      mockGitLabReviewIntegration();
      mockFindKiloReviewNote.mockResolvedValue({ noteId: 321, body: 'old summary' });

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateKiloReviewNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        321,
        expect.stringContaining('https://app.kilo.ai/code-reviews'),
        'https://gitlab.com'
      );
      expect(mockCreateMRNote).not.toHaveBeenCalled();
    });

    it('claims the terminal update before publishing a model-unavailable summary', async () => {
      const callOrder: string[] = [];
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewStatusIfNonTerminal.mockImplementation(async () => {
        callOrder.push('update-parent');
        return { updated: true };
      });
      mockFindKiloReviewComment.mockImplementation(async () => {
        callOrder.push('find-summary');
        return null;
      });
      mockCreatePRComment.mockImplementation(async () => {
        callOrder.push('create-summary');
      });

      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(callOrder).toEqual(['update-parent', 'find-summary', 'create-summary']);
    });

    it('does not publish a duplicate summary if another callback claimed cancellation', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({ updated: false });

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockCreatePRComment).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledTimes(1);
    });
  });

  describe('summary footer guidance', () => {
    it('appends captured history to a completed GitHub summary', async () => {
      const review = makeReview({
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_head_sha: 'previous-head-sha',
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('body with history');

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockAppendPreviousReviewSummaryHistory).toHaveBeenCalledWith(
        'existing body',
        review.previous_summary_body,
        'previous-head-sha',
        { maxBodyCharacters: 65_536, reservedCharacters: 0 }
      );
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('body with history', {
        usage: undefined,
        reviewGuidance: { used: false, ref: null, truncated: false },
      });
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        99,
        'body with history',
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('omits an oversized GitHub footer instead of exceeding the comment limit', async () => {
      const review = makeReview({
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_head_sha: 'previous-head-sha',
        model: 'anthropic/claude-sonnet-4.6',
        total_tokens_in: 1000,
        total_tokens_out: 200,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('body with bounded history');
      mockAppendReviewSummaryFooter.mockReturnValue('x'.repeat(65_537));

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        99,
        'body with bounded history',
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('updates completed GitHub summary with REVIEW.md guidance metadata when used', async () => {
      const review = makeReview({
        repository_review_instructions_used: true,
        repository_review_instructions_ref: 'main',
        repository_review_instructions_truncated: false,
        cli_session_id: 'ses_review_with_cache',
        model: 'anthropic/claude-sonnet-4.6',
        total_tokens_in: 1000,
        total_tokens_out: 200,
        completed_at: '2025-01-01T00:10:00Z',
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'openai/gpt-4o',
        totalTokensIn: 1000,
        totalTokensOut: 200,
        tokensIn: 200,
        tokensOut: 200,
        cachedTokens: 800,
        totalCostMusd: 100,
      });

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockFindKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockAppendPreviousReviewSummaryHistory).toHaveBeenCalledWith(
        'existing body',
        null,
        null,
        { maxBodyCharacters: 65_536, reservedCharacters: 8 }
      );
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_review_with_cache',
        '2025-01-01T00:00:00Z',
        '2025-01-01T00:10:00Z'
      );
      expect(mockBackfillCodeReviewUsage).toHaveBeenCalledWith(REVIEW_ID, {
        totalTokensIn: 1000,
        totalTokensOut: 200,
        totalCostMusd: 100,
      });
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('existing body', {
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          tokensIn: 200,
          tokensOut: 200,
          cachedTokens: 800,
        },
        reviewGuidance: { used: true, ref: 'main', truncated: false },
      });
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        99,
        'body with footer',
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('updates completed GitLab summary with REVIEW.md guidance metadata when used', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        repository_review_instructions_used: true,
        repository_review_instructions_ref: 'main',
        repository_review_instructions_truncated: true,
        model: 'anthropic/claude-sonnet-4.6',
        total_tokens_in: 1000,
        total_tokens_out: 200,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockObserveKiloReviewNotes).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        'https://gitlab.com'
      );
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith(VERIFIED_GITLAB_NOTE_BODY, {
        usage: {
          model: 'anthropic/claude-sonnet-4.6',
          tokensIn: 1000,
          tokensOut: 200,
          cachedTokens: 0,
        },
        reviewGuidance: { used: true, ref: 'main', truncated: true },
      });
      expect(mockUpdateKiloReviewNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        88,
        'body with footer',
        'https://gitlab.com'
      );
    });

    it('updates guidance footer when usage data is unavailable', async () => {
      const review = makeReview({
        repository_review_instructions_used: true,
        repository_review_instructions_ref: 'main',
        repository_review_instructions_truncated: false,
        model: null,
        total_tokens_in: null,
        total_tokens_out: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('existing body', {
        usage: undefined,
        reviewGuidance: { used: true, ref: 'main', truncated: false },
      });
      expect(mockUpdateKiloReviewComment).toHaveBeenCalled();
    });

    it('does not append guidance when metadata says unused', async () => {
      const review = makeReview({
        repository_review_instructions_used: false,
        repository_review_instructions_ref: null,
        repository_review_instructions_truncated: false,
        model: null,
        total_tokens_in: null,
        total_tokens_out: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('existing body', {
        usage: undefined,
        reviewGuidance: { used: false, ref: null, truncated: false },
      });
      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
    });
  });

  describe('request-scoped GitHub reuse and completion usage', () => {
    const markedSummary =
      '<!-- kilo-review -->\n## Code Review Summary\n\n**Status:** No Issues Found';

    it('scans once, reads the observed comment fresh once, and skips the paginated fallback', async () => {
      const actualPublicationOutcome = jest.requireActual<typeof recordPublicationOutcomeModule>(
        '@/lib/code-reviews/summary/record-publication-outcome'
      );
      const actualPublicationStatus = jest.requireActual<typeof publicationStatusModule>(
        '@/lib/code-reviews/summary/publication-status'
      );
      mockRecordCodeReviewPublicationOutcome.mockImplementation(
        actualPublicationOutcome.recordCodeReviewPublicationOutcome
      );
      mockClassifyCodeReviewPublication.mockImplementation(
        actualPublicationStatus.classifyCodeReviewPublication
      );
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ previous_summary_body: null, previous_summary_observed: true })
      );
      mockFindKiloReviewComment.mockResolvedValue({ commentId: 99, body: markedSummary });
      mockReadKiloReviewCommentIfFresh.mockResolvedValue({ commentId: 99, body: markedSummary });
      mockAppendReviewSummaryFooter.mockReturnValueOnce('body with footer');

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockReadKiloReviewCommentIfFresh).toHaveBeenCalledTimes(1);
      expect(mockReadKiloReviewCommentIfFresh).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        99,
        'standard',
        'int-1',
        'workflow'
      );
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockCreateGitHubInstallationClientScope).toHaveBeenCalledTimes(1);
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockGitHubAdapterScopes.updateCheckRun).toEqual([mockGitHubClientScope]);
      expect(mockGitHubAdapterScopes.addReactionToPR).toEqual([mockGitHubClientScope]);
      expect(mockGitHubAdapterScopes.findKiloReviewComment).toEqual([mockGitHubClientScope]);
      expect(mockGitHubAdapterScopes.readKiloReviewCommentIfFresh).toEqual([mockGitHubClientScope]);
      expect(mockGitHubAdapterScopes.updateKiloReviewComment).toEqual([mockGitHubClientScope]);
    });

    it('skips the summary PATCH when the comment changed between observation and refresh', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ model: 'openai/gpt-5', total_tokens_in: 100, total_tokens_out: 20 })
      );
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'recorded',
        observation: { kind: 'found', commentId: 99, body: 'observed summary' },
      });
      mockReadKiloReviewCommentIfFresh.mockResolvedValue({
        commentId: 99,
        body: 'edited summary',
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockReadKiloReviewCommentIfFresh).toHaveBeenCalledTimes(1);
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
    });

    it('falls back to findKiloReviewComment using shared scope when publication observed missing', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ model: 'openai/gpt-5', total_tokens_in: 100, total_tokens_out: 20 })
      );
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'recorded',
        observation: { kind: 'missing' },
      });
      mockFindKiloReviewComment.mockResolvedValue({
        commentId: 777,
        body: '<!-- kilo-review -->\nLate visible summary',
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockReadKiloReviewCommentIfFresh).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockGitHubAdapterScopes.findKiloReviewComment).toEqual([mockGitHubClientScope]);
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledTimes(1);
    });

    it('uses analytics completion committedUsage without a second review read', async () => {
      const review = makeReview({
        model: null,
        total_tokens_in: null,
        total_tokens_out: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({
          id: 'attempt-analytics',
          session_id: 'agent-session',
          analytics_enabled_at_dispatch: true,
        })
      );
      mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({
        outcome: 'applied',
        committedUsage: {
          cli_session_id: 'ses_analytics_committed',
          completed_at: '2025-01-01T00:07:00Z',
          model: 'openai/gpt-5',
          total_tokens_in: 900,
          total_tokens_out: 250,
        },
      });
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'openai/gpt-5',
        totalTokensIn: 900,
        totalTokensOut: 250,
        tokensIn: 750,
        tokensOut: 250,
        cachedTokens: 150,
        totalCostMusd: 40,
      });
      const marker =
        '<!-- kilo-review-analytics:v1 {"schemaVersion":1,"taxonomyVersion":1,"change":{"type":"feature","impact":"medium","complexity":"high","confidence":"high"},"findings":[]} -->';

      const response = await POST(
        makeRequest({
          status: 'completed',
          sessionId: 'agent-session',
          cliSessionId: 'ses_analytics_committed',
          lastAssistantMessageText: `Review complete.\n${marker}`,
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetCodeReviewById).toHaveBeenCalledTimes(1);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_analytics_committed',
        '2025-01-01T00:00:00Z',
        '2025-01-01T00:07:00Z'
      );
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('existing body', {
        usage: {
          model: 'openai/gpt-5',
          tokensIn: 750,
          tokensOut: 250,
          cachedTokens: 150,
        },
        reviewGuidance: { used: false, ref: null, truncated: false },
      });
    });

    it('uses the committed usage fields without a second review read', async () => {
      const review = makeReview({
        model: null,
        total_tokens_in: null,
        total_tokens_out: null,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockUpdateCodeReviewStatusIfNonTerminal.mockResolvedValue({
        updated: true,
        committedUsage: {
          cli_session_id: 'ses_callback_committed',
          completed_at: '2025-01-01T00:05:00Z',
          model: 'openai/gpt-5',
          total_tokens_in: 1200,
          total_tokens_out: 340,
        },
      });
      mockGetSessionUsageFromBilling.mockResolvedValue({
        model: 'openai/gpt-5',
        totalTokensIn: 1200,
        totalTokensOut: 340,
        tokensIn: 1000,
        tokensOut: 340,
        cachedTokens: 200,
        totalCostMusd: 50,
      });

      const response = await POST(
        makeRequest({ status: 'completed', cliSessionId: 'ses_callback_committed' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockGetCodeReviewById).toHaveBeenCalledTimes(1);
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.objectContaining({ cliSessionId: 'ses_callback_committed' })
      );
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledWith(
        'ses_callback_committed',
        '2025-01-01T00:00:00Z',
        '2025-01-01T00:05:00Z'
      );
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalledWith('existing body', {
        usage: {
          model: 'openai/gpt-5',
          tokensIn: 1000,
          tokensOut: 340,
          cachedTokens: 200,
        },
        reviewGuidance: { used: false, ref: null, truncated: false },
      });
    });
  });

  describe('failure summary comment', () => {
    // `cloudAgentSessionId` is what gates structured failure parsing on the
    // route, so a payload without it never resolves a terminal reason.
    const byokRateLimitRequest = {
      cloudAgentSessionId: 'agent_1',
      status: 'failed',
      failure: {
        code: 'assistant_error',
        assistantReason: 'rate_limited',
        providerOwnership: 'byok',
      },
    };

    it('replaces the GitHub summary with the authored notice and collapses history', async () => {
      const review = makeReview({
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_head_sha: 'previous-head-sha',
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('notice with history');

      await POST(makeRequest(byokRateLimitRequest), makeParams(REVIEW_ID));

      expect(mockAppendPreviousReviewSummaryHistory).toHaveBeenCalledWith(
        expect.stringContaining('<!-- kilo-review -->'),
        review.previous_summary_body,
        'previous-head-sha',
        { maxBodyCharacters: 65_536 }
      );
      expect(mockUpdateKiloReviewComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        99,
        'notice with history',
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('creates the summary comment when the pull request has none yet', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockResolvedValue(null);
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('notice only');

      await POST(makeRequest(byokRateLimitRequest), makeParams(REVIEW_ID));

      expect(mockCreatePRComment).toHaveBeenCalledWith(
        'inst-1',
        'owner',
        'repo',
        1,
        'notice only',
        'standard',
        'int-1',
        'workflow'
      );
    });

    it('replaces the GitLab note with the GitLab clone-failure notice', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('notice with history');

      await POST(
        makeRequest({
          status: 'failed',
          errorMessage: 'Repository clone failed: 403 forbidden',
          terminalReason: 'repository_clone_failed',
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockAppendPreviousReviewSummaryHistory).toHaveBeenCalledWith(
        expect.stringMatching(/GitLab\s+integration has access/),
        null,
        null,
        { maxBodyCharacters: 65_536 }
      );
      expect(mockUpdateKiloReviewNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        88,
        'notice with history',
        'https://gitlab.com'
      );
    });

    it('replaces the GitLab note with the authored notice', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockAppendPreviousReviewSummaryHistory.mockReturnValue('notice with history');

      await POST(makeRequest(byokRateLimitRequest), makeParams(REVIEW_ID));

      expect(mockUpdateKiloReviewNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        88,
        'notice with history',
        'https://gitlab.com'
      );
    });

    // The notice is published to a pull request that may be public, so only
    // reasons with reviewed copy are allowed to write one. Everything else must
    // stay in the checks tab rather than leak an internal error string.
    it('writes nothing for a failure without authored copy', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          failure: { stage: 'agent_activity', code: 'wrapper_error_after_activity' },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });

    // A managed-key rate limit is Kilo's own quota. Telling the customer to
    // check their provider key would be wrong.
    it('writes nothing for a managed key rate limit', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(
        makeRequest({
          cloudAgentSessionId: 'agent_1',
          status: 'failed',
          failure: {
            code: 'assistant_error',
            assistantReason: 'rate_limited',
            providerOwnership: 'managed',
          },
        }),
        makeParams(REVIEW_ID)
      );

      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });

    it('writes nothing on a successful review', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });

    it('leaves Bitbucket untouched', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'bitbucket', check_run_id: null })
      );

      await POST(makeRequest(byokRateLimitRequest), makeParams(REVIEW_ID));

      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
      expect(mockCreatePRComment).not.toHaveBeenCalled();
    });
  });

  describe('code_review_settled outbox emission', () => {
    beforeEach(async () => {
      await db.delete(analytics_event_outbox).where(sql`true`);
      await db.delete(operation_ledgers).where(sql`true`);
    });

    afterAll(async () => {
      await db.delete(analytics_event_outbox).where(sql`true`);
      await db.delete(operation_ledgers).where(sql`true`);
    });

    async function admitReview(userId = 'user-1') {
      return admitOperation(db, {
        userId,
        domain: 'code_review',
        intent: 'manual',
        operationKey: `review:${REVIEW_ID}`,
        taxonomy: 'never-replay',
        leaseSeconds: 60,
      });
    }

    it('emits one code_review_settled row from the analytics completion branch', async () => {
      await admitReview();
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      const rows = await db.select().from(analytics_event_outbox);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_name).toBe('code_review_settled');
      expect(rows[0]?.properties).toMatchObject({ outcome: 'completed', intent: 'manual' });
    });

    it('emits one code_review_settled row from the model-not-found terminal branch', async () => {
      await admitReview();
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage: 'Model not found: kilo/retired-model' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      const rows = await db.select().from(analytics_event_outbox);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_name).toBe('code_review_settled');
      expect(rows[0]?.properties).toMatchObject({ outcome: 'no_op' });
    });

    it('emits one code_review_settled row from the generic terminal branch', async () => {
      await admitReview();
      mockGetCodeReviewById.mockResolvedValue(makeReview());

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      const rows = await db.select().from(analytics_event_outbox);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_name).toBe('code_review_settled');
      expect(rows[0]?.properties).toMatchObject({ outcome: 'completed' });
    });

    it('settles on the terminal short-circuit when a terminal callback is redelivered', async () => {
      await admitReview();
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ status: 'failed', terminal_reason: 'timeout' })
      );

      const response = await POST(
        makeRequest({ status: 'failed', errorMessage: 'Execution exceeded maximum runtime' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Review already in terminal state',
      });
      const rows = await db.select().from(analytics_event_outbox);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_name).toBe('code_review_settled');
      expect(rows[0]?.properties).toMatchObject({ outcome: 'failed' });
    });
  });

  describe('publication recording', () => {
    const attemptId = '00000000-0000-0000-0000-000000000101';
    const flushBackgroundTasks = () => new Promise(resolve => setImmediate(resolve));

    const makeKiloReview = (overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview =>
      makeReview({
        manual_config: {
          instructions: null,
          outputMode: 'kilo',
          agentConfig: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'base/model',
          },
        },
        ...overrides,
      });

    const bitbucketOrganizationId = '00000000-0000-4000-8000-000000000077';

    const makeBitbucketReview = (
      overrides: Partial<CloudAgentCodeReview> = {}
    ): CloudAgentCodeReview =>
      makeReview({
        platform: 'bitbucket',
        owned_by_organization_id: bitbucketOrganizationId,
        owned_by_user_id: null,
        repo_full_name: 'acme/widgets',
        pr_number: 42,
        check_run_id: null,
        provider_repository_id: '00000000-0000-4000-8000-000000000099',
        ...overrides,
      });

    const makeBitbucketIntegration = (
      overrides: Partial<PlatformIntegration> = {}
    ): PlatformIntegration =>
      makeIntegration({
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        owned_by_organization_id: bitbucketOrganizationId,
        owned_by_user_id: null,
        integration_status: 'active',
        platform_installation_id: null,
        platform_account_id: '{00000000-0000-4000-8000-000000000088}',
        platform_account_login: 'acme',
        repositories: [
          {
            id: '00000000-0000-4000-8000-000000000099',
            name: 'widgets',
            full_name: 'acme/widgets',
            private: true,
          },
        ],
        ...overrides,
      });

    it('records the GitHub summary observation before patching the comment', async () => {
      const review = makeReview({
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_observed: true,
        model: 'anthropic/claude-sonnet-4.6',
        total_tokens_in: 1000,
        total_tokens_out: 200,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockFindKiloReviewComment.mockResolvedValue({ commentId: 99, body: 'lookup body' });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith({
        attemptId,
        reviewId: REVIEW_ID,
        platform: 'github',
        platformIntegrationId: review.platform_integration_id,
        review,
        integration: expect.objectContaining({ id: 'int-1' }),
        clientScope: mockGitHubClientScope,
        repoFullName: review.repo_full_name,
        prNumber: review.pr_number,
        previousSummaryBody: review.previous_summary_body,
        previousSummaryObserved: true,
        shouldPublish: true,
      });
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      expect(mockCreateGitHubInstallationClientScope).toHaveBeenCalledTimes(1);
      expect(mockRecordCodeReviewPublicationOutcome.mock.invocationCallOrder[0]).toBeLessThan(
        mockUpdateKiloReviewComment.mock.invocationCallOrder[0]
      );
    });

    it('reuses the verified GitLab note observation for classification and update', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_observed: true,
        model: 'anthropic/claude-sonnet-4.6',
        total_tokens_in: 1000,
        total_tokens_out: 200,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();
      const verifiedBody = '<!-- kilo-review -->\n## Code Review Summary\n\nVerified findings';
      mockObserveKiloReviewNotes.mockResolvedValue({
        complete: true,
        trustedNotes: [{ noteId: 88, body: verifiedBody, updatedAt: GITLAB_NOTE_UPDATED_AT }],
        otherAuthorMarker: false,
      });
      mockFindKiloReviewNote.mockResolvedValue({ noteId: 88, body: 'should-not-be-used' });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockObserveKiloReviewNotes).toHaveBeenCalledTimes(1);
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
      // The route reuses the verifier's own classification instead of running
      // the policy a second time.
      expect(mockClassifyCodeReviewPublication).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus.mock.invocationCallOrder[0]).toBeLessThan(
        mockUpdateKiloReviewNote.mock.invocationCallOrder[0]
      );
    });

    it('logs one published event for a verified GitLab note', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_observed: true,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_publication_published',
        expect.objectContaining({
          event: 'code_review_gitlab_publication_published',
          provider: 'gitlab',
          outcome: 'published',
          publicationStatus: 'published',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
    });

    it('records the verified GitLab publication before a rejected reaction', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_observed: true,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();
      mockAddReactionToMR.mockRejectedValueOnce(new Error('reaction failed'));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus.mock.invocationCallOrder[0]).toBeLessThan(
        mockAddReactionToMR.mock.invocationCallOrder[0]
      );
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_publication_published',
        expect.objectContaining({
          outcome: 'published',
          publicationStatus: 'published',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
      expect(
        logExceptInTest.mock.calls.filter(([message]) =>
          String(message).includes('code_review_gitlab_publication_unknown')
        )
      ).toHaveLength(0);
    });

    it('does not log a publication event when the status was already recorded', async () => {
      const review = makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        previous_summary_body: '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings',
        previous_summary_observed: true,
      });
      mockGetCodeReviewById.mockResolvedValue(review);
      mockGitLabReviewIntegration();
      mockRecordCodeReviewAttemptPublicationStatus.mockResolvedValue('already_recorded');

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(
        logExceptInTest.mock.calls.filter(([message]) =>
          String(message).includes('code_review_gitlab_publication_')
        )
      ).toHaveLength(0);
    });

    it('logs a skipped event when provider publication is disabled', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          platform: 'gitlab',
          platform_project_id: 42,
          check_run_id: null,
          manual_config: {
            instructions: null,
            outputMode: 'kilo',
            agentConfig: {
              review_style: 'balanced',
              focus_areas: [],
              model_slug: 'base/model',
            },
          },
        })
      );

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_publication_skipped',
        expect.objectContaining({
          outcome: 'skipped',
          reason: 'provider_publication_disabled',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
    });

    it('leaves the GitHub publication outcome to the helper when the summary lookup rejects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockFindKiloReviewComment.mockRejectedValue(new Error('summary lookup failed'));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalled();
      expect(mockClassifyCodeReviewPublication).not.toHaveBeenCalled();
      expect(mockUpdateKiloReviewComment).not.toHaveBeenCalled();
    });

    describe('GitHub summary re-read', () => {
      const actualPublicationOutcome = jest.requireActual<typeof recordPublicationOutcomeModule>(
        '@/lib/code-reviews/summary/record-publication-outcome'
      );
      const actualPublicationStatus = jest.requireActual<typeof publicationStatusModule>(
        '@/lib/code-reviews/summary/publication-status'
      );
      const markedSummary =
        '<!-- kilo-review -->\n## Code Review Summary\n\n**Status:** No Issues Found';

      function useRealPublicationOutcome() {
        mockRecordCodeReviewPublicationOutcome.mockImplementation(
          actualPublicationOutcome.recordCodeReviewPublicationOutcome
        );
        mockClassifyCodeReviewPublication.mockImplementation(
          actualPublicationStatus.classifyCodeReviewPublication
        );
      }

      async function postWithRecheck(options: {
        first: () => Promise<{ commentId: number; body: string } | null>;
        second: () => Promise<{ commentId: number; body: string } | null>;
      }) {
        const firstLookup = Promise.withResolvers<void>();
        mockFindKiloReviewComment
          .mockImplementationOnce(async () => {
            firstLookup.resolve();
            return options.first();
          })
          .mockImplementation(() => options.second());

        const responsePromise = POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
        // Wait for the first lookup, then await the response. The helper's real
        // two-second re-read delay is part of that response time.
        await firstLookup.promise;

        return {
          response: await responsePromise,
          publicationEvents: (
            jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
              logExceptInTest: jest.Mock;
            }
          ).logExceptInTest.mock.calls.filter(([message]) =>
            String(message).includes('code_review_github_')
          ),
        };
      }

      it('records published when the summary appears on the bounded re-read', async () => {
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ previous_summary_body: null, previous_summary_observed: true })
        );
        useRealPublicationOutcome();

        const { response, publicationEvents } = await postWithRecheck({
          first: async () => null,
          second: async () => ({ commentId: 99, body: markedSummary }),
        });

        expect(response.status).toBe(200);
        expect(mockClaimCodeReviewAttemptPublicationOutcome).toHaveBeenCalledTimes(1);
        expect(mockClaimCodeReviewAttemptPublicationOutcome).toHaveBeenCalledWith({
          attemptId,
          reviewId: REVIEW_ID,
          status: 'published',
          sentence: null,
        });
        expect(publicationEvents).toHaveLength(1);
        expect(publicationEvents[0]?.[0]).toBe(
          '[code-review-status] code_review_github_publication_published'
        );
        expect(publicationEvents[0]?.[1]).toEqual(
          expect.objectContaining({
            recheck: true,
            recheckResult: 'found',
            publicationStatus: 'published',
          })
        );
        expect(mockFindKiloReviewComment.mock.invocationCallOrder[1]).toBeLessThan(
          mockClaimCodeReviewAttemptPublicationOutcome.mock.invocationCallOrder[0]
        );
      }, 20_000);

      it('records missing with the existing sentence when both lookups find nothing', async () => {
        mockGetCodeReviewById.mockResolvedValue(
          makeReview({ previous_summary_body: null, previous_summary_observed: true })
        );
        useRealPublicationOutcome();

        const { response, publicationEvents } = await postWithRecheck({
          first: async () => null,
          second: async () => null,
        });

        expect(response.status).toBe(200);
        expect(mockClaimCodeReviewAttemptPublicationOutcome).toHaveBeenCalledWith({
          attemptId,
          reviewId: REVIEW_ID,
          status: 'missing',
          sentence: actualPublicationOutcome.CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
        });
        // A confirmed miss stays a record-only outcome on GitHub.
        expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
        expect(publicationEvents).toHaveLength(1);
        expect(publicationEvents[0]?.[1]).toEqual(
          expect.objectContaining({
            event: 'code_review_github_summary_missing',
            recheck: true,
            recheckResult: 'empty',
          })
        );
      }, 20_000);
    });

    it('returns a retryable 500 when the GitLab summary observation fails before the last delivery', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(new Error('summary lookup failed'));

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        reason: 'code_review_gitlab_summary_unverified',
      });
      // The line names the failed step and the delivery, so a bounded log proves
      // why verification failed without a token or note body.
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'observation',
          errorCategory: 'other',
          errorName: 'Error',
          deliveryAttempt: 1,
          deliveryAttemptLimit: 5,
          finalDelivery: false,
        })
      );
      // An unverifiable lookup must not claim completion, record a write-once
      // outcome, run success effects, or patch the note.
      expect(mockObserveKiloReviewNotes).toHaveBeenCalledTimes(1);
      expect(mockClassifyCodeReviewPublication).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockUpdateKiloReviewNote).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
    });

    it('reports a per-request deadline as a timeout, not as an unknown category', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      );

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'observation',
          errorCategory: 'timeout',
          finalDelivery: false,
        })
      );
    });

    it('reports a plain TypeError by name instead of guessing a network failure', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(new TypeError('invalid note payload'));

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'observation',
          errorCategory: 'other',
          errorName: 'TypeError',
          finalDelivery: false,
        })
      );
    });

    it('reports a transient instance resolution failure as a network category', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(
        new GitLabInstanceUrlError('GitLab instance URL host could not be resolved.', {
          transient: true,
        })
      );

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'instance',
          errorCategory: 'network',
          finalDelivery: false,
        })
      );
    });

    it('reports the notes request status when the notes list is refused', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(new GitLabNotesObservationError('notes', 500));

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'notes',
          gitlabStatus: 500,
          finalDelivery: false,
        })
      );
    });

    it('completes with publication unknown on the last delivery when the GitLab note read fails', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockRejectedValue(new GitLabNotesObservationError('user', 403));

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 5, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // The last attempt names the refused GitLab call and its status.
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'lookup_error',
          gitlabCall: 'user',
          gitlabStatus: 403,
          deliveryAttempt: 5,
          deliveryAttemptLimit: 5,
          finalDelivery: true,
        })
      );
      // No redelivery follows, so the completion is claimed and the outcome is
      // recorded as unknown instead of leaving the review running.
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ codeReviewId: REVIEW_ID, status: 'completed' })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.anything()
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      // A failed observation is not a confirmed miss, so no missing-publication
      // failure and no second note read run.
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
    });

    it('skips the token-dependent GitLab effects when the final delivery cannot resolve a token', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'gitlab', platform_project_id: 42, check_run_id: null })
      );
      mockGitLabReviewIntegration();
      mockGetValidGitLabProjectAccessToken.mockRejectedValueOnce(
        new Error('credential broker unavailable')
      );

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 5, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // The broker is asked once, before the claim. A retry for each provider
      // effect would add sequential lookups on the last delivery.
      expect(mockGetValidGitLabProjectAccessToken).toHaveBeenCalledTimes(1);
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ codeReviewId: REVIEW_ID, status: 'completed' })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.anything()
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_effects_skipped',
        expect.objectContaining({
          reviewId: REVIEW_ID,
          attemptId,
          reason: 'token_unavailable',
        })
      );
      // No token-dependent provider effect runs: no commit status, reaction,
      // note lookup or footer write.
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
      expect(mockUpdateKiloReviewNote).not.toHaveBeenCalled();
    });

    it('records not_applicable through the helper for a kilo-mode completion without a provider lookup', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeKiloReview());

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ attemptId, platform: 'github', shouldPublish: false })
      );
      expect(mockGetIntegrationById).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
    });

    it('leaves the GitHub publication outcome to the helper when provider mode has no integration', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetIntegrationById.mockResolvedValue(null as unknown as PlatformIntegration);

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ attemptId, platform: 'github', shouldPublish: true })
      );
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
    });

    it('skips provider effects when the review integration belongs to another owner', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetIntegrationById.mockResolvedValue(makeIntegration({ owned_by_user_id: 'other-user' }));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ platformIntegrationId: null, shouldPublish: true })
      );
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    });

    it('records unknown for a completed Bitbucket review without a provider read', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'bitbucket', check_run_id: null })
      );

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockClassifyCodeReviewPublication).toHaveBeenCalledWith({ kind: 'unknown' });
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_bitbucket_publication_unknown',
        expect.objectContaining({
          outcome: 'unknown',
          reason: 'verification_unavailable',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
    });

    it('records published for a completed Bitbucket review verified through the broker', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview());
      mockGetIntegrationById.mockResolvedValue(makeBitbucketIntegration());
      mockVerifyBitbucketReviewSummaryForCompletion.mockResolvedValue({
        kind: 'published',
        commentId: 7,
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      await flushBackgroundTasks();

      expect(response.status).toBe(200);
      expect(mockVerifyBitbucketReviewSummaryForCompletion).toHaveBeenCalledWith({
        review: expect.objectContaining({ id: REVIEW_ID, platform: 'bitbucket' }),
        integration: expect.objectContaining({ id: 'int-1' }),
        attemptStartedAt: '2025-01-01T00:00:00Z',
      });
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledTimes(1);
      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_bitbucket_publication_published',
        expect.objectContaining({
          event: 'code_review_bitbucket_publication_published',
          provider: 'bitbucket',
          outcome: 'published',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
    });

    it('records missing without failing the completed Bitbucket review', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview());
      mockGetIntegrationById.mockResolvedValue(makeBitbucketIntegration());
      mockVerifyBitbucketReviewSummaryForCompletion.mockResolvedValue({ kind: 'missing' });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      await flushBackgroundTasks();

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'missing'
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.anything()
      );
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      expect(logExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_bitbucket_summary_missing',
        expect.objectContaining({
          event: 'code_review_bitbucket_summary_missing',
          provider: 'bitbucket',
          outcome: 'failed',
          reason: 'summary_missing',
          reviewId: REVIEW_ID,
          attemptId,
        })
      );
    });

    it('keeps a completed Bitbucket review completed when the summary read is unreadable', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview());
      mockGetIntegrationById.mockResolvedValue(makeBitbucketIntegration());
      mockVerifyBitbucketReviewSummaryForCompletion.mockResolvedValue({
        kind: 'unknown',
        reason: 'summary_read_failed',
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      await flushBackgroundTasks();

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.anything()
      );
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
    });

    it('does not re-verify or emit a second outcome on a duplicate Bitbucket completion', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview());
      mockGetIntegrationById.mockResolvedValue(makeBitbucketIntegration());
      mockVerifyBitbucketReviewSummaryForCompletion.mockResolvedValue({
        kind: 'published',
        commentId: 7,
      });

      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      await flushBackgroundTasks();

      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview({ status: 'completed' }));
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({ status: 'completed' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'completed' }));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockVerifyBitbucketReviewSummaryForCompletion).toHaveBeenCalledTimes(1);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledTimes(1);
    });

    it('acknowledges and dispatches while a stalled Bitbucket summary read is pending', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeBitbucketReview());
      mockGetIntegrationById.mockResolvedValue(makeBitbucketIntegration());
      mockGetBotUserId.mockResolvedValue('bitbucket-review-bot');
      let resolveVerification!: (value: unknown) => void;
      mockVerifyBitbucketReviewSummaryForCompletion.mockReturnValue(
        new Promise(resolve => {
          resolveVerification = resolve;
        })
      );

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockTryDispatchPendingReviews).toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();

      resolveVerification({ kind: 'published', commentId: 7 });
      await flushBackgroundTasks();
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
    });

    it('still runs provider effects then returns 500 when the publication write fails', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          model: 'anthropic/claude-sonnet-4.6',
          total_tokens_in: 1000,
          total_tokens_out: 200,
        })
      );
      mockFindKiloReviewComment.mockResolvedValue({ commentId: 99, body: 'lookup body' });
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'write_failed',
        observation: { kind: 'not_read' },
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(500);
      expect(mockFindKiloReviewComment).toHaveBeenCalled();
      expect(mockUpdateKiloReviewComment).toHaveBeenCalled();
      expect(mockUpdateCheckRun).toHaveBeenCalled();
      expect(mockAddReactionToPR).toHaveBeenCalled();
    });

    it('returns 500 for an already-terminal completed replay whose publication write failed', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({ status: 'completed' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'completed' }));
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'write_failed',
        observation: { kind: 'not_read' },
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(500);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ reviewId: REVIEW_ID, platform: 'github', shouldPublish: true })
      );
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    });

    it('does not record a failed Bitbucket callback even with an integration', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({ platform: 'bitbucket', check_run_id: null })
      );

      const response = await POST(
        makeRequest({
          status: 'failed',
          terminalReason: 'billing',
          errorMessage: 'Insufficient credits',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      const json = await response.json();
      // A billing failure is unretryable, so the callback must have walked past
      // the infra-retry short-circuit into the provider block rather than
      // returning early with a retry outcome.
      expect(json).not.toMatchObject({ skipped: 'already-retried' });
      expect(json).not.toMatchObject({ retried: true });
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
      expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
      expect(mockFindKiloReviewNote).not.toHaveBeenCalled();
    });

    it('does not record a failed GitHub callback whose reaction rejects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockAddReactionToPR.mockRejectedValueOnce(new Error('reaction failed'));

      const response = await POST(
        makeRequest({
          status: 'failed',
          terminalReason: 'billing',
          errorMessage: 'Insufficient credits',
        }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // Reaching the reaction proves the provider block ran; its rejection must
      // be swallowed without recording a publication status for the failure.
      expect(mockAddReactionToPR).toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
    });

    it('does not call the publication helper for non-applied callbacks', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      await POST(makeRequest({ status: 'failed' }), makeParams(REVIEW_ID));

      mockGetCodeReviewById.mockResolvedValue(makeReview());
      await POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));

      mockGetCodeReviewById.mockResolvedValue(makeReview());
      await POST(
        makeRequest({ status: 'interrupted', errorMessage: 'User interrupted' }),
        makeParams(REVIEW_ID)
      );

      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockUpdateCodeReviewAttemptForCallback.mockResolvedValue(
        makeAttempt({ id: '00000000-0000-0000-0000-000000000201' })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ id: '00000000-0000-0000-0000-000000000202' })
      );
      await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'completed', analytics_enabled_at_dispatch: true })
      );
      mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({ outcome: 'stale' });
      await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(mockRecordCodeReviewPublicationOutcome).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
    });

    it('records the publication outcome for an analytics duplicate replay', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ status: 'completed', analytics_enabled_at_dispatch: true })
      );
      mockFinalizeCompletedCodeReviewWithAnalytics.mockResolvedValue({ outcome: 'duplicate' });

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledTimes(1);
      expect(mockRecordCodeReviewPublicationOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ reviewId: REVIEW_ID, platform: 'github' })
      );
      expect(mockUpdateCheckRun).not.toHaveBeenCalled();
      expect(mockAddReactionToPR).not.toHaveBeenCalled();
    });

    it('hands only a winning completion to fixed-thread resolution', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(mockResolveConfirmedReviewThreads).toHaveBeenCalledTimes(1);
      expect(mockResolveConfirmedReviewThreads).toHaveBeenCalledWith(
        expect.objectContaining({ review: expect.objectContaining({ id: REVIEW_ID }) })
      );
    });

    it('does not replay fixed-thread resolution for a terminal duplicate', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview({ status: 'completed' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'completed' }));

      await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(mockResolveConfirmedReviewThreads).not.toHaveBeenCalled();
    });

    it('does not resolve fixed threads for a failed completion', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      await POST(
        makeRequest({ status: 'failed', errorMessage: 'Review failed' }),
        makeParams(REVIEW_ID)
      );

      expect(mockResolveConfirmedReviewThreads).not.toHaveBeenCalled();
    });
  });

  describe('GitLab publication gate', () => {
    const attemptId = '00000000-0000-0000-0000-000000000101';
    const missingSentence =
      'The review finished, but its summary was not published to the merge request.';
    const missingMarker = '<!-- kilo-review-summary-missing -->';

    function makeGitLabReview(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
      return makeReview({
        platform: 'gitlab',
        platform_project_id: 42,
        check_run_id: null,
        ...overrides,
      });
    }

    /** Fake adapter evidence for a complete scan with no qualifying note. */
    function mockMissingObservation(): void {
      mockObserveKiloReviewNotes.mockResolvedValue({
        complete: true,
        trustedNotes: [],
        otherAuthorMarker: false,
      });
    }

    it('keeps an inactive GitLab integration retryable before the last delivery', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          platform: 'gitlab',
          platform_installation_id: null,
          integration_status: 'inactive',
        })
      );

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 1, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        reason: 'code_review_gitlab_summary_unverified',
      });
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'integration_unhealthy',
          deliveryAttempt: 1,
          deliveryAttemptLimit: 5,
          finalDelivery: false,
        })
      );
      expect(mockUpdateCodeReviewAttemptForCallback).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
      expect(mockGetValidGitLabProjectAccessToken).not.toHaveBeenCalled();
    });

    it('completes with publication unknown on the last delivery for an inactive GitLab integration', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({
          platform: 'gitlab',
          platform_installation_id: null,
          integration_status: 'inactive',
        })
      );

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 5, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'integration_unhealthy',
          deliveryAttempt: 5,
          deliveryAttemptLimit: 5,
          finalDelivery: true,
        })
      );
      expect(mockUpdateCodeReviewAttemptForCallback).toHaveBeenCalledWith(
        expect.objectContaining({ codeReviewId: REVIEW_ID, status: 'completed' })
      );
      expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledWith(
        REVIEW_ID,
        'completed',
        expect.anything()
      );
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'unknown'
      );
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
      expect(mockGetValidGitLabProjectAccessToken).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
    });

    it('keeps a missing GitLab integration retryable even on the last delivery', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGetIntegrationById.mockResolvedValue(null as unknown as PlatformIntegration);

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackDelivery: { attempt: 5, limit: 5 } }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(500);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_gitlab_summary_unverified',
        expect.objectContaining({
          reason: 'integration_unavailable',
          deliveryAttempt: 5,
          deliveryAttemptLimit: 5,
          finalDelivery: true,
        })
      );
      expect(mockUpdateCodeReviewAttemptForCallback).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
    });

    describe.each([false, true])('with analytics enabled: %s', analytics => {
      beforeEach(() => {
        mockGetCodeReviewById.mockResolvedValue(
          makeGitLabReview({
            previous_summary_body: VERIFIED_GITLAB_NOTE_BODY,
            previous_summary_observed: true,
          })
        );
        mockGetLatestCodeReviewAttempt.mockResolvedValue(
          makeAttempt({ analytics_enabled_at_dispatch: analytics })
        );
        mockGitLabReviewIntegration();
      });

      it('fails without changing an untouched prior note', async () => {
        mockObserveKiloReviewNotes.mockResolvedValue({
          complete: true,
          trustedNotes: [
            {
              noteId: 88,
              body: VERIFIED_GITLAB_NOTE_BODY,
              updatedAt: '2024-12-31T23:59:00Z',
            },
          ],
          otherAuthorMarker: false,
        });

        const response = await POST(
          makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledTimes(1);
        expect(mockFinalizeCompletedCodeReviewWithAnalytics).not.toHaveBeenCalled();
        expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
        expect(mockUpdateKiloReviewNote).not.toHaveBeenCalled();
        expect(mockCreateMRNote.mock.calls[0]?.[3]).toContain(missingMarker);
        expect(mockSetCommitStatus.mock.calls.map(call => call[3])).toEqual(['failed']);
        expect(mockAddReactionToMR.mock.calls.map(call => call[3])).toEqual(['confused']);
      });

      it('allows a same-body update made after the attempt started', async () => {
        mockObserveKiloReviewNotes.mockResolvedValue({
          complete: true,
          trustedNotes: [
            {
              noteId: 88,
              body: VERIFIED_GITLAB_NOTE_BODY.replace(
                '<!-- kilo-review -->',
                `<!-- kilo-review -->\n${gitLabPublicationMarker(attemptId)}`
              ),
              updatedAt: '2025-01-01T00:00:00Z',
            },
          ],
          otherAuthorMarker: false,
        });
        const response = await POST(
          makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
          makeParams(REVIEW_ID)
        );

        expect(response.status).toBe(200);
        expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
        expect(mockFinalizeCompletedCodeReviewWithAnalytics).toHaveBeenCalledTimes(
          analytics ? 1 : 0
        );
        expect(mockUpdateCodeReviewStatusIfNonTerminal).toHaveBeenCalledTimes(analytics ? 0 : 1);
        expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
          attemptId,
          'unchanged'
        );
        expect(mockSetCommitStatus.mock.calls.map(call => call[3])).toEqual(['success']);
        expect(mockAddReactionToMR.mock.calls.map(call => call[3])).toEqual(['tada']);
      });
    });

    it('counts missing-summary notice delivery failure without logging the provider error', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockMissingObservation();
      mockCreateMRNote.mockRejectedValueOnce(new Error('provider response fixture'));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledTimes(1);
      const { logExceptInTest } = jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
        logExceptInTest: jest.Mock;
      };
      expect(logExceptInTest).toHaveBeenCalledWith(
        JSON.stringify({ event: 'code_review_gitlab_summary_missing_notice_send_failed' })
      );
      expect(JSON.stringify(logExceptInTest.mock.calls)).not.toContain('provider response fixture');
    });

    it('fails the accepted attempt and parent and sends failed signals on confirmed missing', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockMissingObservation();

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledWith({
        codeReviewId: REVIEW_ID,
        attemptId,
        sessionId: undefined,
        cliSessionId: undefined,
        errorMessage: missingSentence,
      });
      // Telemetry: one stable, countable event at the applied claim, carrying
      // only identifiers and the reason — never a token, note body or provider
      // exception.
      const logExceptInTest = (
        jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
          logExceptInTest: jest.Mock;
        }
      ).logExceptInTest;
      const missingEventCall = logExceptInTest.mock.calls.find(
        ([message]) => message === '[code-review-status] code_review_gitlab_summary_missing'
      );
      expect(missingEventCall?.[1]).toEqual({
        event: 'code_review_gitlab_summary_missing',
        provider: 'gitlab',
        outcome: 'failed',
        publicationStatus: 'missing',
        reason: 'summary_missing',
        reviewId: REVIEW_ID,
        attemptId,
      });
      expect(JSON.stringify(missingEventCall?.[1])).not.toMatch(/mock-token|ses_[A-Za-z0-9]/);
      // The transaction owns both claims, so neither completion path runs, no
      // publication is recorded, and the analytics completion is skipped.
      expect(mockFinalizeCompletedCodeReviewWithAnalytics).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewPublicationOutcome).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
      // Failed commit status, confused reaction, authored create-only notice.
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({ description: expect.stringContaining('was not published') }),
        'https://gitlab.com'
      );
      expect(mockAddReactionToMR).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        'confused',
        'https://gitlab.com'
      );
      expect(mockAddReactionToMR).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'tada',
        expect.anything()
      );
      expect(mockCreateMRNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        expect.stringContaining(missingMarker),
        'https://gitlab.com'
      );
      expect(mockCreateMRNote.mock.calls[0][3]).toContain('<!-- kilo-review -->');
      // Create-only: a prior good summary must never be overwritten.
      expect(mockUpdateKiloReviewNote).not.toHaveBeenCalled();
      // Never auto-retry, and the next queued review still dispatches.
      expect(mockCreateInfraRetryAttemptIfMissing).not.toHaveBeenCalled();
      expect(mockRetryReviewFresh).not.toHaveBeenCalled();
      expect(mockTryDispatchPendingReviews).toHaveBeenCalled();
    });

    it('skips the analytics claim and applies the missing transaction on an enrolled review', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );
      mockGitLabReviewIntegration();
      mockMissingObservation();

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockFinalizeCompletedCodeReviewWithAnalytics).not.toHaveBeenCalled();
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledTimes(1);
    });

    it('records publication and sends success signals for a real-shaped verified note', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeGitLabReview({
          previous_summary_observed: true,
          head_ref: 'refs/merge-requests/1/head',
        })
      );
      mockGitLabReviewIntegration();
      mockResolveGitLabCommitStatusRef.mockResolvedValueOnce('feature/branch');
      const body = '<!-- kilo-review -->\n## Code Review Summary\n\n**Status:** No Issues Found';
      mockObserveKiloReviewNotes.mockResolvedValue({
        complete: true,
        trustedNotes: [{ noteId: 88, body, updatedAt: GITLAB_NOTE_UPDATED_AT }],
        otherAuthorMarker: false,
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
      expect(mockAddReactionToMR).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        'tada',
        'https://gitlab.com'
      );
      // A manual review checks out the merge request ref, but the project runs
      // only branch pipelines, so the status names the source branch.
      expect(mockResolveGitLabCommitStatusRef).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 42, mergeRequestIid: 1, sha: 'abc123' })
      );
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'success',
        expect.objectContaining({ ref: 'feature/branch' }),
        'https://gitlab.com'
      );
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      // The success path still composes the history/footer for the observed note.
      expect(mockAppendReviewSummaryFooter).toHaveBeenCalled();
    });

    it('records a verified note through the analytics completion claim', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeGitLabReview({ previous_summary_observed: true })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );
      mockGitLabReviewIntegration();

      const response = await POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockFinalizeCompletedCodeReviewWithAnalytics).toHaveBeenCalledTimes(1);
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'published'
      );
      expect(mockAddReactionToMR).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        'tada',
        'https://gitlab.com'
      );
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
    });

    it('returns a retryable 500 without claiming or writing on an unverifiable observation', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockResolvedValue({
        complete: true,
        trustedNotes: [],
        otherAuthorMarker: true,
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        reason: 'code_review_gitlab_summary_unverified',
      });
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      expect(mockUpdateCodeReviewStatusIfNonTerminal).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).not.toHaveBeenCalled();
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
    });

    it('returns terminal without provider effects when the missing claim loses to a terminal review', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockMissingObservation();
      mockFailCodeReviewAttemptAndParentForMissingPublication.mockResolvedValue('terminal');

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Review already in terminal state',
      });
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
      expect(mockCreateMRNote).not.toHaveBeenCalled();
    });

    it('returns stale without provider effects when the missing claim loses to a newer attempt', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockMissingObservation();
      mockFailCodeReviewAttemptAndParentForMissingPublication.mockResolvedValue('stale');

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Stale callback from superseded attempt',
      });
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockCreateMRNote).not.toHaveBeenCalled();
    });

    it('returns 500 and runs no provider effects when the missing write fails', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockMissingObservation();
      mockFailCodeReviewAttemptAndParentForMissingPublication.mockResolvedValue('write_failed');

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(500);
      expect(mockSetCommitStatus).not.toHaveBeenCalled();
      expect(mockCreateMRNote).not.toHaveBeenCalled();
      expect(mockAddReactionToMR).not.toHaveBeenCalled();
    });

    it('rejects a stale attempt id before verification', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      const callbackToken = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-status-callback',
        resourceParts: [REVIEW_ID, 'other-attempt'],
      });

      const response = await POST(
        makeRequest({ status: 'completed' }, { callbackToken, attemptId: 'other-attempt' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Stale callback from superseded attempt',
      });
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
    });

    it('rejects a stale CLI session before verification', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview({ cli_session_id: 'ses_stored' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ cli_session_id: 'ses_stored' })
      );
      mockGitLabReviewIntegration();

      const response = await POST(
        makeRequest({ status: 'completed', kiloSessionId: 'ses_other' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Stale callback from superseded attempt',
      });
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
    });

    it('rejects a stale session before verification', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview({ session_id: 'agent-stored' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ session_id: 'agent-stored' }));
      mockGitLabReviewIntegration();

      const response = await POST(
        makeRequest({ status: 'completed', cloudAgentSessionId: 'agent-other' }),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        message: 'Stale callback from superseded session',
      });
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
    });

    it('does not re-run the missing path for an already-terminal replay', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeGitLabReview({ status: 'failed', terminal_reason: 'review_summary_not_published' })
      );
      mockGitLabReviewIntegration();
      mockGetLatestCodeReviewAttempt.mockResolvedValue(makeAttempt({ status: 'failed' }));

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      expect(mockCreateMRNote).not.toHaveBeenCalled();
    });

    it('skips GitLab verification for a Kilo-only review', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeGitLabReview({
          manual_config: {
            instructions: null,
            outputMode: 'kilo',
            agentConfig: {
              review_style: 'balanced',
              focus_areas: [],
              model_slug: 'base/model',
            },
          },
        })
      );
      mockGetIntegrationById.mockResolvedValue(null as unknown as PlatformIntegration);

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockObserveKiloReviewNotes).not.toHaveBeenCalled();
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).not.toHaveBeenCalled();
      expect(mockRecordCodeReviewAttemptPublicationStatus).toHaveBeenCalledWith(
        attemptId,
        'not_applicable'
      );
    });

    it('treats a prior authored failure notice as a missing publication, from the true copy', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview());
      mockGitLabReviewIntegration();
      mockObserveKiloReviewNotes.mockResolvedValue({
        complete: true,
        trustedNotes: [
          { noteId: 77, body: MODEL_NOT_FOUND_SUMMARY_BODY, updatedAt: GITLAB_NOTE_UPDATED_AT },
        ],
        otherAuthorMarker: false,
      });

      const response = await POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));

      expect(response.status).toBe(200);
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledTimes(1);
      expect(mockAddReactionToMR).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'tada',
        expect.anything()
      );
    });

    it('accepts a new session for an unstamped accepted attempt with a genuine attempt id', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview({ session_id: 'agent-prior' }));
      const acceptedAttemptId = '00000000-0000-0000-0000-000000000101';
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ id: acceptedAttemptId, session_id: null })
      );
      mockGitLabReviewIntegration();
      const callbackToken = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-status-callback',
        resourceParts: [REVIEW_ID, acceptedAttemptId],
      });

      const response = await POST(
        makeRequest(
          { status: 'completed', cloudAgentSessionId: 'agent-new' },
          { callbackToken, attemptId: acceptedAttemptId }
        ),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      // The attempt's own unstamped session is the fence; the parent's prior
      // session does not reject a callback that carries the attempt identity.
      expect(mockObserveKiloReviewNotes).toHaveBeenCalledTimes(1);
    });

    it('runs the failed effects after winning the missing claim for an unstamped accepted attempt with a new session', async () => {
      // The callback carries the explicit latest attempt id, whose stored
      // session is unstamped, while the parent still names the prior session.
      // The pre-verification fence accepts it on that attempt identity, and the
      // later superseded-session fence must not reject the caller that already
      // won the atomic missing-summary claim.
      mockGetCodeReviewById.mockResolvedValue(makeGitLabReview({ session_id: 'agent-prior' }));
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ id: attemptId, session_id: null })
      );
      mockGitLabReviewIntegration();
      mockMissingObservation();
      const callbackToken = await deriveCallbackToken({
        secret: CALLBACK_SECRET,
        scope: 'code-review-status-callback',
        resourceParts: [REVIEW_ID, attemptId],
      });

      const response = await POST(
        makeRequest(
          { status: 'completed', cloudAgentSessionId: 'agent-new' },
          { callbackToken, attemptId }
        ),
        makeParams(REVIEW_ID)
      );

      expect(response.status).toBe(200);
      expect(mockFailCodeReviewAttemptAndParentForMissingPublication).toHaveBeenCalledTimes(1);
      // Not the stale short-circuit: the claim owner runs the failed effects.
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(mockSetCommitStatus).toHaveBeenCalledWith(
        'mock-token',
        42,
        'abc123',
        'failed',
        expect.objectContaining({ description: expect.stringContaining('was not published') }),
        'https://gitlab.com'
      );
      expect(mockAddReactionToMR).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        'confused',
        'https://gitlab.com'
      );
      expect(mockAddReactionToMR).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'tada',
        expect.anything()
      );
      expect(mockCreateMRNote).toHaveBeenCalledWith(
        'mock-token',
        'owner/repo',
        1,
        expect.stringContaining(missingMarker),
        'https://gitlab.com'
      );
    });
  });

  describe('request fan-out concurrency', () => {
    const flushImmediates = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      return promise;
    };

    it('starts the latest attempt read before the review read resolves', async () => {
      const reviewLookup = Promise.withResolvers<CloudAgentCodeReview | null>();
      const latestAttemptLookup = Promise.withResolvers<CloudAgentCodeReviewAttempt | null>();
      const reviewLookupStarted = Promise.withResolvers<void>();
      mockGetCodeReviewById.mockImplementation(() => {
        reviewLookupStarted.resolve();
        return reviewLookup.promise;
      });
      mockGetLatestCodeReviewAttempt.mockImplementation(() => latestAttemptLookup.promise);

      const responsePromise = POST(makeRequest({ status: 'running' }), makeParams(REVIEW_ID));
      try {
        await reviewLookupStarted.promise;
        // getCodeReviewById is still pending; the attempt read depends only on
        // the review id and must already have started instead of queueing behind it.
        expect(mockGetLatestCodeReviewAttempt).toHaveBeenCalledTimes(1);
      } finally {
        reviewLookup.resolve(makeReview());
        latestAttemptLookup.resolve(makeAttempt());
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
    });

    it('starts independent post-publication work while the gate check is pending', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          cli_session_id: 'ses_overlap',
          model: 'openai/gpt-5',
          total_tokens_in: 10,
          total_tokens_out: 5,
        })
      );
      mockRecordCodeReviewPublicationOutcome.mockResolvedValue({
        result: 'recorded',
        observation: { kind: 'found', commentId: 99, body: 'observed summary' },
      });
      const gateCheckStarted = Promise.withResolvers<void>();
      const gateCheckRelease = Promise.withResolvers<void>();
      mockUpdateCheckRun.mockImplementation(async () => {
        gateCheckStarted.resolve();
        await gateCheckRelease.promise;
      });
      mockReadKiloReviewCommentIfFresh.mockResolvedValue({
        commentId: 99,
        body: 'observed summary',
      });

      const responsePromise = POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      try {
        await gateCheckStarted.promise;
        // While updateCheckRun (the gate check) is still pending, the reaction,
        // usage aggregate and observed-comment read must already have started.
        expect(mockAddReactionToPR).toHaveBeenCalledTimes(1);
        expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
        expect(mockReadKiloReviewCommentIfFresh).toHaveBeenCalledTimes(1);
      } finally {
        gateCheckRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
    });

    it('waits for ledger settlement before returning 500 when the integration lookup rejects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const settleStarted = Promise.withResolvers<void>();
      const settleRelease = Promise.withResolvers<void>();
      mockSettleCodeReviewLedgerRow.mockImplementation(async () => {
        settleStarted.resolve();
        await settleRelease.promise;
      });
      mockGetIntegrationById.mockRejectedValue(new Error('integration lookup failed'));

      let responseSettled = false;
      const responsePromise = POST(
        makeRequest({ status: 'running', sessionId: 'agent-current' }),
        makeParams(REVIEW_ID)
      ).then(response => {
        responseSettled = true;
        return response;
      });
      try {
        await settleStarted.promise;
        await flushImmediates();
        expect(responseSettled).toBe(false);
      } finally {
        settleRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(500);
      expect(mockSettleCodeReviewLedgerRow).toHaveBeenCalledTimes(1);
    });

    it('starts the integration lookup before the analytics ledger settlement resolves', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );
      const settleStarted = Promise.withResolvers<void>();
      const settleRelease = Promise.withResolvers<void>();
      mockSettleCodeReviewLedgerRow.mockImplementation(async () => {
        settleStarted.resolve();
        await settleRelease.promise;
      });

      const responsePromise = POST(
        makeRequest({ status: 'completed', lastAssistantMessageText: 'Review complete.' }),
        makeParams(REVIEW_ID)
      );
      try {
        await settleStarted.promise;
        await flushImmediates();
        expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
      } finally {
        settleRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(mockGetIntegrationById).toHaveBeenCalledTimes(1);
    });

    it('waits for sibling effects before returning when the reaction rejects', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          cli_session_id: 'ses_pending_usage',
          model: 'openai/gpt-5',
          total_tokens_in: 10,
          total_tokens_out: 5,
        })
      );
      mockAddReactionToPR.mockRejectedValue(new Error('reaction failed'));
      const usageStarted = Promise.withResolvers<void>();
      const usageRelease = Promise.withResolvers<void>();
      mockGetSessionUsageFromBilling.mockImplementation(async () => {
        usageStarted.resolve();
        await usageRelease.promise;
        return null;
      });

      let responseSettled = false;
      const responsePromise = POST(
        makeRequest({ status: 'completed' }),
        makeParams(REVIEW_ID)
      ).then(response => {
        responseSettled = true;
        return response;
      });
      try {
        await usageStarted.promise;
        await flushImmediates();
        expect(responseSettled).toBe(false);
      } finally {
        usageRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(mockAddReactionToPR).toHaveBeenCalledTimes(1);
      expect(mockGetSessionUsageFromBilling).toHaveBeenCalledTimes(1);
    });

    it('starts terminal dispatch while post-completion effects are still pending', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const reactionStarted = Promise.withResolvers<void>();
      const reactionRelease = Promise.withResolvers<void>();
      mockAddReactionToPR.mockImplementation(async () => {
        reactionStarted.resolve();
        await reactionRelease.promise;
      });

      const responsePromise = POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      try {
        await reactionStarted.promise;
        await flushImmediates();
        // Dispatch starts once the gate check settles, without waiting for the
        // remaining provider completion effects.
        expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
      } finally {
        reactionRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
    });

    it('waits for the gate check before running failed GitHub completion effects', async () => {
      mockGetCodeReviewById.mockResolvedValue(makeReview());
      const gateCheckStarted = Promise.withResolvers<void>();
      const gateCheckRelease = Promise.withResolvers<void>();
      mockUpdateCheckRun.mockImplementation(async () => {
        gateCheckStarted.resolve();
        await gateCheckRelease.promise;
      });

      const responsePromise = POST(
        makeRequest({
          status: 'failed',
          terminalReason: 'billing',
          errorMessage: 'Insufficient credits',
        }),
        makeParams(REVIEW_ID)
      );
      try {
        await gateCheckStarted.promise;
        await flushImmediates();
        // The failed GitHub scope is cold: completion effects run only after
        // the gate check settles and can evict a failed token mint.
        expect(mockAddReactionToPR).not.toHaveBeenCalled();
        expect(mockHasPRCommentWithMarker).not.toHaveBeenCalled();
      } finally {
        gateCheckRelease.resolve();
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(mockAddReactionToPR).toHaveBeenCalledTimes(1);
      expect(mockHasPRCommentWithMarker).toHaveBeenCalledTimes(1);
      expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    });

    it('shares one terminal owner lookup between thread resolution and dispatch', async () => {
      mockGetCodeReviewById.mockResolvedValue(
        makeReview({
          owned_by_organization_id: 'org-1',
          owned_by_user_id: null,
        })
      );
      mockGetLatestCodeReviewAttempt.mockResolvedValue(
        makeAttempt({ analytics_enabled_at_dispatch: true })
      );
      mockGetIntegrationById.mockResolvedValue(
        makeIntegration({ owned_by_organization_id: 'org-1', owned_by_user_id: null })
      );
      const botUserStarted = Promise.withResolvers<void>();
      const botUserRelease = Promise.withResolvers<string | null>();
      mockGetBotUserId.mockImplementation(async () => {
        botUserStarted.resolve();
        return botUserRelease.promise;
      });

      const responsePromise = POST(makeRequest({ status: 'completed' }), makeParams(REVIEW_ID));
      try {
        await botUserStarted.promise;
        await flushImmediates();
        // Thread resolution and terminal dispatch both resolve the owner while
        // the first getBotUserId lookup is still pending; they share one call.
        expect(mockGetBotUserId).toHaveBeenCalledTimes(1);
      } finally {
        botUserRelease.resolve('bot-user-1');
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(mockGetBotUserId).toHaveBeenCalledTimes(1);
      expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    });
  });
});
