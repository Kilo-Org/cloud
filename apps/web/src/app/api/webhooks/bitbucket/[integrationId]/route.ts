import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import {
  CanonicalBitbucketUuidSchema,
  normalizeBitbucketUuid,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  getBitbucketWorkspaceIdentity,
  isEligibleBitbucketWorkspaceIntegration,
} from '@/lib/integrations/platforms/bitbucket/workspace-integration-eligibility';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { getUnblockedBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import {
  admitCodeReviewLedgerRow,
  bitbucketCodeReviewerLifecycleLockKey,
  cancelActiveReviewsForPRInTransaction,
  cancelSupersededReviewsForPRInTransaction,
  createCodeReviewIfAbsentInTransaction,
  findExistingReviewInTransaction,
  type CancelledReviewRow,
  type ReviewScope,
} from '@/lib/code-reviews/db/code-reviews';
import { tryDispatchPendingReviews } from '@/lib/code-reviews/dispatch/dispatch-pending-reviews';
import { fetchBitbucketPullRequestFromTokenService } from '@/lib/integrations/platforms/bitbucket/token-service-client';
import {
  bitbucketPullRequestLockKey,
  interruptCancelledReviews,
  selectedRepositoryFromConfig,
  selectedRepositoryFromCurrentLifecycleState,
  settleCancelledReviews,
} from '@/lib/integrations/platforms/bitbucket/code-review-lifecycle';
import { captureException } from '@sentry/nextjs';
import { runAfterResponse } from '@/lib/after-response';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import {
  parseBitbucketWebhookSigningKeyring,
  verifyBitbucketWebhookSignature,
} from '@/lib/integrations/platforms/bitbucket/webhook-signing';
import {
  completeBitbucketWebhookEventInTransaction,
  type BitbucketWebhookEventKey,
  getGreatestProcessedBitbucketObservation,
  insertOrLoadBitbucketWebhookEvent,
  loadBitbucketWebhookEventInTransaction,
  recordBitbucketWebhookFailure,
  type BitbucketAuthoritativeObservation,
  type BitbucketWebhookIdentity,
} from '@/lib/integrations/platforms/bitbucket/webhook-events';
import { WebhookBodyTooLargeError, readBoundedRawBody } from '@/lib/webhook-body';
import {
  automatedReviewBranchExclusion,
  type BranchExclusionScope,
} from '@/lib/code-reviews/core/branch-exclusions';
import { logBranchExclusionSkip } from '@/lib/code-reviews/core/branch-exclusion-log';

const BITBUCKET_PULL_REQUEST_EVENTS = new Set([
  'pullrequest:created',
  'pullrequest:updated',
  'pullrequest:fulfilled',
  'pullrequest:rejected',
]);
const BITBUCKET_TERMINAL_DELIVERY_EVENTS = new Set([
  'pullrequest:fulfilled',
  'pullrequest:rejected',
]);

const BitbucketWebhookPayloadSchema = z
  .object({
    repository: z.object({
      uuid: z.string().min(1).max(128),
      workspace: z.object({
        uuid: z.string().min(1).max(128),
      }),
    }),
    pullrequest: z.object({
      id: z.number().int().positive(),
    }),
  })
  .passthrough();

type RouteContext = {
  params: Promise<{ integrationId: string }>;
};

type TransactionResult = {
  cancelledReviews: CancelledReviewRow[];
  reviewId?: string;
  created: boolean;
  branchExclusionScope?: BranchExclusionScope;
};

async function safelyRecordFailure(
  event: BitbucketWebhookEventKey,
  safeCode: string
): Promise<void> {
  try {
    await recordBitbucketWebhookFailure(event, safeCode);
  } catch {
    return;
  }
}

function isOlderObservation(observed: string, greatestProcessed: string | null): boolean {
  if (!greatestProcessed) return false;
  return new Date(observed).getTime() < new Date(greatestProcessed).getTime();
}

export async function POST(request: NextRequest, context: RouteContext) {
  let rawBody: Uint8Array;
  try {
    rawBody = await readBoundedRawBody(request);
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { integrationId: integrationIdValue } = await context.params;
  const integrationId = CanonicalBitbucketUuidSchema.safeParse(integrationIdValue);
  if (!integrationId.success) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const hookUuid = normalizeBitbucketUuid(request.headers.get('x-hook-uuid'));
  const requestUuid = normalizeBitbucketUuid(request.headers.get('x-request-uuid'));
  const eventKey = request.headers.get('x-event-key');
  const signature = request.headers.get('x-hub-signature');
  if (!hookUuid || !requestUuid || !eventKey || !signature) {
    return NextResponse.json({ error: 'Missing delivery headers' }, { status: 400 });
  }

  let keyring;
  try {
    keyring = parseBitbucketWebhookSigningKeyring(
      await readServerSecret('BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS')
    );
  } catch {
    return NextResponse.json({ error: 'Webhook unavailable' }, { status: 503 });
  }

  // Until the signature verifies, every answer about the integration is the same refusal: an
  // unsigned caller learns neither that it exists nor how it is configured.
  const integration = await getIntegrationById(integrationId.data);
  const workspaceUuid = normalizeBitbucketUuid(integration?.platform_account_id ?? null);
  if (
    !integration ||
    !workspaceUuid ||
    !verifyBitbucketWebhookSignature(rawBody, signature, keyring, {
      integrationId: integration.id,
      workspaceUuid,
    })
  ) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  const organizationId = integration.owned_by_organization_id;
  const workspace = getBitbucketWorkspaceIdentity(integration);
  if (
    !organizationId ||
    !workspace ||
    !isEligibleBitbucketWorkspaceIntegration(integration, organizationId)
  ) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const [liveOrganization] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!liveOrganization) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const agentConfig = await getAgentConfigForOwner(
    { type: 'org', id: organizationId },
    'code_review',
    'bitbucket'
  );
  if (!agentConfig?.is_enabled) {
    return NextResponse.json({ message: 'Code Reviewer disabled' }, { status: 200 });
  }

  if (!BITBUCKET_PULL_REQUEST_EVENTS.has(eventKey)) {
    return NextResponse.json({ message: 'Event received' }, { status: 200 });
  }

  let payload: z.infer<typeof BitbucketWebhookPayloadSchema>;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    payload = BitbucketWebhookPayloadSchema.parse(JSON.parse(decoded));
  } catch {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  const payloadWorkspaceUuid = normalizeBitbucketUuid(payload.repository.workspace.uuid);
  const repositoryUuid = normalizeBitbucketUuid(payload.repository.uuid);
  if (payloadWorkspaceUuid !== workspaceUuid || !repositoryUuid) {
    return NextResponse.json({ error: 'Invalid workspace' }, { status: 400 });
  }

  const selectedRepository = selectedRepositoryFromConfig(
    integration.repositories,
    agentConfig.config,
    workspace.slug,
    repositoryUuid
  );
  if (!selectedRepository) {
    return NextResponse.json({ message: 'Repository not selected' }, { status: 200 });
  }

  const identity: BitbucketWebhookIdentity = {
    integrationId: integration.id,
    workspaceUuid,
    repositoryUuid: selectedRepository.uuid,
    pullRequestNumber: payload.pullrequest.id,
  };
  const eventAction = eventKey.slice('pullrequest:'.length);
  const eventSignature = `bitbucket:${hookUuid}:${requestUuid}`;

  let event;
  try {
    event = await insertOrLoadBitbucketWebhookEvent({
      organizationId,
      eventAction,
      eventSignature,
      identity,
    });
  } catch {
    return NextResponse.json({ error: 'Delivery conflict' }, { status: 409 });
  }
  if (event.processed) {
    return NextResponse.json({ message: 'Event already processed' }, { status: 200 });
  }

  let codeReviewerBot;
  try {
    codeReviewerBot = await getUnblockedBotUserForOrg(organizationId, 'code-review');
  } catch {
    await safelyRecordFailure(event, 'bot_unavailable');
    return NextResponse.json({ error: 'Code Reviewer bot unavailable' }, { status: 503 });
  }
  if (!codeReviewerBot) {
    await safelyRecordFailure(event, 'bot_unavailable');
    return NextResponse.json({ error: 'Code Reviewer bot unavailable' }, { status: 503 });
  }

  let providerResult;
  try {
    providerResult = await fetchBitbucketPullRequestFromTokenService({
      botUserId: codeReviewerBot.id,
      organizationId,
      workspace: {
        integrationId: integration.id,
        workspaceUuid,
        workspaceSlug: workspace.slug,
      },
      repository: {
        repositoryUuid: selectedRepository.uuid,
        repositoryFullName: selectedRepository.fullName,
      },
      pullRequestId: payload.pullrequest.id,
    });
  } catch {
    await safelyRecordFailure(event, 'temporarily_unavailable');
    return NextResponse.json({ error: 'Provider read failed' }, { status: 503 });
  }
  if (!providerResult.success) {
    await safelyRecordFailure(event, providerResult.reason);
    return NextResponse.json({ error: 'Provider read failed' }, { status: 503 });
  }

  const pullRequest = providerResult.pullRequest;
  if (
    pullRequest.id !== payload.pullrequest.id ||
    pullRequest.source.repositoryUuid !== selectedRepository.uuid ||
    pullRequest.destination.repositoryUuid !== selectedRepository.uuid ||
    pullRequest.source.repositoryFullName !== selectedRepository.fullName ||
    pullRequest.destination.repositoryFullName !== selectedRepository.fullName
  ) {
    await safelyRecordFailure(event, 'invalid_provider_state');
    return NextResponse.json({ error: 'Provider state invalid' }, { status: 503 });
  }

  const ownerWithBot = { type: 'org' as const, id: organizationId, userId: codeReviewerBot.id };
  const reviewScope = {
    owner: ownerWithBot,
    platform: 'bitbucket',
    repoFullName: selectedRepository.fullName,
    prNumber: pullRequest.id,
    platformIntegrationId: integration.id,
  } satisfies ReviewScope;
  const observation: BitbucketAuthoritativeObservation = {
    ...identity,
    eventKey,
    updatedOn: pullRequest.updatedOn,
    state: pullRequest.state,
    draft: pullRequest.draft,
    headSha: pullRequest.source.sha,
  };

  let transactionResult: TransactionResult;
  try {
    transactionResult = await db.transaction(async tx => {
      const lifecycleLockKey = bitbucketCodeReviewerLifecycleLockKey(integration.id);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lifecycleLockKey}, 0))`);

      const currentEvent = await loadBitbucketWebhookEventInTransaction(tx, event);
      if (!currentEvent) throw new Error('Bitbucket webhook event not found');
      if (currentEvent.processed) {
        return { cancelledReviews: [], created: false };
      }

      const currentLifecycle = await selectedRepositoryFromCurrentLifecycleState(tx, {
        organizationId,
        integrationId: integration.id,
        workspaceUuid,
        workspaceSlug: workspace.slug,
        repositoryUuid: selectedRepository.uuid,
        repositoryFullName: selectedRepository.fullName,
      });
      if (!currentLifecycle) {
        await completeBitbucketWebhookEventInTransaction(tx, event, observation);
        return { cancelledReviews: [], created: false };
      }
      // Match against the config read inside this transaction, not the snapshot taken before it:
      // an exclusion added while the provider read was in flight must still apply to this delivery.
      const branchExclusionScope = automatedReviewBranchExclusion(currentLifecycle.config, {
        repositoryId: currentLifecycle.selectedRepository.uuid,
        headBranch: pullRequest.source.branch,
      });

      const pullRequestLockKey = bitbucketPullRequestLockKey({
        ownerType: ownerWithBot.type,
        ownerId: ownerWithBot.id,
        integrationId: integration.id,
        repositoryUuid: selectedRepository.uuid,
        pullRequestId: pullRequest.id,
      });
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${pullRequestLockKey}, 0))`
      );

      const greatestProcessed = await getGreatestProcessedBitbucketObservation(
        tx,
        organizationId,
        identity
      );
      if (isOlderObservation(observation.updatedOn, greatestProcessed)) {
        await completeBitbucketWebhookEventInTransaction(tx, event, observation);
        return { cancelledReviews: [], created: false };
      }

      const providerIsReady = pullRequest.state === 'OPEN' && !pullRequest.draft;
      if (!providerIsReady) {
        const cancelledReviews = await cancelActiveReviewsForPRInTransaction(tx, reviewScope);
        await completeBitbucketWebhookEventInTransaction(tx, event, observation);
        return { cancelledReviews, created: false };
      }

      if (BITBUCKET_TERMINAL_DELIVERY_EVENTS.has(eventKey)) {
        await completeBitbucketWebhookEventInTransaction(tx, event, observation);
        return { cancelledReviews: [], created: false };
      }

      if (branchExclusionScope === null) {
        const existingReview = await findExistingReviewInTransaction(
          tx,
          reviewScope,
          pullRequest.source.sha
        );
        if (existingReview) {
          await completeBitbucketWebhookEventInTransaction(tx, event, observation);
          return {
            cancelledReviews: [],
            reviewId: existingReview.id,
            created: false,
          };
        }
      }

      const cancelledReviews = await cancelSupersededReviewsForPRInTransaction(
        tx,
        reviewScope,
        pullRequest.source.sha
      );
      if (branchExclusionScope !== null) {
        // Superseded cancellation runs first, exactly as for a reviewed push, so an excluded
        // delivery still cancels stale reviews and never leaves one stuck. The exclusion result
        // is carried out to be logged once, after this transaction commits.
        await completeBitbucketWebhookEventInTransaction(tx, event, observation);
        return { cancelledReviews, created: false, branchExclusionScope };
      }
      const createdReview = await createCodeReviewIfAbsentInTransaction(tx, reviewScope, {
        owner: ownerWithBot,
        platformIntegrationId: integration.id,
        repoFullName: selectedRepository.fullName,
        prNumber: pullRequest.id,
        prUrl: pullRequest.url,
        prTitle: pullRequest.title,
        prAuthor: pullRequest.author.displayName,
        baseRef: pullRequest.destination.branch,
        headRef: pullRequest.source.branch,
        headSha: pullRequest.source.sha,
        platform: 'bitbucket',
        providerRepositoryId: selectedRepository.uuid,
        triggerSource: 'webhook',
      });
      await completeBitbucketWebhookEventInTransaction(tx, event, observation);
      return {
        cancelledReviews,
        reviewId: createdReview.reviewId,
        created: createdReview.created,
      };
    });
  } catch {
    await safelyRecordFailure(event, 'processing_failed');
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 503 });
  }

  await interruptCancelledReviews(transactionResult.cancelledReviews);
  await settleCancelledReviews(transactionResult.cancelledReviews);
  if (transactionResult.branchExclusionScope) {
    logBranchExclusionSkip(reviewScope, transactionResult.branchExclusionScope);
  }
  if (transactionResult.created) {
    if (transactionResult.reviewId) {
      // Best-effort ledger admission (P1-A-07c): the review row already
      // committed, so a ledger write failure must not fail the webhook.
      await admitCodeReviewLedgerRow({
        reviewId: transactionResult.reviewId,
        userId: ownerWithBot.userId,
        orgId: ownerWithBot.type === 'org' ? ownerWithBot.id : null,
        triggerSource: 'webhook',
      });
    }
    await runAfterResponse(
      async () => {
        await tryDispatchPendingReviews(ownerWithBot);
      },
      dispatchError => {
        captureException(dispatchError, {
          tags: { source: 'bitbucket_pullrequest_webhook_dispatch' },
          extra: {
            reviewId: transactionResult.reviewId,
            owner: ownerWithBot,
          },
        });
      }
    );
  }

  if (transactionResult.created) {
    return NextResponse.json(
      { message: 'Code review queued', reviewId: transactionResult.reviewId },
      { status: 202 }
    );
  }
  return NextResponse.json(
    { message: 'Event processed', reviewId: transactionResult.reviewId },
    { status: 200 }
  );
}
