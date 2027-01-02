import type { NextRequest } from 'next/server';
import { after, NextResponse } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { verifyGitHubWebhookSignature } from '@/lib/integrations/platforms/github/adapter';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import {
  InstallationCreatedPayloadSchema,
  InstallationDeletedWebhookPayloadSchema,
  InstallationSuspendPayloadSchema,
  InstallationUnsuspendPayloadSchema,
  InstallationTargetRenamedPayloadSchema,
  InstallationRepositoriesPayloadSchema,
  RepositoryRenamedPayloadSchema,
  PushEventPayloadSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
  PullRequestReviewPayloadSchema,
  GitHubAppAuthorizationRevokedPayloadSchema,
} from '@/lib/integrations/platforms/github/webhook-schemas';
import {
  findConnectedIntegrationByInstallationId,
  findIntegrationByInstallationId,
  findIntegrationRoutabilityByInstallationId,
  getIntegrationForOrganization,
} from '@/lib/integrations/db/platform-integrations';
import {
  handleInstallationCreated,
  handleInstallationDeleted,
  handleInstallationSuspend,
  handleInstallationUnsuspend,
  handleInstallationTargetRenamed,
  handleInstallationRepositories,
  handleRepositoryRenamed,
  handlePullRequest,
  upsertCliSessionPullRequestsFromWebhook,
  upsertCliSessionPullRequestReviewFromWebhook,
  linkStackedPullRequestsFromWebhook,
} from '@/lib/integrations/platforms/github/webhook-handlers';
import { PLATFORM, GITHUB_EVENT, GITHUB_ACTION } from '@/lib/integrations/core/constants';
import { handleGitHubReviewCommentReply } from '@/lib/code-reviews/review-memory/github-feedback';
import { isKiloGitHubBotLogin } from '@/lib/code-reviews/kilo-bot-logins';
import { PULL_REQUEST_UPSERT_ACTIONS } from './webhook-handlers/upsert-cli-session-pull-requests';
import { PULL_REQUEST_CODE_REVIEW_ACTIONS } from './webhook-handlers/pull-request-handler';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  MAX_GITHUB_WEBHOOK_BODY_BYTES,
  readBoundedRawBody,
  WebhookBodyTooLargeError,
} from '@/lib/webhook-body';
import {
  isRetryableSecretUnavailableError,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';
import {
  logWebhookEvent,
  releaseWebhookEvent,
  updateWebhookEvent,
} from '@/lib/integrations/db/webhook-events';
import type { Owner } from '@/lib/integrations/core/types';
import type { GitHubAppType } from './app-selector';
import { revokeStoredGitHubUserAuthorization } from './user-authorization';
import { redactSensitiveHeaders } from '@kilocode/worker-utils/redact-headers';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
  revalidateGitHubInstallationRuntimeAuthorized,
  type GitHubRuntimePurpose,
} from '@/lib/integrations/github/runtime-authorization';
import {
  claimGitHubInstallationDelivery,
  completeGitHubInstallationDelivery,
  isSharedGitHubInstallation,
  materializeGitHubInstallationIdentity,
  releaseGitHubInstallationDelivery,
} from '@/lib/integrations/db/github-installations';
import { observeWatchPrWebhook } from '@/lib/cloud-agent/watch-pr-webhook';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { resolveReviewRoutingIntegration } from '@/lib/integrations/github/review-repository-assignments';
import { observePrWebhook } from './pr-observations-webhook';
import { isGitHubIpAllowListDenial } from './ip-allow-list';
import {
  runInGitHubRuntimeAuthorizationScope,
  runWithGitHubRuntimeAuthorizationScope,
  type GitHubRuntimeAuthorizationScope,
} from '@/lib/integrations/github/runtime-authorization-scope';

/**
 * A retained but unhealthy association (locally disconnected, suspended, or
 * auth-invalid) must never route a webhook. After a tenant disconnects, its
 * row is kept for history while a healthy sibling may still own the
 * installation; `findIntegrationByInstallationId` can return either, so the
 * selected row is validated before it is used as the delivery's owner.
 */
function isRoutableGitHubIntegration(
  integration: {
    integration_status: string | null;
    suspended_at: string | null;
    auth_invalid_at: string | null;
    github_disconnected_at?: string | null;
  } | null
): boolean {
  return isPlatformIntegrationHealthy(integration);
}

async function isAvailableForDeferredGitHubDispatch(
  integration: {
    id: string;
    platform_installation_id: string | null;
    github_app_type: GitHubAppType | null;
  },
  purpose: GitHubRuntimePurpose = 'workflow',
  repositoryId?: number,
  revalidate = false
): Promise<boolean> {
  if (!integration.platform_installation_id) return false;
  try {
    // Pass the exact selected association: installation-wide authorization
    // must never authorize deferred work that carries a different
    // association's identity.
    const authorize = revalidate
      ? revalidateGitHubInstallationRuntimeAuthorized
      : assertGitHubInstallationRuntimeAuthorized;
    await authorize(
      integration.platform_installation_id,
      integration.github_app_type ?? 'standard',
      integration.id,
      purpose,
      repositoryId
    );
    return true;
  } catch (error) {
    if (error instanceof GitHubRuntimeAuthorizationError) return false;
    throw error;
  }
}

type DeferredDispatchAvailabilityResolver = (
  integration: {
    id: string;
    platform_installation_id: string | null;
    github_app_type: GitHubAppType | null;
  },
  purpose?: GitHubRuntimePurpose,
  repositoryId?: number
) => Promise<boolean>;

/**
 * Memoizes deferred-dispatch availability per association and purpose for one
 * request. A denial is stable for the request, while a transient error is
 * evicted so a later attempt can retry.
 */
function createDeferredGitHubDispatchAvailabilityResolver(): DeferredDispatchAvailabilityResolver {
  const memo = new Map<string, Promise<boolean>>();
  return (integration, purpose = 'workflow', repositoryId) => {
    const key = JSON.stringify([
      integration.id,
      integration.platform_installation_id,
      integration.github_app_type ?? 'standard',
      purpose,
      repositoryId ?? null,
    ]);
    const existing = memo.get(key);
    if (existing) return existing;
    const promise = isAvailableForDeferredGitHubDispatch(integration, purpose, repositoryId).catch(
      error => {
        if (memo.get(key) === promise) memo.delete(key);
        throw error;
      }
    );
    memo.set(key, promise);
    return promise;
  };
}

const GITHUB_RUNTIME_AUTHORIZED_EVENTS: ReadonlySet<string> = new Set([
  GITHUB_EVENT.PULL_REQUEST,
  GITHUB_EVENT.PULL_REQUEST_REVIEW,
  GITHUB_EVENT.PULL_REQUEST_REVIEW_COMMENT,
  GITHUB_EVENT.ISSUE_COMMENT,
]);

const UNCONFIGURED_SECRET_REPORT_INTERVAL_MS = 60_000;
const unconfiguredSecretReportedAt: Record<GitHubAppType, number> = { standard: 0, lite: 0 };

/**
 * A deployment without the app's webhook secret refuses every delivery, and an
 * anonymous caller can retry at will, and GitHub retries every delivery it
 * considers failed. Reporting each request would flood Sentry at exactly the
 * moment operators need the alarm, so one report a minute per app raises it.
 */
function reportUnconfiguredWebhookSecret(appType: GitHubAppType): void {
  const now = Date.now();
  if (now - unconfiguredSecretReportedAt[appType] < UNCONFIGURED_SECRET_REPORT_INTERVAL_MS) {
    return;
  }
  unconfiguredSecretReportedAt[appType] = now;
  captureException(new Error(`GitHub ${appType} app webhook secret is not configured`), {
    tags: {
      source: appType === 'lite' ? 'github_lite_webhook_signature' : 'github_webhook_signature',
      app: appType,
    },
  });
}

export type GitHubWebhookRuntimeAuthorization = 'authorized' | 'unauthorized' | 'unchecked';

export interface GitHubWebhookContext {
  response: Response;
  rawBody: string;
  installationId: string | null;
  runtimeAuthorization: GitHubWebhookRuntimeAuthorization;
  /**
   * The request's authorization memo. The route hands this to work it defers
   * with `after()` (the chat adapter) so those callbacks reuse the webhook's
   * authorization result instead of repeating the lookup.
   */
  runtimeAuthorizationScope?: GitHubRuntimeAuthorizationScope;
}

interface GitHubWebhookState {
  rawBody: string;
  installationId: string | null;
  runtimeAuthorization: GitHubWebhookRuntimeAuthorization;
}

async function processGitHubWebhook(
  request: NextRequest,
  appType: GitHubAppType,
  state: GitHubWebhookState,
  scope: GitHubRuntimeAuthorizationScope
): Promise<Response> {
  const logSuffix = appType === 'lite' ? ' (lite app)' : '';
  const sentryPrefix = appType === 'lite' ? 'github_lite_' : 'github_';
  const checkDeferredAvailability = createDeferredGitHubDispatchAvailabilityResolver();
  // Deferred work runs after the response is sent and must observe association
  // changes that happened after the synchronous check, so it bypasses the
  // request-scoped memo instead of reusing the cached result.
  const revalidateDeferredAvailability: DeferredDispatchAvailabilityResolver = (
    integration,
    purpose = 'workflow',
    repositoryId
  ) => isAvailableForDeferredGitHubDispatch(integration, purpose, repositoryId, true);
  const scheduleAfter = (task: () => Promise<void> | void) => {
    const run = async () => {
      await runInGitHubRuntimeAuthorizationScope(scope, task);
    };
    try {
      after(run);
    } catch {
      // Direct handler invocation outside a Next.js request scope has no
      // after() context; start the deferred work without blocking the response.
      void run().catch(error => {
        logExceptInTest(`Error running deferred webhook task${logSuffix}:`, error);
      });
    }
  };

  // Identifying context for the top-level 500 capture. These come from the
  // delivery headers and the top level of the parsed envelope only — never from
  // the payload body, headers, tokens, or the webhook secret.
  let eventType = '';
  let deliveryId: string | null = null;
  let deliveryInstallationId: string | undefined;
  let deliveryAction: string | undefined;

  try {
    let rawBody: string;
    try {
      rawBody = new TextDecoder().decode(
        await readBoundedRawBody(request, MAX_GITHUB_WEBHOOK_BODY_BYTES)
      );
    } catch (error) {
      if (!(error instanceof WebhookBodyTooLargeError)) throw error;
      return new NextResponse('Payload too large', { status: 413 });
    }
    state.rawBody = rawBody;
    const signature = request.headers.get('x-hub-signature-256') || '';

    let signatureStatus;
    try {
      signatureStatus = await verifyGitHubWebhookSignature(rawBody, signature, appType);
    } catch (error) {
      if (isRetryableSecretUnavailableError(error)) {
        return secretUnavailableResponse();
      }
      throw error;
    }
    if (signatureStatus !== 'valid') {
      if (signatureStatus === 'unconfigured') {
        logExceptInTest(`GitHub ${appType} app webhook secret is not configured${logSuffix}`);
        reportUnconfiguredWebhookSecret(appType);
      } else {
        logExceptInTest(`Invalid webhook signature${logSuffix}`);
      }
      return new NextResponse('Unauthorized', { status: 401 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch (error) {
      logExceptInTest(`Error parsing GitHub webhook JSON body${logSuffix}:`, error);
      captureException(error, {
        tags: { source: `${sentryPrefix}webhook_parse_json` },
        extra: { rawBodyPreview: rawBody.substring(0, 200) },
      });
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    eventType = request.headers.get('x-github-event') || '';
    const eventSignature = request.headers.get('x-github-delivery');
    deliveryId = eventSignature;
    const headers = redactSensitiveHeaders(Object.fromEntries(request.headers));

    // Context for the top-level error capture. Only the delivery envelope is
    // read here; the payload itself is never captured.
    const deliveryEnvelope = payload as {
      action?: unknown;
      installation?: { id?: unknown };
    } | null;
    deliveryAction =
      typeof deliveryEnvelope?.action === 'string' ? deliveryEnvelope.action : undefined;
    const envelopeInstallationId = deliveryEnvelope?.installation?.id;
    deliveryInstallationId =
      typeof envelopeInstallationId === 'number' || typeof envelopeInstallationId === 'string'
        ? envelopeInstallationId.toString()
        : undefined;
    state.installationId = deliveryInstallationId ?? null;

    if (!eventType) {
      return NextResponse.json({ error: 'Missing x-github-event header' }, { status: 400 });
    }

    if (!eventSignature) {
      return NextResponse.json(
        { error: 'Missing x-github-delivery header in GitHub webhook request' },
        { status: 400 }
      );
    }

    const logWebhook = async (
      integration: { owned_by_organization_id: string | null; owned_by_user_id: string | null },
      action: string
    ) => {
      try {
        const owner = integration.owned_by_organization_id
          ? { type: 'org' as const, id: integration.owned_by_organization_id }
          : ({ type: 'user' as const, id: integration.owned_by_user_id } as Owner);

        const { event, isDuplicate } = await logWebhookEvent({
          owner,
          platform: PLATFORM.GITHUB,
          event_type: eventType,
          event_action: action,
          payload,
          headers,
          event_signature: eventSignature,
        });

        if (isDuplicate) {
          logExceptInTest(`Duplicate webhook event detected${logSuffix}`);
          return { isDuplicate: true, webhookEvent: event };
        }
        return { isDuplicate: false, webhookEvent: event };
      } catch (error) {
        logExceptInTest(`Error logging webhook event${logSuffix}:`, error);
        captureException(error, {
          tags: { source: 'webhook_event_logging', ...(appType === 'lite' ? { app: 'lite' } : {}) },
          extra: { event_type: eventType, event_action: action },
        });
        return { isDuplicate: false, webhookEvent: undefined };
      }
    };
    const dispatchSharedOnce = async (
      installationId: string,
      action: string,
      dispatch: () => Promise<Response>
    ): Promise<Response> => {
      const claim = await claimGitHubInstallationDelivery({
        installationId,
        appType,
        deliveryId: eventSignature,
        eventType: `${eventType}.${action}`,
      });
      if (claim.status === 'completed' || claim.status === 'processing') {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }
      let response: Response;
      try {
        response = await dispatch();
      } catch (error) {
        if (claim.status === 'claimed') {
          await releaseGitHubInstallationDelivery({
            githubInstallationId: claim.githubInstallationId,
            deliveryId: eventSignature,
          });
        }
        throw error;
      }
      if (claim.status === 'claimed') {
        if (response.ok) {
          await completeGitHubInstallationDelivery({
            githubInstallationId: claim.githubInstallationId,
            deliveryId: eventSignature,
          });
        } else {
          await releaseGitHubInstallationDelivery({
            githubInstallationId: claim.githubInstallationId,
            deliveryId: eventSignature,
          });
        }
      }
      return response;
    };

    if (eventType === GITHUB_EVENT.APP_AUTHORIZATION) {
      const parseResult = GitHubAppAuthorizationRevokedPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }
      await revokeStoredGitHubUserAuthorization(
        parseResult.data.sender.id.toString(),
        appType,
        GITHUB_ACTION.REVOKED
      );
      return NextResponse.json({ message: 'Authorization revoked' }, { status: 200 });
    }

    if (eventType === GITHUB_EVENT.INSTALLATION) {
      const action = (payload as { action?: string }).action || '';

      if (action === GITHUB_ACTION.CREATED) {
        const parseResult = InstallationCreatedPayloadSchema.safeParse(payload);
        if (!parseResult.success) {
          logExceptInTest(`Invalid installation.created payload${logSuffix}:`, parseResult.error);
          captureMessage('Invalid GitHub webhook payload structure', {
            level: 'error',
            tags: { source: `${sentryPrefix}webhook_validation`, event: 'installation.created' },
            extra: { errors: parseResult.error.issues },
          });
          return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
        }
        if (
          await isSharedGitHubInstallation(parseResult.data.installation.id.toString(), appType)
        ) {
          return await dispatchSharedOnce(
            parseResult.data.installation.id.toString(),
            action,
            async () => NextResponse.json({ message: 'Event received' }, { status: 200 })
          );
        }
        // Note: For installation.created, webhook logging happens inside handler
        // because we need organization_id which is only available after processing
        return await handleInstallationCreated(parseResult.data, appType);
      }

      if (action === GITHUB_ACTION.DELETED) {
        const parseResult = InstallationDeletedWebhookPayloadSchema.safeParse(payload);
        if (!parseResult.success) {
          logExceptInTest(`Invalid installation.deleted payload${logSuffix}:`, parseResult.error);
          captureMessage('Invalid GitHub webhook payload structure', {
            level: 'error',
            tags: { source: `${sentryPrefix}webhook_validation`, event: 'installation.deleted' },
            extra: { errors: parseResult.error.issues },
          });
          return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
        }

        const { installation } = parseResult.data;
        if (installation === null) {
          logExceptInTest(`Ignoring installation.deleted without an installation ID${logSuffix}`);
          return NextResponse.json(
            { message: 'Event ignored: missing installation ID' },
            { status: 200 }
          );
        }
        const deletedPayload = { ...parseResult.data, installation };

        const installationId = installation.id.toString();
        await materializeGitHubInstallationIdentity({ installationId, appType });
        return await dispatchSharedOnce(installationId, action, () =>
          handleInstallationDeleted(deletedPayload, appType)
        );
      }

      if (action === GITHUB_ACTION.SUSPEND) {
        const parseResult = InstallationSuspendPayloadSchema.safeParse(payload);
        if (!parseResult.success) {
          logExceptInTest(`Invalid installation.suspend payload${logSuffix}:`, parseResult.error);
          captureMessage('Invalid GitHub webhook payload structure', {
            level: 'error',
            tags: { source: `${sentryPrefix}webhook_validation`, event: 'installation.suspend' },
            extra: { errors: parseResult.error.issues },
          });
          return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
        }

        const installationId = parseResult.data.installation.id.toString();
        if (await isSharedGitHubInstallation(installationId, appType)) {
          return await dispatchSharedOnce(installationId, action, () =>
            handleInstallationSuspend(parseResult.data, appType)
          );
        }
        // Suspend is a canonical lifecycle event: resolve the connected tenant
        // for logging/dispatch (the unfiltered lookup can return a retained
        // disconnected former tenant), and never drop the delivery just
        // because the selected row is unhealthy — the handler updates
        // canonical state unconditionally and restricts the tenant-facing
        // action to the connected, non-disconnected association.
        const integration = await findConnectedIntegrationByInstallationId(
          PLATFORM.GITHUB,
          installationId,
          appType
        );

        if (integration) {
          const logResult = await logWebhook(integration, action);
          if (logResult.isDuplicate) {
            return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
          }

          const result = await handleInstallationSuspend(parseResult.data, appType);

          if (logResult.webhookEvent) {
            try {
              await updateWebhookEvent(logResult.webhookEvent, {
                processed: true,
                processed_at: new Date().toISOString(),
                handlers_triggered: ['installation_suspend'],
                errors: null,
              });
            } catch (error) {
              logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
            }
          }

          return result;
        }

        return await handleInstallationSuspend(parseResult.data, appType);
      }

      if (action === GITHUB_ACTION.UNSUSPEND) {
        const parseResult = InstallationUnsuspendPayloadSchema.safeParse(payload);
        if (!parseResult.success) {
          logExceptInTest(`Invalid installation.unsuspend payload${logSuffix}:`, parseResult.error);
          captureMessage('Invalid GitHub webhook payload structure', {
            level: 'error',
            tags: { source: `${sentryPrefix}webhook_validation`, event: 'installation.unsuspend' },
            extra: { errors: parseResult.error.issues },
          });
          return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
        }

        const installationId = parseResult.data.installation.id.toString();
        if (await isSharedGitHubInstallation(installationId, appType)) {
          return await dispatchSharedOnce(installationId, action, () =>
            handleInstallationUnsuspend(parseResult.data, appType)
          );
        }
        // Unsuspend is a recovery event: the association is expected to be
        // suspended. Resolve the connected tenant directly, because the
        // unfiltered lookup can return a retained disconnected former tenant
        // and dropping the event there leaves the live tenant suspended.
        const integration = await findConnectedIntegrationByInstallationId(
          PLATFORM.GITHUB,
          installationId,
          appType
        );

        if (integration) {
          const logResult = await logWebhook(integration, action);
          if (logResult.isDuplicate) {
            return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
          }

          const result = await handleInstallationUnsuspend(parseResult.data, appType);

          if (logResult.webhookEvent) {
            try {
              await updateWebhookEvent(logResult.webhookEvent, {
                processed: true,
                processed_at: new Date().toISOString(),
                handlers_triggered: ['installation_unsuspend'],
                errors: null,
              });
            } catch (error) {
              logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
            }
          }

          return result;
        }

        return await handleInstallationUnsuspend(parseResult.data, appType);
      }

      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    if (eventType === GITHUB_EVENT.INSTALLATION_TARGET) {
      const action = (payload as { action?: string }).action || '';
      if (action !== GITHUB_ACTION.RENAMED) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      const parseResult = InstallationTargetRenamedPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(
          `Invalid installation_target.renamed payload${logSuffix}:`,
          parseResult.error
        );
        captureMessage('Invalid GitHub webhook payload structure', {
          level: 'error',
          tags: {
            source: `${sentryPrefix}webhook_validation`,
            event: 'installation_target.renamed',
          },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const installationId = parseResult.data.installation.id.toString();
      if (await isSharedGitHubInstallation(installationId, appType)) {
        return await dispatchSharedOnce(installationId, action, () =>
          handleInstallationTargetRenamed(parseResult.data, appType)
        );
      }
      const integration = await findIntegrationByInstallationId(
        PLATFORM.GITHUB,
        installationId,
        appType
      );
      if (!integration) {
        console.warn(`Integration not found${logSuffix}:`, installationId);
        return NextResponse.json({ message: 'Integration not found' }, { status: 404 });
      }

      if (!isRoutableGitHubIntegration(integration)) {
        logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
        return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
      }

      // Identity synchronization is idempotent and must finish before delivery deduplication;
      // otherwise GitHub redelivery after a transient API or database failure cannot repair metadata.
      const result = await handleInstallationTargetRenamed(parseResult.data, appType);

      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      if (logResult.webhookEvent) {
        try {
          await updateWebhookEvent(logResult.webhookEvent, {
            processed: true,
            processed_at: new Date().toISOString(),
            handlers_triggered: ['installation_target_renamed'],
            errors: null,
          });
        } catch (error) {
          logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
        }
      }

      return result;
    }

    if (eventType === GITHUB_EVENT.INSTALLATION_REPOSITORIES) {
      const parseResult = InstallationRepositoriesPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(
          `Invalid installation_repositories payload${logSuffix}:`,
          parseResult.error
        );
        captureMessage('Invalid GitHub webhook payload structure', {
          level: 'error',
          tags: { source: `${sentryPrefix}webhook_validation`, event: 'installation_repositories' },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const installationId = parseResult.data.installation.id.toString();
      const action = parseResult.data.action;
      if (await isSharedGitHubInstallation(installationId, appType)) {
        return await dispatchSharedOnce(installationId, action, () =>
          handleInstallationRepositories(parseResult.data, appType)
        );
      }
      const integration = await findIntegrationByInstallationId(
        PLATFORM.GITHUB,
        installationId,
        appType
      );

      if (!integration) {
        console.warn(`Integration not found${logSuffix}:`, installationId);
        return NextResponse.json({ message: 'Integration not found' }, { status: 404 });
      }

      if (!isRoutableGitHubIntegration(integration)) {
        logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
        return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
      }

      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      const result = await handleInstallationRepositories(parseResult.data, appType);

      // Mark webhook event as processed
      if (logResult.webhookEvent) {
        try {
          await updateWebhookEvent(logResult.webhookEvent, {
            processed: true,
            processed_at: new Date().toISOString(),
            handlers_triggered: ['installation_repositories'],
            errors: null,
          });
        } catch (error) {
          logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
        }
      }

      return result;
    }

    if (eventType === GITHUB_EVENT.REPOSITORY) {
      const action =
        typeof payload === 'object' &&
        payload !== null &&
        'action' in payload &&
        typeof payload.action === 'string'
          ? payload.action
          : '';
      if (action !== GITHUB_ACTION.RENAMED) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      const parseResult = RepositoryRenamedPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(`Invalid repository.renamed payload${logSuffix}:`, parseResult.error);
        captureMessage('Invalid GitHub webhook payload structure', {
          level: 'error',
          tags: {
            source: `${sentryPrefix}webhook_validation`,
            event: 'repository.renamed',
          },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const installationId = parseResult.data.installation.id.toString();
      if (await isSharedGitHubInstallation(installationId, appType)) {
        return await dispatchSharedOnce(installationId, action, () =>
          handleRepositoryRenamed(parseResult.data, appType)
        );
      }
      const integration = await findIntegrationByInstallationId(
        PLATFORM.GITHUB,
        installationId,
        appType,
        { includeEligibleRolelessOrganizationWorkflow: true }
      );
      if (!integration) {
        console.warn(`Integration not found${logSuffix}:`, installationId);
        return NextResponse.json({ message: 'Integration not found' }, { status: 404 });
      }

      if (!isRoutableGitHubIntegration(integration)) {
        logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
        return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
      }

      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      let result: NextResponse;
      try {
        result = await handleRepositoryRenamed(parseResult.data, appType);
      } catch (error) {
        if (logResult.webhookEvent) {
          try {
            await releaseWebhookEvent(logResult.webhookEvent, eventSignature);
          } catch (releaseError) {
            logExceptInTest(`Error releasing webhook event${logSuffix}:`, releaseError);
          }
        }
        throw error;
      }

      if (logResult.webhookEvent) {
        try {
          await updateWebhookEvent(logResult.webhookEvent, {
            processed: true,
            processed_at: new Date().toISOString(),
            handlers_triggered: ['repository_renamed'],
            errors: null,
          });
        } catch (error) {
          logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
        }
      }

      return result;
    }

    const installation = (payload as { installation?: { id?: number } }).installation;
    const installationId = installation?.id?.toString();

    if (!installationId) {
      logExceptInTest(`Missing installation ID in payload${logSuffix}`);
      return NextResponse.json({ message: 'Missing installation ID' }, { status: 400 });
    }

    const runObserveWatchPr = async () => {
      try {
        await observeWatchPrWebhook({ eventType, payload, deliveryId: eventSignature, appType });
      } catch (error) {
        logExceptInTest(`Error observing Watch PR webhook${logSuffix}:`, error);
        captureException(error, {
          tags: {
            source: `${sentryPrefix}watch_pr_observation`,
            ...(eventType ? { event: eventType } : {}),
            ...(deliveryId ? { delivery: deliveryId } : {}),
            ...(deliveryInstallationId ? { installation: deliveryInstallationId } : {}),
            ...(deliveryAction ? { action: deliveryAction } : {}),
          },
        });
      }
    };
    const runObservePr = async () => {
      try {
        await observePrWebhook({ eventType, payload, appType });
      } catch (error) {
        logExceptInTest(`Error observing PR webhook${logSuffix}:`, error);
        captureException(error, {
          tags: {
            source: `${sentryPrefix}pr_observation`,
            ...(eventType ? { event: eventType } : {}),
            ...(deliveryId ? { delivery: deliveryId } : {}),
            ...(deliveryInstallationId ? { installation: deliveryInstallationId } : {}),
            ...(deliveryAction ? { action: deliveryAction } : {}),
          },
        });
      }
    };
    scheduleAfter(async () => {
      await Promise.all([runObserveWatchPr(), runObservePr()]);
    });
    const pushParseResult =
      eventType === GITHUB_EVENT.PUSH ? PushEventPayloadSchema.safeParse(payload) : null;
    const isAcknowledgeOnlyEvent =
      !GITHUB_RUNTIME_AUTHORIZED_EVENTS.has(eventType) &&
      (eventType !== GITHUB_EVENT.PUSH || pushParseResult?.success === true);

    if (isAcknowledgeOnlyEvent) {
      const integration = await findIntegrationRoutabilityByInstallationId(
        PLATFORM.GITHUB,
        installationId,
        appType
      );

      if (!integration) {
        console.warn(`Integration not found for installation${logSuffix}`, {
          appType,
          eventType,
          installationId,
          deliveryId,
        });
        return NextResponse.json({ message: 'Integration not found' }, { status: 200 });
      }

      if (!isRoutableGitHubIntegration(integration)) {
        logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
        return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
      }

      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    const integration = await findIntegrationByInstallationId(
      PLATFORM.GITHUB,
      installationId,
      appType
    );

    if (!integration) {
      console.warn(`Integration not found for installation${logSuffix}`, {
        appType,
        eventType,
        installationId,
        deliveryId,
      });
      return NextResponse.json({ message: 'Integration not found' }, { status: 200 });
    }

    if (!isRoutableGitHubIntegration(integration)) {
      logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
      return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
    }

    // Review events always need the organization's primary integration after
    // runtime authorization passes, so read it while that read is in flight.
    // Refusal still wins below before the result is used. Attach a catch so a
    // rejected lookup on a refused delivery cannot surface as unhandled.
    const primaryIntegrationPromise =
      (eventType === GITHUB_EVENT.PULL_REQUEST_REVIEW ||
        eventType === GITHUB_EVENT.PULL_REQUEST_REVIEW_COMMENT) &&
      integration.owned_by_organization_id
        ? getIntegrationForOrganization(integration.owned_by_organization_id, PLATFORM.GITHUB)
        : null;
    primaryIntegrationPromise?.catch(() => undefined);

    if (!(await checkDeferredAvailability(integration))) {
      state.runtimeAuthorization = 'unauthorized';
      logExceptInTest(`Integration unavailable, skipping event${logSuffix}`);
      return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
    }
    state.runtimeAuthorization = 'authorized';

    let rejectedPushError:
      | Extract<ReturnType<typeof PushEventPayloadSchema.safeParse>, { success: false }>['error']
      | null = null;
    if (eventType === GITHUB_EVENT.PUSH) {
      if (!pushParseResult || pushParseResult.success) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }
      rejectedPushError = pushParseResult.error;
    } else if (
      eventType !== GITHUB_EVENT.PULL_REQUEST &&
      eventType !== GITHUB_EVENT.PULL_REQUEST_REVIEW &&
      eventType !== GITHUB_EVENT.PULL_REQUEST_REVIEW_COMMENT
    ) {
      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    if (eventType !== GITHUB_EVENT.PULL_REQUEST) {
      const primaryIntegration = await (primaryIntegrationPromise ??
        (integration.owned_by_organization_id
          ? getIntegrationForOrganization(integration.owned_by_organization_id, PLATFORM.GITHUB)
          : integration));
      if (primaryIntegration?.id !== integration.id) {
        logExceptInTest('Secondary GitHub installation event suppressed', {
          integration_id: integration.id,
          event_type: eventType,
        });
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      if (rejectedPushError) {
        logExceptInTest(`Invalid push event payload${logSuffix}:`, rejectedPushError);
        captureException(rejectedPushError, {
          tags: { source: `${sentryPrefix}webhook_validation`, event: 'push' },
          extra: { errors: rejectedPushError.issues },
        });
        return NextResponse.json({ error: 'Invalid push event payload' }, { status: 400 });
      }
    }

    if (eventType === GITHUB_EVENT.PULL_REQUEST) {
      const parseResult = PullRequestPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(`Invalid pull_request payload${logSuffix}:`, parseResult.error);
        captureMessage('Invalid GitHub webhook payload structure', {
          level: 'error',
          tags: { source: `${sentryPrefix}webhook_validation`, event: 'pull_request' },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const action = parseResult.data.action;

      const isCodeReviewAction = PULL_REQUEST_CODE_REVIEW_ACTIONS.has(action);
      if (!isCodeReviewAction && !PULL_REQUEST_UPSERT_ACTIONS.has(action)) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      const primaryIntegration = integration.owned_by_organization_id
        ? await getIntegrationForOrganization(integration.owned_by_organization_id, PLATFORM.GITHUB)
        : integration;
      const isSecondaryOrganizationInstallation = primaryIntegration?.id !== integration.id;

      const upsertOwner = isSecondaryOrganizationInstallation
        ? null
        : integration.owned_by_organization_id
          ? ({
              kind: 'organization',
              organizationId: integration.owned_by_organization_id,
            } as const)
          : integration.owned_by_user_id
            ? ({ kind: 'user', userId: integration.owned_by_user_id } as const)
            : null;

      // A secondary organization installation has no tenant-side upsert work
      // for non-review actions, so skip logging and deferred dispatch entirely.
      if (!isCodeReviewAction && !upsertOwner) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      // Log webhook event (also for `closed` and other upsert-only actions, so
      // redeliveries are deduplicated before the upsert mutates pr_state
      // below). Dedup has to sit above the upsert — otherwise a redelivered
      // older `opened`/`synchronize` event could stomp a later
      // `closed`/`merged` terminal state back to `open`.
      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      // Upsert-only actions never reach code-review routing or handlePullRequest.
      if (!isCodeReviewAction) {
        if (upsertOwner) {
          scheduleAfter(async () => {
            if (!(await revalidateDeferredAvailability(integration))) return;
            await upsertCliSessionPullRequestsFromWebhook(parseResult.data, upsertOwner);
            if (action !== GITHUB_ACTION.CLOSED) {
              // Link a verified layer's PR to its verified parent's stack. Best
              // effort and gated by the stacked-workspaces flag inside the helper.
              await linkStackedPullRequestsFromWebhook({
                payload: parseResult.data,
                owner: upsertOwner,
                installationId: integration.platform_installation_id,
                appType: integration.github_app_type ?? 'standard',
              });
            }
            if (logResult.webhookEvent) {
              try {
                await updateWebhookEvent(logResult.webhookEvent, {
                  processed: true,
                  processed_at: new Date().toISOString(),
                  handlers_triggered: ['cli_session_pr_upsert'],
                  errors: null,
                });
              } catch (error) {
                logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
              }
            }
          });
        }
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      // Side-effect: upsert the PR summary onto any cloud-agent-next sessions
      // whose (git_url, git_branch) matches AND that are owned by this
      // installation's tenant, independently of the code-review routing below.
      // The upsert itself guards against demoting `closed`/`merged` back to
      // active states so that even out-of-order deliveries stay monotonic.
      // Wrapped in after() to avoid blocking the webhook response — when a
      // matching session is on a supported platform the function makes an
      // outbound GitHub GraphQL call, which can add significant latency.
      if (upsertOwner) {
        scheduleAfter(async () => {
          if (!(await revalidateDeferredAvailability(integration))) return;
          await upsertCliSessionPullRequestsFromWebhook(parseResult.data, upsertOwner);
          // Link a verified layer's PR to its verified parent's stack. Best
          // effort and gated by the stacked-workspaces flag inside the helper.
          await linkStackedPullRequestsFromWebhook({
            payload: parseResult.data,
            owner: upsertOwner,
            installationId: integration.platform_installation_id,
            appType: integration.github_app_type ?? 'standard',
          });
        });
      }

      const repositoryId = parseResult.data.repository.id;
      const assignedReview = await resolveReviewRoutingIntegration(integration, repositoryId);
      if (
        assignedReview.status === 'unavailable' ||
        (assignedReview.status === 'assigned' &&
          !(await checkDeferredAvailability(
            assignedReview.integration,
            'code_review',
            repositoryId
          )))
      ) {
        logExceptInTest('Assigned Code Review organization connection unavailable', {
          integration_id: integration.id,
          repository_id: repositoryId,
        });
        return NextResponse.json(
          { message: 'Assigned Code Review organization connection unavailable' },
          { status: 200 }
        );
      }

      const result = await handlePullRequest(
        parseResult.data,
        assignedReview.status === 'assigned' ? assignedReview.integration : integration
      );

      // The review path answers 503 only when GitHub could not confirm the
      // pull request head, and it has made no change by then. Release the
      // delivery claim so GitHub's retry is processed instead of being
      // answered as a duplicate.
      if (result.status === 503) {
        if (logResult.webhookEvent) {
          try {
            await releaseWebhookEvent(logResult.webhookEvent, eventSignature);
          } catch (error) {
            logExceptInTest(`Error releasing webhook event${logSuffix}:`, error);
          }
        }
        return result;
      }

      // Mark webhook event as processed. `cli_session_pr_upsert` is logged
      // optimistically — the upsert runs in after() so it may not have
      // completed yet, but errors are swallowed internally and the dedup entry
      // was already committed by logWebhook above.
      if (logResult.webhookEvent) {
        const webhookEvent = logResult.webhookEvent;
        scheduleAfter(async () => {
          try {
            await updateWebhookEvent(webhookEvent, {
              processed: true,
              processed_at: new Date().toISOString(),
              handlers_triggered: ['code_review', 'cli_session_pr_upsert'],
              errors: null,
            });
          } catch (error) {
            logExceptInTest(`Error updating webhook event${logSuffix}:`, error);
          }
        });
      }

      return result;
    }

    if (eventType === GITHUB_EVENT.PULL_REQUEST_REVIEW) {
      const parseResult = PullRequestReviewPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(`Invalid pull_request_review payload${logSuffix}:`, parseResult.error);
        captureException(parseResult.error, {
          tags: { source: `${sentryPrefix}webhook_validation`, event: 'pull_request_review' },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const action = parseResult.data.action;

      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      const upsertOwner = integration.owned_by_organization_id
        ? ({ kind: 'organization', organizationId: integration.owned_by_organization_id } as const)
        : integration.owned_by_user_id
          ? ({ kind: 'user', userId: integration.owned_by_user_id } as const)
          : null;

      if (upsertOwner) {
        scheduleAfter(async () => {
          try {
            if (!(await revalidateDeferredAvailability(integration))) return;
            await upsertCliSessionPullRequestReviewFromWebhook(parseResult.data, upsertOwner);
            if (logResult.webhookEvent) {
              await updateWebhookEvent(logResult.webhookEvent, {
                processed: true,
                processed_at: new Date().toISOString(),
                handlers_triggered: ['cli_session_pr_review_upsert'],
                errors: null,
              });
            }
          } catch (error) {
            logExceptInTest(`Error handling pull_request_review${logSuffix}:`, error);
            captureException(error, {
              tags: { source: `${sentryPrefix}webhook_pr_review` },
            });
            if (logResult.webhookEvent) {
              try {
                await updateWebhookEvent(logResult.webhookEvent, {
                  processed: true,
                  processed_at: new Date().toISOString(),
                  handlers_triggered: ['cli_session_pr_review_upsert'],
                  errors: [
                    {
                      message: error instanceof Error ? error.message : String(error),
                      handler: 'cli_session_pr_review_upsert',
                      stack: error instanceof Error ? error.stack : undefined,
                    },
                  ],
                });
              } catch {
                // Best-effort logging
              }
            }
          }
        });
      }

      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    // Handle pull_request_review_comment events
    if (eventType === GITHUB_EVENT.PULL_REQUEST_REVIEW_COMMENT) {
      const parseResult = PullRequestReviewCommentPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest(
          `Invalid pull_request_review_comment payload${logSuffix}:`,
          parseResult.error
        );
        captureMessage('Invalid GitHub webhook payload structure', {
          level: 'error',
          tags: {
            source: `${sentryPrefix}webhook_validation`,
            event: 'pull_request_review_comment',
          },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const action = parseResult.data.action;

      // Only process 'created' actions (new comments)
      if (action !== GITHUB_ACTION.CREATED) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      // Review memory feedback only consumes replies from other users, so
      // top-level comments and Kilo bot comments skip logging and deferred
      // dispatch. Runtime authorization is already recorded above, so route.ts
      // can still hand the delivery to its chat adapter.
      if (
        !parseResult.data.comment.in_reply_to_id ||
        isKiloGitHubBotLogin(parseResult.data.comment.user.login)
      ) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      // Log webhook event
      const logResult = await logWebhook(integration, action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }

      // Process asynchronously to return 200 within GitHub's timeout
      scheduleAfter(async () => {
        const handlersTriggered: string[] = [];
        try {
          const repositoryId = parseResult.data.repository.id;
          const assignedReview = await resolveReviewRoutingIntegration(integration, repositoryId);
          if (assignedReview.status === 'unavailable') return;
          const reviewIntegration =
            assignedReview.status === 'assigned' ? assignedReview.integration : integration;
          if (
            !(await revalidateDeferredAvailability(
              reviewIntegration,
              assignedReview.status === 'assigned' ? 'code_review' : 'workflow',
              repositoryId
            ))
          ) {
            return;
          }
          try {
            const reviewMemoryResult = await handleGitHubReviewCommentReply({
              payload: parseResult.data,
              integration: reviewIntegration,
              deliveryId: eventSignature,
            });
            if (reviewMemoryResult.recorded) handlersTriggered.push('review_memory_feedback');
          } catch (error) {
            if (isGitHubIpAllowListDenial(error)) {
              logExceptInTest(
                JSON.stringify({
                  event: 'github.review_memory_feedback_ip_allow_list_denied',
                  reason: GITHUB_IP_ALLOW_LIST_ERROR,
                })
              );
            } else {
              logExceptInTest(`Error handling review memory feedback${logSuffix}:`, error);
              captureException(error, {
                tags: { source: `${sentryPrefix}webhook_review_memory_feedback` },
              });
            }
          }
          if (logResult.webhookEvent) {
            await updateWebhookEvent(logResult.webhookEvent, {
              processed: true,
              processed_at: new Date().toISOString(),
              handlers_triggered: handlersTriggered,
              errors: null,
            });
          }
        } catch (error) {
          logExceptInTest(`Error handling PR review comment${logSuffix}:`, error);
          captureException(error, {
            tags: { source: `${sentryPrefix}webhook_pr_review_comment` },
          });
          if (logResult.webhookEvent) {
            try {
              await updateWebhookEvent(logResult.webhookEvent, {
                processed: true,
                processed_at: new Date().toISOString(),
                handlers_triggered: handlersTriggered,
                errors: [
                  {
                    message: error instanceof Error ? error.message : String(error),
                    handler: 'review_memory_feedback',
                    stack: error instanceof Error ? error.stack : undefined,
                  },
                ],
              });
            } catch {
              // Best-effort logging
            }
          }
        }
      });

      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    // Default: acknowledge receipt
    return NextResponse.json({ message: 'Event received' }, { status: 200 });
  } catch (error) {
    logExceptInTest(`Webhook error${logSuffix}:`, error);
    captureException(error, {
      tags: {
        source: `${sentryPrefix}webhook_handler`,
        ...(eventType ? { event: eventType } : {}),
        ...(deliveryId ? { delivery: deliveryId } : {}),
        ...(deliveryInstallationId ? { installation: deliveryInstallationId } : {}),
        ...(deliveryAction ? { action: deliveryAction } : {}),
      },
    });
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}

export async function handleGitHubWebhookWithContext(
  request: NextRequest,
  appType: GitHubAppType
): Promise<GitHubWebhookContext> {
  return runWithGitHubRuntimeAuthorizationScope(async scope => {
    const state: GitHubWebhookState = {
      rawBody: '',
      installationId: null,
      runtimeAuthorization: 'unchecked',
    };
    const response = await processGitHubWebhook(request, appType, state, scope);
    return {
      response,
      rawBody: state.rawBody,
      installationId: state.installationId,
      runtimeAuthorization: state.runtimeAuthorization,
      runtimeAuthorizationScope: scope,
    };
  });
}

export async function handleGitHubWebhook(
  request: NextRequest,
  appType: GitHubAppType
): Promise<Response> {
  const { response } = await handleGitHubWebhookWithContext(request, appType);
  return response;
}
