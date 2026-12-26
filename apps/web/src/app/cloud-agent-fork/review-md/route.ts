/**
 * Custom Instructions -> REVIEW.md conversion (PoC).
 *
 * POST route that spawns a cloud agent session which writes REVIEW.md and opens
 * a PR/MR for one repository, then redirects the browser into that session's
 * chat. Mirrors /cloud-agent-fork/review/[reviewId], which does the same thing
 * for the "fix this review" button. GET only redirects to the settings page so
 * link prefetchers, external apps, and top-level navigations cannot trigger a
 * billable session.
 *
 * A form POST + redirect (rather than a JSON POST) keeps each conversion a real
 * navigation from a real user click, so N repositories are N form submissions
 * and never hit popup blocking. See ReviewMdConversionDialog.
 *
 * The instructions text is NOT accepted from the caller — it is read server
 * side from the same config the settings page renders, so this endpoint cannot
 * be used to inject arbitrary prompt text into a cloud agent session.
 */

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';

import { createCallerFactory, createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { BoundedJsonTooLargeError, readBoundedFormData } from '@/lib/auth/bounded-json';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import {
  DEFAULT_CODE_REVIEW_MODE,
  REVIEW_MD_CONVERSION_RATE_LIMIT,
  REVIEW_MD_CONVERSION_RATE_WINDOW_SECONDS,
} from '@/lib/code-reviews/core/constants';
import { CODE_REVIEW_MD_CONVERSION_FLAG } from '@kilocode/app-shared/feature-flags';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { buildReviewMdConversionPrompt } from '@/lib/code-reviews/prompts/review-md-conversion-prompt';
import { isFeatureFlagEnabledOrDevelopment } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { isSessionStartRateLimited } from '@/lib/code-reviews/core/session-start-rate-limit';
import { buildAllowedRepositoryFullNames } from '@/lib/code-reviews/core/selectable-repositories';
import {
  githubRepoPathSchema,
  gitlabProjectPathSchema,
} from '@kilocode/worker-utils/cloud-agent-authority';

const createCaller = createCallerFactory(rootRouter);

/** The form carries a platform, a repository path and an organization id. */
const MAX_CONVERSION_BODY_BYTES = 16 * 1024;

const QuerySchema = z
  .object({
    platform: z.enum(['github', 'gitlab']),
    // The length bound runs before the platform-specific repository schema.
    repo: z.string().min(1).max(511),
    organizationId: z.uuid().optional(),
  })
  .superRefine((data, ctx) => {
    // Same shapes prepareSession accepts: "owner/repo" for GitHub, and a
    // (possibly nested) group path for GitLab.
    const schema = data.platform === 'gitlab' ? gitlabProjectPathSchema : githubRepoPathSchema;
    if (!schema.safeParse(data.repo).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['repo'],
        message: 'Invalid repository path',
      });
    }
  });

/**
 * Per-actor cap for this flow. The shared fixed-window implementation lives in
 * lib/code-reviews/core/session-start-rate-limit and runs only after membership
 * is proven.
 */
function isConversionRateLimited(ownerScope: string, userId: string): Promise<boolean> {
  return isSessionStartRateLimited({
    keyPrefix: 'review-md-conversion',
    ownerScope,
    userId,
    limit: REVIEW_MD_CONVERSION_RATE_LIMIT,
    windowSeconds: REVIEW_MD_CONVERSION_RATE_WINDOW_SECONDS,
  });
}

function settingsPath(organizationId: string | undefined): string {
  return organizationId ? `/organizations/${organizationId}/code-reviews` : '/code-reviews';
}

/**
 * Redirect to a path on whatever origin the browser is actually using.
 *
 * Deliberately NOT NextResponse.redirect(new URL(path, request.url)): the dev
 * server binds 0.0.0.0 (scripts/dev.sh), so `request.url` reports an origin of
 * http://0.0.0.0:3000 even when the browser is on localhost. Redirecting there
 * is a cross-origin hop, the session cookie is not sent, and the destination
 * bounces to sign-in. A relative Location is resolved by the browser against
 * the current origin, so the session survives.
 */
function relativeRedirect(pathWithQuery: string, status: 302 | 303 = 302) {
  return new NextResponse(null, {
    status,
    headers: { Location: pathWithQuery, 'Cache-Control': 'no-store' },
  });
}

function redirectToError(
  organizationId: string | undefined,
  error: string,
  status: 302 | 303 = 302
) {
  const params = new URLSearchParams({ error });
  return relativeRedirect(`${settingsPath(organizationId)}?${params.toString()}`, status);
}

function formString(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Read-only redirect to the settings page. Never authenticates, checks rate
 * limits, lists repositories, or starts a cloud agent session — those happen
 * only on a same-origin POST.
 */
export async function GET(request: NextRequest) {
  const organizationIdParam = new URL(request.url).searchParams.get('organizationId');
  if (organizationIdParam === null) {
    return relativeRedirect(settingsPath(undefined));
  }

  const parsedOrganizationId = z.uuid().safeParse(organizationIdParam);
  if (!parsedOrganizationId.success) {
    return redirectToError(undefined, 'invalid_conversion_request');
  }

  return relativeRedirect(settingsPath(parsedOrganizationId.data));
}

export async function POST(request: NextRequest) {
  // Origin guard for this credit-spending, PR-opening request. Fail CLOSED
  // before parsing the body or authenticating: a browser form POST from this
  // origin carries a host-matching `Origin` and `Sec-Fetch-Site: same-origin`,
  // while a `Sec-Fetch-Site: none` submission (external app link, address bar
  // navigation) or any missing/mismatched signal is refused.
  if (!isSameOriginSubmission(request)) {
    return relativeRedirect('/code-reviews?error=invalid_conversion_request', 303);
  }

  let formData: FormData | undefined;
  try {
    formData = await readBoundedFormData(request, MAX_CONVERSION_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return new NextResponse(null, { status: 413, headers: { 'Cache-Control': 'no-store' } });
  }
  if (formData === undefined) {
    return redirectToError(undefined, 'invalid_conversion_request', 303);
  }

  const parsed = QuerySchema.safeParse({
    platform: formString(formData, 'platform'),
    repo: formString(formData, 'repo'),
    organizationId: formString(formData, 'organizationId'),
  });

  if (!parsed.success) {
    return redirectToError(undefined, 'invalid_conversion_request', 303);
  }

  const { platform, repo, organizationId } = parsed.data;

  let ctx: Awaited<ReturnType<typeof createTRPCContext>>;
  try {
    ctx = await createTRPCContext();
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') {
      const params = new URLSearchParams({
        callbackPath: settingsPath(organizationId),
      });
      return relativeRedirect(`/users/sign_in?${params.toString()}`, 303);
    }
    return redirectToError(organizationId, 'conversion_session_failed', 303);
  }

  const caller = createCaller(ctx);

  const userId = ctx.user?.id;
  if (!userId) {
    return redirectToError(organizationId, 'conversion_session_failed', 303);
  }

  // Staged rollout + kill switch for this credit-spending flow (`...OrDevelopment` is always on
  // locally). The UI button reads the same flag; this is the enforcing check.
  if (!(await isFeatureFlagEnabledOrDevelopment(CODE_REVIEW_MD_CONVERSION_FLAG, userId))) {
    return redirectToError(organizationId, 'conversion_not_available', 303);
  }

  try {
    // Reading through the same org-scoped procedure the settings page uses means
    // membership is enforced here for free — a non-member never reaches
    // prepareSession.
    const config = organizationId
      ? await caller.organizations.reviewAgent.getReviewConfig({ organizationId, platform })
      : await caller.personalReviewAgent.getReviewConfig({ platform });

    // Abuse cap — AFTER membership is proven above, so an arbitrary org UUID can't touch that org's
    // counter. Keyed per-user within the org scope; enforced regardless of model/credits since
    // free-model sessions otherwise skip balance backpressure.
    if (await isConversionRateLimited(organizationId ?? 'personal', userId)) {
      return redirectToError(organizationId, 'conversion_rate_limited', 303);
    }

    // Authorize the repo against the caller's FETCHED integration repositories only. Manually-added
    // config entries are client-supplied and only shape-validated at save time (no proof the
    // integration actually covers them), so they must NOT gate this credit-spending, PR-opening
    // action — otherwise a user could add an arbitrary full_name to their config and pass this
    // check. The worker enforces installation scope regardless; this keeps the fail-fast honest.
    // Read the cached snapshot first so a repo the provider already reports costs no external
    // pagination or Postgres JSONB rewrite. Only when the repo is missing from the cache do we
    // fall back to a single forced refresh (a synced-empty cache or stale GitLab/GitHub snapshot
    // after access was granted). If no integration is installed, a refresh cannot help.
    const listRepositories = (forceRefresh: boolean) =>
      organizationId
        ? platform === 'gitlab'
          ? caller.organizations.reviewAgent.listGitLabRepositories({
              organizationId,
              forceRefresh,
            })
          : caller.organizations.reviewAgent.listGitHubRepositories({
              organizationId,
              forceRefresh,
            })
        : platform === 'gitlab'
          ? caller.personalReviewAgent.listGitLabRepositories({ forceRefresh })
          : caller.personalReviewAgent.listGitHubRepositories({ forceRefresh });

    const cachedRepositoryList = await listRepositories(false);
    let allowedRepoFullNames = buildAllowedRepositoryFullNames(
      cachedRepositoryList.repositories,
      []
    );
    if (!allowedRepoFullNames.has(repo)) {
      if (!cachedRepositoryList.integrationInstalled) {
        return redirectToError(organizationId, 'repository_not_allowed', 303);
      }
      const refreshedRepositoryList = await listRepositories(true);
      allowedRepoFullNames = buildAllowedRepositoryFullNames(
        refreshedRepositoryList.repositories,
        []
      );
      if (!allowedRepoFullNames.has(repo)) {
        return redirectToError(organizationId, 'repository_not_allowed', 303);
      }
    }

    const customInstructions = config.customInstructions?.trim();
    if (!customInstructions) {
      return redirectToError(organizationId, 'no_custom_instructions', 303);
    }

    const sessionInput = {
      ...(platform === 'gitlab' ? { gitlabProject: repo } : { githubRepo: repo }),
      prompt: buildReviewMdConversionPrompt({
        platform,
        repoFullName: repo,
        customInstructions,
        // Unguessable marker token so the untrusted instructions cannot close their own block.
        nonce: crypto.randomUUID(),
      }),
      mode: DEFAULT_CODE_REVIEW_MODE,
      model: config.modelSlug || PRIMARY_DEFAULT_MODEL,
      // Start the turn in the same call rather than requiring a follow-up
      // initiateFromPreparedSession.
      autoInitiate: true,
      // The prompt drives its own git operations; the harness must not commit
      // anything on the agent's behalf.
      autoCommit: false,
    };

    const session = organizationId
      ? await caller.organizations.cloudAgentNext.prepareSession({
          ...sessionInput,
          organizationId,
        })
      : await caller.cloudAgentNext.prepareSession(sessionInput);

    const chatPath = organizationId ? `/organizations/${organizationId}/cloud/chat` : '/cloud/chat';
    const params = new URLSearchParams({ sessionId: session.kiloSessionId });

    return relativeRedirect(`${chatPath}?${params.toString()}`, 303);
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return redirectToError(organizationId, 'access_denied', 303);
      }
      if (error.code === 'PAYMENT_REQUIRED') {
        return redirectToError(organizationId, 'insufficient_credits', 303);
      }
    }
    return redirectToError(organizationId, 'conversion_session_failed', 303);
  }
}
