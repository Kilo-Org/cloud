/* eslint-disable drizzle/enforce-delete-with-where */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

const mockFetchBitbucketPullRequest = jest.fn();
const mockTryDispatchPendingReviews = jest.fn();
const mockCancelReview = jest.fn();
const mockSettleOperation = jest.fn();
const mockGetBitbucketCodeReviewerReadiness = jest.fn();
const mockGetIntegrationById = jest.fn();
const mockCaptureException = jest.fn();
const afterTasks: Array<Promise<void>> = [];
const mockRunAfterResponse = jest.fn(
  (work: () => Promise<void>, onFailure?: (error: unknown) => void) => {
    afterTasks.push(onFailure ? work().catch(onFailure) : work());
    return Promise.resolve();
  }
);

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: (work: () => Promise<void>, onFailure?: (error: unknown) => void) =>
    mockRunAfterResponse(work, onFailure),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual('@sentry/nextjs'),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const mockBitbucketSigningKeys = JSON.stringify({
  active: Buffer.alloc(32, 31).toString('base64'),
  previous: Buffer.alloc(32, 47).toString('base64'),
});

beforeEach(() => {
  process.env.BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS = mockBitbucketSigningKeys;
});

jest.mock('@/lib/integrations/platforms/bitbucket/token-service-client', () => ({
  fetchBitbucketPullRequestFromTokenService: (...args: unknown[]) =>
    mockFetchBitbucketPullRequest(...args),
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: (...args: unknown[]) => mockTryDispatchPendingReviews(...args),
}));

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: (...args: unknown[]) => mockCancelReview(...args),
  },
}));

jest.mock('@kilocode/db/operation-ledger', () => {
  const actual = jest.requireActual('@kilocode/db/operation-ledger');
  return {
    ...actual,
    settleOperation: (...args: unknown[]) => mockSettleOperation(...args),
  };
});

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({
  getBitbucketCodeReviewerReadiness: (...args: unknown[]) =>
    mockGetBitbucketCodeReviewerReadiness(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => {
  const actual = jest.requireActual('@/lib/integrations/db/platform-integrations') as {
    getIntegrationById: (...args: unknown[]) => unknown;
  };
  return {
    ...actual,
    getIntegrationById: (...args: unknown[]) => {
      mockGetIntegrationById(...args);
      return actual.getIntegrationById(...args);
    },
  };
});

import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import {
  agent_configs,
  cloud_agent_code_reviews,
  kilocode_users,
  operation_ledgers,
  organization_memberships,
  organizations,
  platform_integrations,
  webhook_event_signatures,
  webhook_events_v2,
  type Organization,
  type PlatformIntegration,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { generateBotUserId } from '@/lib/bot-users/types';
import {
  createCodeReview,
  disableBitbucketCodeReviewerForIntegration,
} from '@/lib/code-reviews/db/code-reviews';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  deriveBitbucketWebhookSecret,
  parseBitbucketWebhookSigningKeyring,
} from '@/lib/integrations/platforms/bitbucket/webhook-signing';
import { triggerManualBitbucketCodeReview } from '@/lib/integrations/platforms/bitbucket/manual-code-review-trigger';
import { POST } from './route';

const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_UUID = '22222222-2222-4222-8222-222222222222';
const OTHER_REPOSITORY_UUID = '33333333-3333-4333-8333-333333333333';
const REPOSITORY_FULL_NAME = 'acme/widgets';
const PULL_REQUEST_ID = 42;
const DEFAULT_HEAD_SHA = 'a'.repeat(40);
const DEFAULT_UPDATED_ON = '2026-06-24T13:30:45.123Z';

type ProviderStateOptions = {
  state?: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
  draft?: boolean;
  updatedOn?: string;
  headSha?: string;
};

let ownerUser: User;
let codeReviewerBot: User;
let organization: Organization;

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function providerPullRequest(options: ProviderStateOptions = {}) {
  const state = options.state ?? 'OPEN';
  const draft = options.draft ?? false;
  const updatedOn = options.updatedOn ?? DEFAULT_UPDATED_ON;
  const headSha = options.headSha ?? DEFAULT_HEAD_SHA;

  return {
    success: true as const,
    pullRequest: {
      id: PULL_REQUEST_ID,
      state,
      draft,
      updatedOn,
      title: 'Keep admission ordered',
      author: {
        uuid: '44444444-4444-4444-8444-444444444444',
        displayName: 'Ada Reviewer',
      },
      source: {
        repositoryUuid: REPOSITORY_UUID,
        repositoryFullName: REPOSITORY_FULL_NAME,
        branch: 'feature/ordered-admission',
        sha: headSha,
      },
      destination: {
        repositoryUuid: REPOSITORY_UUID,
        repositoryFullName: REPOSITORY_FULL_NAME,
        branch: 'main',
        sha: 'b'.repeat(40),
      },
      url: `https://bitbucket.org/${REPOSITORY_FULL_NAME}/pull-requests/${PULL_REQUEST_ID}`,
    },
  };
}

async function insertIntegrationAndConfig(
  selectedRepositoryIds: string[] = [REPOSITORY_UUID],
  isEnabled = true,
  configOverrides: Record<string, unknown> = {}
): Promise<PlatformIntegration> {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organization.id,
      owned_by_user_id: null,
      created_by_user_id: ownerUser.id,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: WORKSPACE_UUID,
      platform_account_login: 'acme',
      platform_installation_id: null,
      repository_access: 'all',
      repositories: [
        {
          id: REPOSITORY_UUID,
          name: 'widgets',
          full_name: REPOSITORY_FULL_NAME,
          private: true,
          default_branch: 'main',
        },
      ],
      repositories_synced_at: '2026-06-24T08:00:00.000Z',
      integration_status: 'active',
      metadata: { displayName: 'Acme Workspace' },
    })
    .returning();
  if (!integration) throw new Error('Expected Bitbucket integration');

  await db.insert(agent_configs).values({
    owned_by_organization_id: organization.id,
    agent_type: 'code_review',
    platform: 'bitbucket',
    config: {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'anthropic/claude-sonnet-4.6',
      repository_selection_mode: 'selected',
      selected_repository_ids: selectedRepositoryIds,
      ...configOverrides,
    },
    is_enabled: isEnabled,
    created_by: ownerUser.id,
  });

  return integration;
}

function signingKey(kind: 'active' | 'previous'): Uint8Array {
  const keyring = parseBitbucketWebhookSigningKeyring(mockBitbucketSigningKeys);
  const key = keyring[kind];
  if (!key) throw new Error(`Missing ${kind} signing key`);
  return key;
}

function webhookRequest(
  integration: PlatformIntegration,
  options: {
    eventKey?: string;
    signingKey?: 'active' | 'previous';
    hookUuid?: string;
    requestUuid?: string;
    repositoryUuid?: string;
  } = {}
): NextRequest {
  const repositoryUuid = options.repositoryUuid ?? REPOSITORY_UUID;
  const rawBody = JSON.stringify({
    repository: {
      uuid: `{${repositoryUuid}}`,
      full_name: REPOSITORY_FULL_NAME,
      workspace: {
        uuid: `{${WORKSPACE_UUID}}`,
        slug: 'acme',
      },
    },
    pullrequest: { id: PULL_REQUEST_ID },
  });
  const secret = deriveBitbucketWebhookSecret(signingKey(options.signingKey ?? 'active'), {
    integrationId: integration.id,
    workspaceUuid: WORKSPACE_UUID,
  });
  const signature = createHmac('sha256', secret).update(rawBody).digest('hex');

  return new NextRequest(`https://app.kilo.ai/api/webhooks/bitbucket/${integration.id}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-event-key': options.eventKey ?? 'pullrequest:created',
      'x-hook-uuid': options.hookUuid ?? randomUUID(),
      'x-request-uuid': options.requestUuid ?? randomUUID(),
      'x-hub-signature': `sha256=${signature}`,
    },
    body: rawBody,
  });
}

function callWebhook(integration: PlatformIntegration, request: NextRequest) {
  return POST(request, { params: Promise.resolve({ integrationId: integration.id }) });
}

async function createExistingReview(
  integration: PlatformIntegration,
  headSha: string,
  status: 'pending' | 'queued' | 'running' | 'completed' = 'pending'
): Promise<string> {
  const reviewId = await createCodeReview({
    owner: { type: 'org', id: organization.id, userId: codeReviewerBot.id },
    platformIntegrationId: integration.id,
    repoFullName: REPOSITORY_FULL_NAME,
    prNumber: PULL_REQUEST_ID,
    prUrl: `https://bitbucket.org/${REPOSITORY_FULL_NAME}/pull-requests/${PULL_REQUEST_ID}`,
    prTitle: 'Existing review',
    prAuthor: 'Ada Reviewer',
    baseRef: 'main',
    headRef: 'feature/existing',
    headSha,
    platform: 'bitbucket',
  });
  if (status !== 'pending') {
    await db
      .update(cloud_agent_code_reviews)
      .set({ status })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  }
  return reviewId;
}

async function organizationReviews() {
  return db
    .select()
    .from(cloud_agent_code_reviews)
    .where(
      and(
        eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id),
        eq(cloud_agent_code_reviews.platform, 'bitbucket')
      )
    );
}

async function organizationWebhookEvents() {
  return db
    .select()
    .from(webhook_events_v2)
    .where(eq(webhook_events_v2.owned_by_organization_id, organization.id));
}

function readinessFor(integration: PlatformIntegration) {
  return {
    connected: true,
    ready: true,
    integrationId: integration.id,
    workspace: { uuid: WORKSPACE_UUID, slug: 'acme', displayName: 'Acme Workspace' },
    missingRequiredScopes: [],
    repositoryCache: {
      status: 'available' as const,
      repositories: [
        {
          id: REPOSITORY_UUID,
          workspaceUuid: WORKSPACE_UUID,
          name: 'widgets',
          fullName: REPOSITORY_FULL_NAME,
          private: true,
          defaultBranch: 'main',
        },
      ],
      syncedAt: '2026-06-24T08:00:00.000Z',
    },
  };
}

describe('POST /api/webhooks/bitbucket/[integrationId]', () => {
  beforeAll(async () => {
    ownerUser = await insertTestUser();
    organization = await createTestOrganization('Bitbucket webhook admission', ownerUser.id, 0);
    codeReviewerBot = await insertTestUser({
      id: generateBotUserId(organization.id, 'code-review'),
      is_bot: true,
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: codeReviewerBot.id,
      role: 'member',
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    afterTasks.length = 0;
    const actualOperationLedger = jest.requireActual('@kilocode/db/operation-ledger') as {
      settleOperation: (...args: unknown[]) => Promise<unknown>;
    };
    mockSettleOperation.mockImplementation(actualOperationLedger.settleOperation);
    mockFetchBitbucketPullRequest.mockResolvedValue(providerPullRequest());
    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    mockCancelReview.mockResolvedValue({ success: true });
  });

  afterEach(async () => {
    const reviewIds = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    if (reviewIds.length > 0) {
      await db.delete(operation_ledgers).where(
        inArray(
          operation_ledgers.operation_key,
          reviewIds.map(review => `review:${review.id}`)
        )
      );
    }
    const storedEvents = await organizationWebhookEvents();
    if (storedEvents.length > 0) {
      await db.delete(webhook_event_signatures).where(
        inArray(
          webhook_event_signatures.event_signature,
          storedEvents.map(event => event.event_signature)
        )
      );
    }
    await db
      .delete(webhook_events_v2)
      .where(eq(webhook_events_v2.owned_by_organization_id, organization.id));
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    await db
      .delete(agent_configs)
      .where(eq(agent_configs.owned_by_organization_id, organization.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
  });

  afterAll(async () => {
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, organization.id));
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, codeReviewerBot.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, ownerUser.id));
  });

  it.each(['active', 'previous'] as const)(
    'accepts the %s signing key and atomically persists the authoritative observation with the new review',
    async signingKeyKind => {
      const integration = await insertIntegrationAndConfig();

      const response = await callWebhook(
        integration,
        webhookRequest(integration, { signingKey: signingKeyKind })
      );

      expect(response.status).toBe(202);
      const reviews = await organizationReviews();
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toEqual(
        expect.objectContaining({
          owned_by_organization_id: organization.id,
          platform_integration_id: integration.id,
          pr_number: PULL_REQUEST_ID,
          head_sha: DEFAULT_HEAD_SHA,
          provider_repository_id: REPOSITORY_UUID,
          status: 'pending',
          trigger_source: 'webhook',
        })
      );
      const events = await organizationWebhookEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          processed: true,
          handlers_triggered: ['code_review'],
          errors: null,
          payload: {
            integrationId: integration.id,
            workspaceUuid: WORKSPACE_UUID,
            repositoryUuid: REPOSITORY_UUID,
            pullRequestNumber: PULL_REQUEST_ID,
            eventKey: 'pullrequest:created',
            updatedOn: DEFAULT_UPDATED_ON,
            state: 'OPEN',
            draft: false,
            headSha: DEFAULT_HEAD_SHA,
          },
          headers: null,
        })
      );
      expect(mockFetchBitbucketPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          botUserId: codeReviewerBot.id,
          organizationId: organization.id,
          workspace: {
            integrationId: integration.id,
            workspaceUuid: WORKSPACE_UUID,
            workspaceSlug: 'acme',
          },
          repository: {
            repositoryUuid: REPOSITORY_UUID,
            repositoryFullName: REPOSITORY_FULL_NAME,
          },
          pullRequestId: PULL_REQUEST_ID,
        })
      );
      expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    }
  );

  it('returns 202 without waiting for pending review dispatch', async () => {
    const integration = await insertIntegrationAndConfig();
    const dispatch = Promise.withResolvers<{
      dispatched: number;
      notDispatched: number;
      activeCount: number;
    }>();
    let dispatchSettled = false;
    void dispatch.promise.then(() => {
      dispatchSettled = true;
    });
    mockTryDispatchPendingReviews.mockReturnValueOnce(dispatch.promise);

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(202);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    expect(mockRunAfterResponse).toHaveBeenCalledTimes(1);
    expect(afterTasks).toHaveLength(1);
    expect(dispatchSettled).toBe(false);

    dispatch.resolve({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    await Promise.all(afterTasks);
    expect(dispatchSettled).toBe(true);
  });

  it('captures a deferred dispatch failure after returning 202', async () => {
    const integration = await insertIntegrationAndConfig();
    const dispatchError = new Error('dispatch failed');
    mockTryDispatchPendingReviews.mockRejectedValueOnce(dispatchError);

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockCaptureException).toHaveBeenCalledWith(dispatchError, {
      tags: { source: 'bitbucket_pullrequest_webhook_dispatch' },
      extra: expect.objectContaining({ reviewId: expect.any(String) }),
    });
  });

  it('rejects a delivery for a soft-deleted organization with 404 and persists nothing', async () => {
    const integration = await insertIntegrationAndConfig();
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    try {
      const response = await callWebhook(integration, webhookRequest(integration));

      expect(response.status).toBe(404);
      await expect(organizationReviews()).resolves.toHaveLength(0);
      await expect(organizationWebhookEvents()).resolves.toHaveLength(0);
      expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
    } finally {
      await db
        .update(organizations)
        .set({ deleted_at: null })
        .where(eq(organizations.id, organization.id));
    }
  });

  it('answers an unsigned caller the same for every integration state', async () => {
    const integration = await insertIntegrationAndConfig([REPOSITORY_UUID], false);
    const forged = () => {
      const request = webhookRequest(integration);
      request.headers.set('x-hub-signature', `sha256=${'0'.repeat(64)}`);
      return request;
    };

    const disabled = await callWebhook(integration, forged());
    await db
      .update(platform_integrations)
      .set({ suspended_at: new Date().toISOString() })
      .where(eq(platform_integrations.id, integration.id));
    const suspended = await callWebhook(integration, forged());
    const unknown = await callWebhook({ ...integration, id: randomUUID() }, forged());

    for (const response of [disabled, suspended, unknown]) {
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid signature' });
    }

    mockGetIntegrationById.mockClear();
    const headerless = webhookRequest(integration);
    headerless.headers.delete('x-hub-signature');
    expect((await callWebhook(integration, headerless)).status).toBe(400);
    expect(mockGetIntegrationById).not.toHaveBeenCalled();
  });

  it('acknowledges an unselected repository without persistence or provider access', async () => {
    const integration = await insertIntegrationAndConfig([OTHER_REPOSITORY_UUID]);

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(200);
    await expect(organizationWebhookEvents()).resolves.toHaveLength(0);
    await expect(organizationReviews()).resolves.toHaveLength(0);
    expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
  });

  it.each(['disable', 'disconnect'] as const)(
    'completes in-flight admission without work after lifecycle %s wins',
    async lifecycleAction => {
      const integration = await insertIntegrationAndConfig();
      const providerStarted = deferred<void>();
      const providerResponse = deferred<ReturnType<typeof providerPullRequest>>();
      mockFetchBitbucketPullRequest.mockImplementationOnce(async () => {
        providerStarted.resolve(undefined);
        return providerResponse.promise;
      });

      const responsePromise = callWebhook(integration, webhookRequest(integration));
      await providerStarted.promise;
      await disableBitbucketCodeReviewerForIntegration({
        organizationId: organization.id,
        integrationId: integration.id,
      });
      if (lifecycleAction === 'disconnect') {
        await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));
      }
      providerResponse.resolve(providerPullRequest());

      const response = await responsePromise;

      expect(response.status).toBe(200);
      await expect(organizationReviews()).resolves.toHaveLength(0);
      const events = await organizationWebhookEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(expect.objectContaining({ processed: true, errors: null }));
      expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
      expect(mockCancelReview).not.toHaveBeenCalled();
    }
  );

  it('completes in-flight admission without work after repository deselection', async () => {
    const integration = await insertIntegrationAndConfig();
    const providerStarted = deferred<void>();
    const providerResponse = deferred<ReturnType<typeof providerPullRequest>>();
    mockFetchBitbucketPullRequest.mockImplementationOnce(async () => {
      providerStarted.resolve(undefined);
      return providerResponse.promise;
    });

    const responsePromise = callWebhook(integration, webhookRequest(integration));
    await providerStarted.promise;
    await db
      .update(agent_configs)
      .set({
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'anthropic/claude-sonnet-4.6',
          repository_selection_mode: 'selected',
          selected_repository_ids: [OTHER_REPOSITORY_UUID],
        },
      })
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, 'bitbucket')
        )
      );
    providerResponse.resolve(providerPullRequest());

    const response = await responsePromise;

    expect(response.status).toBe(200);
    await expect(organizationReviews()).resolves.toHaveLength(0);
    expect((await organizationWebhookEvents())[0]).toEqual(
      expect.objectContaining({ processed: true, errors: null })
    );
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'blocked_at',
      blockedAt: '2026-06-24T12:00:00.000Z',
      blockedReason: null,
    },
    {
      name: 'blocked_reason',
      blockedAt: null,
      blockedReason: 'policy_violation',
    },
  ])('refuses provider access when the Code Reviewer bot has $name', async testCase => {
    const integration = await insertIntegrationAndConfig();
    await db
      .update(kilocode_users)
      .set({ blocked_at: testCase.blockedAt, blocked_reason: testCase.blockedReason })
      .where(eq(kilocode_users.id, codeReviewerBot.id));

    try {
      const response = await callWebhook(integration, webhookRequest(integration));

      expect(response.status).toBe(503);
      expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
      await expect(organizationReviews()).resolves.toHaveLength(0);
    } finally {
      await db
        .update(kilocode_users)
        .set({ blocked_at: null, blocked_reason: null })
        .where(eq(kilocode_users.id, codeReviewerBot.id));
    }
  });

  it('resumes the same unprocessed delivery after a provider read failure', async () => {
    const integration = await insertIntegrationAndConfig();
    const hookUuid = randomUUID();
    const requestUuid = randomUUID();
    mockFetchBitbucketPullRequest
      .mockResolvedValueOnce({ success: false, reason: 'temporarily_unavailable' })
      .mockResolvedValueOnce(providerPullRequest());

    const firstResponse = await callWebhook(
      integration,
      webhookRequest(integration, { hookUuid, requestUuid })
    );

    expect(firstResponse.status).toBe(503);
    const [failedEvent] = await organizationWebhookEvents();
    expect(failedEvent).toEqual(
      expect.objectContaining({
        processed: false,
        processed_at: null,
        errors: [{ handler: 'code_review', message: 'temporarily_unavailable' }],
      })
    );

    const retryResponse = await callWebhook(
      integration,
      webhookRequest(integration, { hookUuid, requestUuid })
    );

    expect(retryResponse.status).toBe(202);
    const events = await organizationWebhookEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(expect.objectContaining({ processed: true, errors: null }));
    await expect(organizationReviews()).resolves.toHaveLength(1);
    expect(mockFetchBitbucketPullRequest).toHaveBeenCalledTimes(2);
  });

  it('deduplicates a ready observation when the same head already has a review', async () => {
    const integration = await insertIntegrationAndConfig();
    const existingReviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA);

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews.map(review => review.id)).toEqual([existingReviewId]);
    expect((await organizationWebhookEvents())[0]?.processed).toBe(true);
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('rejects a redelivery whose stored event has no payload as an identity conflict', async () => {
    const integration = await insertIntegrationAndConfig();
    const hookUuid = randomUUID();
    const requestUuid = randomUUID();
    const eventSignature = `bitbucket:${hookUuid}:${requestUuid}`;
    const eventId = randomUUID();
    const createdAt = new Date().toISOString();
    await db.insert(webhook_events_v2).values({
      id: eventId,
      created_at: createdAt,
      owned_by_organization_id: organization.id,
      platform: 'bitbucket',
      event_type: 'pullrequest',
      event_action: 'created',
      payload: null,
      headers: null,
      event_signature: eventSignature,
    });
    await db.insert(webhook_event_signatures).values({
      event_signature: eventSignature,
      webhook_event_id: eventId,
      webhook_event_created_at: createdAt,
    });

    const response = await callWebhook(
      integration,
      webhookRequest(integration, { hookUuid, requestUuid })
    );

    expect(response.status).toBe(409);
    expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
    await expect(organizationReviews()).resolves.toHaveLength(0);
  });

  it('keeps the newer processed observation when a delayed older observation arrives', async () => {
    const integration = await insertIntegrationAndConfig();
    const newerHead = 'c'.repeat(40);
    const olderHead = 'd'.repeat(40);
    mockFetchBitbucketPullRequest
      .mockResolvedValueOnce(
        providerPullRequest({ updatedOn: '2026-06-24T14:00:00.000Z', headSha: newerHead })
      )
      .mockResolvedValueOnce(
        providerPullRequest({ updatedOn: '2026-06-24T13:00:00.000Z', headSha: olderHead })
      );

    await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: 'pullrequest:updated' })
    );
    const delayedResponse = await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: 'pullrequest:created' })
    );

    expect(delayedResponse.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toEqual(expect.objectContaining({ head_sha: newerHead, status: 'pending' }));
    const events = await organizationWebhookEvents();
    expect(events).toHaveLength(2);
    expect(events.every(event => event.processed)).toBe(true);
  });

  it('advances a delayed terminal delivery without cancelling or creating when the provider is ready', async () => {
    const integration = await insertIntegrationAndConfig();
    const existingReviewId = await createExistingReview(integration, 'e'.repeat(40));
    const currentReadyHead = 'f'.repeat(40);
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(
      providerPullRequest({ updatedOn: '2026-06-24T15:00:00.000Z', headSha: currentReadyHead })
    );

    const response = await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: 'pullrequest:fulfilled' })
    );

    expect(response.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toEqual(
      expect.objectContaining({ id: existingReviewId, status: 'pending' })
    );
    expect((await organizationWebhookEvents())[0]).toEqual(
      expect.objectContaining({
        processed: true,
        payload: expect.objectContaining({
          eventKey: 'pullrequest:fulfilled',
          state: 'OPEN',
          draft: false,
          headSha: currentReadyHead,
        }),
      })
    );
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'draft',
      eventKey: 'pullrequest:updated',
      provider: { state: 'OPEN' as const, draft: true },
    },
    {
      name: 'terminal',
      eventKey: 'pullrequest:fulfilled',
      provider: { state: 'MERGED' as const, draft: false },
    },
  ])('cancels exact-scope active work when current provider state is $name', async testCase => {
    const integration = await insertIntegrationAndConfig();
    const reviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA, 'queued');
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(providerPullRequest(testCase.provider));

    const response = await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: testCase.eventKey })
    );

    expect(response.status).toBe(200);
    expect((await organizationReviews())[0]).toEqual(
      expect.objectContaining({ id: reviewId, status: 'cancelled', terminal_reason: 'superseded' })
    );
    expect((await organizationWebhookEvents())[0]?.processed).toBe(true);
    expect(mockCancelReview).toHaveBeenCalledWith(
      reviewId,
      expect.any(String),
      undefined,
      'superseded'
    );
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('admits the code_review ledger row after the review transaction commits', async () => {
    const integration = await insertIntegrationAndConfig();

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(202);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(1);
    const reviewId = reviews[0].id;

    const [ledgerRow] = await db
      .select({
        domain: operation_ledgers.domain,
        operationKey: operation_ledgers.operation_key,
        intent: operation_ledgers.intent,
      })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));

    expect(ledgerRow).toEqual({
      domain: 'code_review',
      operationKey: `review:${reviewId}`,
      intent: 'webhook',
    });
  });

  it('settles the admitted ledger row as superseded after a superseding webhook cancels active work', async () => {
    const integration = await insertIntegrationAndConfig();
    const reviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA, 'queued');
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(
      providerPullRequest({ state: 'MERGED', draft: false })
    );

    const response = await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: 'pullrequest:fulfilled' })
    );

    expect(response.status).toBe(200);
    const [ledgerRow] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledgerRow?.status).toBe('superseded');
  });

  it('still succeeds when the superseded ledger settle fails', async () => {
    const integration = await insertIntegrationAndConfig();
    const reviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA, 'queued');
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(
      providerPullRequest({ state: 'MERGED', draft: false })
    );
    mockSettleOperation.mockRejectedValueOnce(new Error('ledger unavailable'));

    const response = await callWebhook(
      integration,
      webhookRequest(integration, { eventKey: 'pullrequest:fulfilled' })
    );

    expect(response.status).toBe(200);
    expect(mockSettleOperation).toHaveBeenCalledTimes(1);
    expect((await organizationReviews())[0]).toEqual(
      expect.objectContaining({ id: reviewId, status: 'cancelled', terminal_reason: 'superseded' })
    );
  });

  it('starts a manual review from the readiness integration without reloading the integration row', async () => {
    const integration = await insertIntegrationAndConfig();
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(readinessFor(integration));

    const result = await triggerManualBitbucketCodeReview({
      organizationId: organization.id,
      pullRequestUrl: `https://bitbucket.org/${REPOSITORY_FULL_NAME}/pull-requests/${PULL_REQUEST_ID}`,
    });

    expect(result.status).toBe('queued');
    expect(mockGetIntegrationById).not.toHaveBeenCalled();
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toEqual(
      expect.objectContaining({
        id: result.reviewId,
        platform_integration_id: integration.id,
        trigger_source: 'manual',
      })
    );
  });

  it('settles the admitted ledger row as superseded after a superseding manual trigger', async () => {
    const integration = await insertIntegrationAndConfig();
    const reviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA, 'queued');
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(readinessFor(integration));
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(
      providerPullRequest({ headSha: 'b'.repeat(40) })
    );

    const result = await triggerManualBitbucketCodeReview({
      organizationId: organization.id,
      pullRequestUrl: `https://bitbucket.org/${REPOSITORY_FULL_NAME}/pull-requests/${PULL_REQUEST_ID}`,
    });

    expect(result.status).toBe('queued');
    const [cancelledReview] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(cancelledReview?.status).toBe('cancelled');
    const [ledgerRow] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledgerRow?.status).toBe('superseded');
  });

  it('still starts the review when the superseded ledger settle fails for a manual trigger', async () => {
    const integration = await insertIntegrationAndConfig();
    const reviewId = await createExistingReview(integration, DEFAULT_HEAD_SHA, 'queued');
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(readinessFor(integration));
    mockFetchBitbucketPullRequest.mockResolvedValueOnce(
      providerPullRequest({ headSha: 'b'.repeat(40) })
    );
    mockSettleOperation.mockRejectedValueOnce(new Error('ledger unavailable'));

    const result = await triggerManualBitbucketCodeReview({
      organizationId: organization.id,
      pullRequestUrl: `https://bitbucket.org/${REPOSITORY_FULL_NAME}/pull-requests/${PULL_REQUEST_ID}`,
    });

    expect(result.status).toBe('queued');
    expect(mockSettleOperation).toHaveBeenCalledTimes(1);
    const [cancelledReview] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(cancelledReview?.status).toBe('cancelled');
  });

  it('completes an excluded delivery, cancels older work, and creates no review', async () => {
    const integration = await insertIntegrationAndConfig([REPOSITORY_UUID], true, {
      excluded_base_branches: ['feature/ordered-admission'],
    });
    const olderReviewId = await createExistingReview(integration, 'f'.repeat(40), 'queued');

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toEqual(
      expect.objectContaining({
        id: olderReviewId,
        status: 'cancelled',
        terminal_reason: 'superseded',
      })
    );
    expect(mockCancelReview).toHaveBeenCalledWith(
      olderReviewId,
      expect.any(String),
      undefined,
      'superseded'
    );
    expect((await organizationWebhookEvents())[0]).toEqual(
      expect.objectContaining({ processed: true, errors: null })
    );
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('cancels older work but leaves the current-head review when the source is excluded', async () => {
    const integration = await insertIntegrationAndConfig([REPOSITORY_UUID], true, {
      repository_excluded_base_branches: [
        {
          repository_id: REPOSITORY_UUID,
          repo_full_name: REPOSITORY_FULL_NAME,
          branches: ['feature/ordered-admission'],
        },
      ],
    });
    // The current-head review is terminal: the dedupe lookup still finds it, while the partial
    // active-publisher unique index (pending/queued/running) lets the older active webhook review
    // coexist. A wrongly-taken dedupe return would leave the older review queued.
    const currentHeadReviewId = await createExistingReview(
      integration,
      DEFAULT_HEAD_SHA,
      'completed'
    );
    const olderReviewId = await createExistingReview(integration, 'f'.repeat(40), 'queued');

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(2);
    expect(reviews.find(review => review.id === currentHeadReviewId)).toEqual(
      expect.objectContaining({ status: 'completed' })
    );
    expect(reviews.find(review => review.id === olderReviewId)).toEqual(
      expect.objectContaining({ status: 'cancelled', terminal_reason: 'superseded' })
    );
    expect(mockCancelReview).toHaveBeenCalledWith(
      olderReviewId,
      expect.any(String),
      undefined,
      'superseded'
    );
  });

  it('keeps the current-head review and older work on an unmatched delivery', async () => {
    const integration = await insertIntegrationAndConfig([REPOSITORY_UUID], true, {
      excluded_base_branches: ['release'],
    });
    // See the excluded case: a terminal current-head review can coexist with the older active
    // webhook review under the active-publisher unique index.
    const currentHeadReviewId = await createExistingReview(
      integration,
      DEFAULT_HEAD_SHA,
      'completed'
    );
    const olderReviewId = await createExistingReview(integration, 'f'.repeat(40), 'queued');

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(200);
    const reviews = await organizationReviews();
    expect(reviews).toHaveLength(2);
    expect(reviews.find(review => review.id === currentHeadReviewId)).toEqual(
      expect.objectContaining({ status: 'completed' })
    );
    // The duplicate-before-cancel order is unchanged for an unmatched branch.
    expect(reviews.find(review => review.id === olderReviewId)).toEqual(
      expect.objectContaining({ status: 'queued' })
    );
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('creates a review when only the destination branch is listed', async () => {
    const integration = await insertIntegrationAndConfig([REPOSITORY_UUID], true, {
      excluded_base_branches: ['main'],
    });

    const response = await callWebhook(integration, webhookRequest(integration));

    expect(response.status).toBe(202);
    await expect(organizationReviews()).resolves.toHaveLength(1);
  });

  it('applies an exclusion added during the provider read, not the pre-read snapshot', async () => {
    const integration = await insertIntegrationAndConfig();
    const providerStarted = deferred<void>();
    const providerResponse = deferred<ReturnType<typeof providerPullRequest>>();
    mockFetchBitbucketPullRequest.mockImplementationOnce(async () => {
      providerStarted.resolve(undefined);
      return providerResponse.promise;
    });

    const responsePromise = callWebhook(integration, webhookRequest(integration));
    await providerStarted.promise;
    await db
      .update(agent_configs)
      .set({
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'anthropic/claude-sonnet-4.6',
          repository_selection_mode: 'selected',
          selected_repository_ids: [REPOSITORY_UUID],
          excluded_base_branches: ['feature/ordered-admission'],
        },
      })
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, 'bitbucket')
        )
      );
    providerResponse.resolve(providerPullRequest());

    const response = await responsePromise;

    expect(response.status).toBe(200);
    await expect(organizationReviews()).resolves.toHaveLength(0);
    expect((await organizationWebhookEvents())[0]).toEqual(
      expect.objectContaining({ processed: true, errors: null })
    );
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });
});
