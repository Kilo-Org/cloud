import 'server-only';
import { KILO_API_MCP_CALL_SCOPE, KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';

import {
  GitHubIdentityConflictError,
  GitHubIdentityPreconditionSchema,
} from '@kilocode/db/github-identity';
import {
  connectProvidedGitHubToken,
  ProvidedGitHubTokenInputSchema,
  ProvidedGitHubTokenError,
} from '@/lib/integrations/platforms/github/provided-token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import * as z from 'zod';
import * as githubAppsService from '@/lib/integrations/github-apps-service';
import {
  findIntegrationByInstallationId,
  getIntegrationForOwner,
  getGitHubIntegrationById,
  upsertPlatformIntegrationForOwner,
  updateRepositoriesForIntegration,
  syncIntegrationInstallationDetails,
} from '@/lib/integrations/db/platform-integrations';
import {
  fetchGitHubInstallationDetails,
  fetchGitHubRepositories,
} from '@/lib/integrations/platforms/github/adapter';
import {
  GITHUB_LISTING_BUDGET_MESSAGE,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';
import { TRPCError } from '@trpc/server';
import {
  resolveOwner,
  resolveAuthorizedOwner,
  optionalOrgInput,
} from '@/lib/integrations/resolve-owner';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
  ensureOrganizationAccess,
  resolveOrganizationAccess,
  type OrganizationAccessContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  adminAuditErrorCode,
  organizationActionTarget,
  recordAdminAction,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  getGitHubAppCredentials,
  getGitHubAppTypeForOrganization,
  type GitHubAppType,
} from '@/lib/integrations/platforms/github/app-selector';
import { requireNumericPlatformRepositories } from '@/lib/integrations/core/types';
import { createGitHubUserAuthorizationState } from '@/lib/integrations/platforms/github/user-authorization-state';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import { isGitHubIpAllowListDenial } from '@/lib/integrations/platforms/github/ip-allow-list';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  canManageOrganization,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import {
  disconnectGitHubUserAuthorization,
  getGitHubUserAuthorizationStatus,
} from '@/lib/integrations/platforms/github/user-authorization';
import {
  GenerateUserSigningKeyInputSchema,
  GitHubSigningKeyError,
  RemoveUserSigningKeyInputSchema,
  generateGitHubUserSigningKey,
  removeGitHubUserSigningKey,
} from '@/lib/integrations/platforms/github/signing-key';
import { githubForgeGrantConsent } from '@/lib/integrations/platforms/github/forge-grant';
import { seedUserGithubToken } from '@/lib/github-pr-review/dev-seed';
import { beginGitHubAppInstall } from '@/lib/integrations/github/install-start';
import {
  canOrganizationCreateSharedGitHubConnection,
  canOrganizationUseMultipleGitHubInstallations,
} from '@/lib/integrations/github/multiple-installations';
import {
  createGitHubConnectionAttempt,
  getGitHubConnectionAttempt,
  selectGitHubConnectionInstallation,
} from '@/lib/integrations/github/connection-service';
import { createGitHubConnectionOAuthState } from '@/lib/integrations/github/connection-state';
import {
  bindGitHubIntegrationToCanonicalInstallation,
  canUninstallGitHubInstallation,
  disconnectGitHubInstallation,
  observeGitHubInstallationLifecycle,
} from '@/lib/integrations/db/github-installations';
import {
  assignGitHubReviewRepository,
  getGitHubReviewOrganizationFamily,
  getHealthyOrganizationLinkForInstallation,
  getWorkflowGitHubIntegrationById,
  listGitHubReviewRepositoryAssignments,
  listGitHubReviewRepositoryAssignmentsForInstallations,
  unassignGitHubReviewRepository,
} from '@/lib/integrations/github/review-repository-assignments';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

const PROVIDED_TOKEN_ERROR_CODES = {
  connection_conflict: 'CONFLICT',
  invalid_token: 'BAD_REQUEST',
  rate_limited: 'TOO_MANY_REQUESTS',
  temporarily_unavailable: 'BAD_GATEWAY',
} as const satisfies Record<ProvidedGitHubTokenError['reason'], TRPCError['code']>;

/** Fixed signing-key reasons; a caller reads the message as the error code. */
function signingKeyTRPCError(error: unknown): never {
  if (error instanceof GitHubSigningKeyError) {
    throw new TRPCError({
      code:
        error.reason === 'connection_conflict' || error.reason === 'generation_in_progress'
          ? 'CONFLICT'
          : error.reason === 'feature_disabled'
            ? 'FORBIDDEN'
            : error.reason === 'key_service_unavailable'
              ? 'INTERNAL_SERVER_ERROR'
              : error.reason === 'rate_limited'
                ? 'TOO_MANY_REQUESTS'
                : 'BAD_REQUEST',
      message: error.reason,
    });
  }
  // A storage failure can carry the query and its identity parameters. The
  // caller gets a fixed message; the log gets a fixed reason.
  logExceptInTest(
    JSON.stringify({ event: 'github_user_signing_key_failed', reason: 'signing_key_unavailable' })
  );
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'signing_key_unavailable' });
}

/**
 * A GitHub organization can enable an IP allow list that refuses Kilo's
 * installation token. No retry or reconnect on our side clears it: a GitHub
 * organization administrator must allow the address, so a caller gets this
 * instead of a generic failure.
 */
const GITHUB_BRANCHES_IP_ALLOW_LIST_MESSAGE =
  "The GitHub organization IP allow list blocks Kilo from listing this repository's branches. Ask a GitHub organization administrator to review the allow list.";

/**
 * The refresh reads the installation with an App JWT. A GitHub organization IP
 * allow list that refuses that read is not cleared by a retry or a reconnect.
 */
const GITHUB_REFRESH_INSTALLATION_IP_ALLOW_LIST_MESSAGE =
  'The GitHub organization IP allow list blocks Kilo from refreshing this integration. Ask a GitHub organization administrator to review the allow list.';

/**
 * A locally disconnected association, or one no writer gave a connection role,
 * cannot be bound to its canonical installation. Refreshing it cannot restore
 * either state: only a new connection does, so the caller gets that guidance
 * instead of a failed bind after an unnecessary GitHub request.
 */
const GITHUB_REFRESH_INSTALLATION_INACTIVE_MESSAGE =
  'This GitHub connection is disconnected or incomplete. Reconnect it to restore access, then refresh.';

const GITHUB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT = 10;

const getInstallationInput = z
  .object({
    organizationId: z.string().uuid().optional(),
    includeRepositoriesPreview: z.boolean().optional(),
  })
  .optional();

/**
 * Reads the installation's repositories, answering a listing that passed the
 * adapter's pagination budget as a permanent `PAYLOAD_TOO_LARGE` instead of a
 * generic failure. Every other error is rethrown unchanged.
 */
async function fetchRepositoriesWithinBudget(
  installationId: string,
  appType: GitHubAppType,
  integrationId: string
) {
  try {
    return await fetchGitHubRepositories(installationId, appType, integrationId, 'management');
  } catch (error) {
    if (error instanceof GitHubListingBudgetExceededError) {
      throw new TRPCError({
        code: 'PAYLOAD_TOO_LARGE',
        message: GITHUB_LISTING_BUDGET_MESSAGE,
        cause: error,
      });
    }
    throw error;
  }
}

type ReviewAssignmentInput = {
  organizationId: string;
  integrationId: string;
};

/**
 * The caller must manage the workflow-holding organization or its parent. The
 * page organization is one of those two; the installation row names the
 * holder, and the family it may delegate within is resolved from the holder.
 */
async function requireReviewAssignmentAuthority(
  ctx: OrganizationAccessContext,
  input: ReviewAssignmentInput
) {
  // Establish the caller's access to the page organization before any lookup
  // can reveal whether an integration exists.
  await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
  const integration = await getWorkflowGitHubIntegrationById(input.integrationId);
  if (
    !integration ||
    integration.github_connection_role !== 'workflow' ||
    !integration.owned_by_organization_id ||
    !integration.github_installation_id
  ) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Workflow GitHub installation not found',
    });
  }

  const holderOrganizationId = integration.owned_by_organization_id;
  if (input.organizationId !== holderOrganizationId) {
    const [holder] = await db
      .select({ parent_organization_id: organizations.parent_organization_id })
      .from(organizations)
      .where(eq(organizations.id, holderOrganizationId))
      .limit(1);
    if (holder?.parent_organization_id !== input.organizationId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the installation organization or its parent can assign repositories',
      });
    }
  }

  const family = await getGitHubReviewOrganizationFamily(holderOrganizationId);
  if (!family) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'GitHub installation organization not found',
    });
  }
  return { integration, holderOrganizationId, family };
}

/**
 * The organization a delegated assignment call is confined to: its signed
 * organization, or null for a personal delegated grant (no organization).
 * Undefined for an ordinary first-party caller, whose family view stands.
 */
function delegatedAssignmentOrganization(ctx: {
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
  utsVerifiedScope?: string;
}): string | null | undefined {
  const signed = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
  const delegated =
    signed !== undefined ||
    ctx.utsPersonalScopeOnly === true ||
    ctx.utsVerifiedScope === KILO_API_MCP_CALL_SCOPE;
  return delegated ? (signed ?? null) : undefined;
}

/**
 * A delegated caller may only move an assignment its own tenant owns: the
 * stored assignment's organization decides beside the destination.
 */
async function assertExistingAssignmentTenant(
  ctx: Parameters<typeof assertSignedOrganizationTarget>[0] & {
    utsPersonalScopeOnly?: true;
    utsVerifiedScope?: string;
  },
  githubInstallationId: string,
  repositoryId: number
): Promise<{ organizationId: string; exists: boolean } | undefined> {
  const scope = delegatedAssignmentOrganization(ctx);
  if (scope === undefined) return undefined;
  if (scope === null) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
  const assignments = await listGitHubReviewRepositoryAssignments(githubInstallationId);
  const existing = assignments.find(assignment => assignment.repository_id === repositoryId);
  if (existing === undefined) return { organizationId: scope, exists: false };
  assertSignedOrganizationTarget(ctx, existing.organization_id);
  if (existing.organization_id !== scope) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
  return { organizationId: scope, exists: true };
}

export const githubAppsRouter = createTRPCRouter({
  disconnectConnection: baseProcedure
    .input(z.object({ organizationId: z.string().uuid(), integrationId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const owner = await resolveAuthorizedOwner(
        ctx,
        input.organizationId,
        ORGANIZATION_MANAGE_ROLES
      );
      await disconnectGitHubInstallation(owner, input.integrationId);
      return { success: true };
    }),
  getConnectionAttempt: baseProcedure
    .input(z.object({ attemptId: z.string().uuid(), organizationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      await resolveAuthorizedOwner(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      const attempt = await getGitHubConnectionAttempt(input.attemptId, ctx.user.id);
      if (!attempt || attempt.ownerType !== 'org' || attempt.ownerId !== input.organizationId)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'GitHub connection attempt not found' });
      return attempt;
    }),
  beginConnection: baseProcedure
    .input(z.object({ organizationId: z.string().uuid(), returnTo: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      // OAuth connections never take a staff or support grant, and the
      // credential's signed organization and its live SSO policy decide before
      // the attempt is created.
      assertSignedOrganizationTarget(ctx, input.organizationId);
      await assertOrganizationSso(ctx, input.organizationId);
      await ensureMemberOrganizationAccess(
        ctx.user,
        input.organizationId,
        ORGANIZATION_MANAGE_ROLES
      );
      const owner = resolveOwner(ctx, input.organizationId);
      const githubAppType = await getGitHubAppTypeForOrganization(owner.id);
      const attemptId = await createGitHubConnectionAttempt({
        kiloUserId: ctx.user.id,
        owner,
        githubAppType,
        returnTo: input.returnTo ?? null,
      });
      const oauth = await createGitHubConnectionOAuthState({
        attemptId,
        userId: ctx.user.id,
        stage: 'discover',
      });
      const credentials = await getGitHubAppCredentials(githubAppType);
      if (!credentials.clientId)
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'GitHub App is not configured',
        });
      const url = new URL('https://github.com/login/oauth/authorize');
      url.searchParams.set('client_id', credentials.clientId);
      url.searchParams.set(
        'redirect_uri',
        new URL('/api/integrations/github/connection/callback', APP_URL).toString()
      );
      url.searchParams.set('state', oauth.state);
      url.searchParams.set('code_challenge', oauth.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return { authorizationUrl: url.toString() };
    }),
  selectConnectionInstallation: baseProcedure
    .input(z.object({ attemptId: z.string().uuid(), installationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const existing = await getGitHubConnectionAttempt(input.attemptId, ctx.user.id);
      if (existing?.ownerType === 'org') {
        assertSignedOrganizationTarget(ctx, existing.ownerId);
        await assertOrganizationSso(ctx, existing.ownerId);
        await ensureOrganizationAccess(ctx, existing.ownerId, ORGANIZATION_MANAGE_ROLES);
      } else {
        assertSignedOrganizationScope(ctx, undefined);
      }
      const attempt = await selectGitHubConnectionInstallation({ ...input, userId: ctx.user.id });
      if (!attempt)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'GitHub connection selection is no longer valid',
        });
      const oauth = await createGitHubConnectionOAuthState({
        attemptId: attempt.id,
        userId: ctx.user.id,
        stage: 'confirm',
      });
      const credentials = await getGitHubAppCredentials(attempt.github_app_type);
      if (!credentials.clientId)
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'GitHub App is not configured',
        });
      const url = new URL('https://github.com/login/oauth/authorize');
      url.searchParams.set('client_id', credentials.clientId);
      url.searchParams.set(
        'redirect_uri',
        new URL('/api/integrations/github/connection/callback', APP_URL).toString()
      );
      url.searchParams.set('state', oauth.state);
      url.searchParams.set('code_challenge', oauth.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return { authorizationUrl: url.toString() };
    }),
  // Display contract shared by personal and organization integration pickers.
  listIntegrations: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(optionalOrgInput)
    .query(async ({ ctx, input }) => {
      if (input?.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = resolveOwner(ctx, input?.organizationId);
      const integrations = await githubAppsService.listIntegrations(owner);
      const nativelyUninstallable =
        await githubAppsService.listNativelyUninstallableIds(integrations);
      return integrations.map(integration => ({
        id: integration.id,
        platform: integration.platform,
        integration_status: integration.integration_status,
        platform_account_id: integration.platform_account_id,
        platform_account_login: integration.platform_account_login,
        repository_access: integration.repository_access,
        repositories: integration.repositories,
        repositories_synced_at: integration.repositories_synced_at,
        suspended_at: integration.suspended_at,
        installed_at: integration.installed_at,
        created_at: integration.created_at,
        updated_at: integration.updated_at,
        // Whether `uninstallApp` would accept this connection: the app shows the
        // native Disconnect only when it would.
        canUninstallNatively: nativelyUninstallable.has(integration.id),
      }));
    }),

  listOrganizationInstallations: baseProcedure
    .input(z.object({ organizationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const role = await ensureOrganizationAccess(ctx, input.organizationId);
      const [[organizationRow], integrations] = await Promise.all([
        db
          .select({ name: organizations.name, settings: organizations.settings })
          .from(organizations)
          .where(eq(organizations.id, input.organizationId))
          .limit(1),
        githubAppsService.listIntegrations({
          type: 'org',
          id: input.organizationId,
        }),
      ]);
      const organization = {
        name: organizationRow?.name ?? 'Organization',
        githubAppType: organizationRow?.settings?.github_app_type === 'lite' ? 'lite' : 'standard',
        githubEgressEnabled: organizationRow?.settings?.github_egress_enabled ?? false,
      } as const;
      // A locally disconnected connection has already relinquished its slot:
      // it must not keep counting toward "this org already has an
      // installation" cardinality checks, or the org would be unable to add
      // or connect anything else after disconnecting.
      const activeIntegrationCount = integrations.filter(
        integration => !integration.github_disconnected_at
      ).length;
      const primaryId = integrations.find(isPlatformIntegrationHealthy)?.id ?? null;
      const canManageModel = canManageOrganization(role);
      const canManageConnections = canManageOrganization(role);
      const sharingApproved = canOrganizationCreateSharedGitHubConnection(input.organizationId);
      const multipleInstallationsApproved =
        activeIntegrationCount === 0 ||
        canOrganizationUseMultipleGitHubInstallations(input.organizationId);
      const existingConnectionAdmission = !canManageConnections
        ? { allowed: false as const, reason: 'not_authorized' as const }
        : !sharingApproved
          ? { allowed: false as const, reason: 'sharing_not_approved' as const }
          : !multipleInstallationsApproved
            ? { allowed: false as const, reason: 'multiple_installations_not_approved' as const }
            : { allowed: true as const, reason: null };

      const canManageReviewAssignments = canManageOrganization(role);
      const reviewAssignmentInstallationIds = canManageReviewAssignments
        ? [
            ...new Set(
              integrations.flatMap(integration => {
                const repositories =
                  requireNumericPlatformRepositories(integration.repositories) ?? [];
                return integration.github_connection_role === 'workflow' &&
                  !integration.github_disconnected_at &&
                  isPlatformIntegrationHealthy(integration) &&
                  integration.github_installation_id &&
                  repositories.length > 0
                  ? [integration.github_installation_id]
                  : [];
              })
            ),
          ]
        : [];
      let reviewAssignmentOrganizations: Array<{
        id: string;
        name: string;
        isInstallationOwner: boolean;
      }> = [];
      const reviewAssignmentsByInstallationId = new Map<
        string,
        Array<{ repositoryId: number; organizationId: string }>
      >();
      if (reviewAssignmentInstallationIds.length > 0) {
        const family = await getGitHubReviewOrganizationFamily(input.organizationId);
        if (family) {
          const delegatedOrganization = delegatedAssignmentOrganization(ctx);
          const visibleOrganizationIds =
            delegatedOrganization === undefined
              ? family.organizationIds
              : family.organizationIds.filter(
                  organizationId => organizationId === delegatedOrganization
                );
          if (visibleOrganizationIds.length > 0) {
            const [familyOrganizations, assignments] = await Promise.all([
              db
                .select({ id: organizations.id, name: organizations.name })
                .from(organizations)
                .where(inArray(organizations.id, [...visibleOrganizationIds])),
              listGitHubReviewRepositoryAssignmentsForInstallations(
                reviewAssignmentInstallationIds
              ),
            ]);
            const organizationById = new Map(
              familyOrganizations.map(organization => [organization.id, organization])
            );
            reviewAssignmentOrganizations = visibleOrganizationIds.flatMap(organizationId => {
              const organization = organizationById.get(organizationId);
              return organization
                ? [
                    {
                      ...organization,
                      isInstallationOwner: organizationId === input.organizationId,
                    },
                  ]
                : [];
            });
            for (const assignment of assignments) {
              if (
                delegatedOrganization !== undefined &&
                assignment.organization_id !== delegatedOrganization
              ) {
                continue;
              }
              const installationAssignments =
                reviewAssignmentsByInstallationId.get(assignment.github_installation_id) ?? [];
              installationAssignments.push({
                repositoryId: assignment.repository_id,
                organizationId: assignment.organization_id,
              });
              reviewAssignmentsByInstallationId.set(
                assignment.github_installation_id,
                installationAssignments
              );
            }
          }
        }
      }

      return {
        organization,
        connectionManagementEnabled: true,
        canConnectExisting: existingConnectionAdmission.allowed,
        existingConnectionAdmission,
        canAdd: canManageOrganization(role) && multipleInstallationsApproved,
        reviewAssignmentOrganizations,
        installations: await Promise.all(
          integrations.map(async integration => {
            const repositories = requireNumericPlatformRepositories(integration.repositories) ?? [];
            const status:
              | 'connected'
              | 'disconnected'
              | 'pending'
              | 'suspended'
              | 'needs_attention' = integration.github_disconnected_at
              ? 'disconnected'
              : isPlatformIntegrationHealthy(integration)
                ? 'connected'
                : integration.integration_status === 'pending'
                  ? 'pending'
                  : integration.suspended_at || integration.integration_status === 'suspended'
                    ? 'suspended'
                    : 'needs_attention';
            const canCancel =
              status === 'pending' &&
              (role === 'owner' ||
                role === 'admin' ||
                integration.kilo_requester_user_id === ctx.user.id);

            const metadata = integration.metadata as Record<string, unknown> | null;
            const hasConnectionRole =
              integration.github_connection_role === 'workflow' ||
              integration.github_connection_role === 'agent_only';

            return {
              id: integration.id,
              accountLogin: integration.platform_account_login,
              installationId: integration.platform_installation_id,
              githubInstallationId: integration.github_installation_id,
              status,
              connectionRole: integration.github_connection_role,
              repositorySelection: integration.repository_access,
              repositories,
              isPrimary: integration.id === primaryId,
              canRefresh:
                hasConnectionRole && (status === 'connected' || status === 'needs_attention'),
              canDisconnect:
                canManageConnections && status !== 'disconnected' && status !== 'pending',
              canUninstall:
                (role === 'owner' || role === 'admin') &&
                (await canUninstallGitHubInstallation(integration)),

              canCancel,
              modelSlug: (metadata?.model_slug as string) || null,
              canManageModel,
              canManageReviewAssignments,
              reviewAssignments: integration.github_installation_id
                ? (reviewAssignmentsByInstallationId.get(integration.github_installation_id) ?? [])
                : [],
            };
          })
        ),
      };
    }),

  getUserAuthorization: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .query(({ ctx }) => getGitHubUserAuthorizationStatus(ctx.user.id)),

  connectUserAuthorization: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .mutation(async ({ ctx }) => {
      const authorization = await getGitHubUserAuthorizationStatus(ctx.user.id);
      // A live connection that never bound a `git-forge` grant (a connection that predates the
      // cutover) cannot mint a token, so re-authorizing it is the repair: the consent flow runs
      // again and the callback binds the new grant to the same identity. Replacing it with
      // another account still requires a disconnect first.
      if (authorization.connected && authorization.grantBound) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Disconnect your current GitHub identity before connecting another account',
        });
      }
      const credentials = await getGitHubAppCredentials('standard');
      if (!credentials.clientId) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'GitHub App is not configured',
        });
      }
      const { state, codeChallenge } = await createGitHubUserAuthorizationState(ctx.user.id, {
        authorizationId: authorization.authorizationId,
        credentialVersion: authorization.credentialVersion,
      });
      const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
      authorizeUrl.searchParams.set('client_id', credentials.clientId);
      authorizeUrl.searchParams.set(
        'redirect_uri',
        new URL('/api/integrations/github/user-connect/callback', APP_URL).toString()
      );
      authorizeUrl.searchParams.set('state', state);
      authorizeUrl.searchParams.set('code_challenge', codeChallenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
      return { authorizationUrl: authorizeUrl.toString() };
    }),

  disconnectUserAuthorization: baseProcedure
    .input(GitHubIdentityPreconditionSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        await disconnectGitHubUserAuthorization(ctx.user.id, input, ctx);
      } catch (error) {
        if (error instanceof GitHubIdentityConflictError)
          throw new TRPCError({ code: 'CONFLICT', message: 'connection_conflict' });
        throw error;
      }
      return { success: true };
    }),

  generateUserSigningKey: baseProcedure
    .input(GenerateUserSigningKeyInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await generateGitHubUserSigningKey(ctx.user.id, input);
      } catch (error) {
        throw signingKeyTRPCError(error);
      }
    }),

  removeUserSigningKey: baseProcedure
    .input(RemoveUserSigningKeyInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await removeGitHubUserSigningKey(ctx.user.id, input);
      } catch (error) {
        throw signingKeyTRPCError(error);
      }
    }),

  provideUserToken: baseProcedure
    .use(async ({ next }) => {
      const result = await next();
      if (!result.ok && result.error.cause instanceof z.ZodError) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'invalid_github_token_request' });
      }
      return result;
    })
    .input(ProvidedGitHubTokenInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const result = await connectProvidedGitHubToken(
          ctx.user.id,
          input,
          githubForgeGrantConsent(ctx.headersList, ctx.user.id)
        );
        if (result.status !== 'connected')
          throw new TRPCError({ code: 'CONFLICT', message: result.status });
        return result;
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        const reason =
          error instanceof ProvidedGitHubTokenError ? error.reason : 'temporarily_unavailable';
        throw new TRPCError({ code: PROVIDED_TOKEN_ERROR_CODES[reason], message: reason });
      }
    }),

  getAppType: baseProcedure.input(optionalOrgInput).query(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
    }
    return getGitHubAppTypeForOrganization(input?.organizationId ?? null);
  }),

  // Mint a one-time install state token for the signed-in user.
  mintInstallState: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        returnTo: z.string().optional(),
      })
    )
    .use(async ({ ctx, input, next }) => {
      // A tenant-bound credential may not mint a personal install state: the target is either its
      // own organization or none at all.
      assertSignedOrganizationScope(ctx, input.organizationId);
      return next();
    })
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        // Its live SSO policy decides the named organization before an install state exists.
        await assertOrganizationSso(ctx, input.organizationId);
      }
      // The app shell's own start route mints through the same helper, so both
      // entry points enforce the same owner check and installation slot rule.
      const { token } = await beginGitHubAppInstall(ctx, {
        organizationId: input.organizationId,
        returnTo: input.returnTo ?? null,
      });
      return { token };
    }),

  // Get GitHub App installation status
  getInstallation: baseProcedure.input(getInstallationInput).query(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
    }
    const owner = resolveOwner(ctx, input?.organizationId);
    const integration = await githubAppsService.getInstallation(owner);

    if (!integration) {
      return {
        installed: false,
        installation: null,
      };
    }

    const metadata = integration.metadata as Record<string, unknown> | null;
    const pendingApproval = metadata?.pending_approval as Record<string, unknown> | undefined;
    const status = (pendingApproval?.status as string) || null;
    const isInstalled = isPlatformIntegrationHealthy(integration);

    const repositories = requireNumericPlatformRepositories(integration.repositories);
    const repositoryCount = repositories?.length ?? 0;
    const includeRepositoriesPreview = input?.includeRepositoriesPreview === true;

    return {
      installed: isInstalled,
      installation: {
        id: integration.id,
        installationId: integration.platform_installation_id,
        accountId: integration.platform_account_id,
        accountLogin: integration.platform_account_login,
        accountType: (integration.permissions as unknown as Record<string, unknown>)
          ?.account_type as string | undefined,
        targetType: (integration.permissions as unknown as Record<string, unknown>)?.target_type as
          | string
          | undefined,
        permissions: integration.permissions,
        events: integration.scopes,
        repositorySelection: integration.repository_access,
        repositories: includeRepositoriesPreview
          ? (repositories?.slice(0, GITHUB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT) ?? null)
          : (repositories ?? null),
        repositoryCount,
        suspendedAt: integration.suspended_at,
        suspendedBy: integration.suspended_by,
        installedAt: integration.installed_at,
        status,
        modelSlug: (metadata?.model_slug as string) || null,
      },
    };
  }),

  // Update the model for GitHub App integration
  updateModel: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        integrationId: z.string().uuid().optional(),
        modelSlug: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = await resolveAuthorizedOwner(ctx, input.organizationId);
      const result = await githubAppsService.updateModel(
        owner,
        input.modelSlug,
        input.integrationId
      );

      if (input.organizationId && result.success) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.modelUpdated',
            integration: 'github',
            model: input.modelSlug,
          },
          message: input.integrationId
            ? `Updated GitHub App installation ${input.integrationId} model to ${input.modelSlug}`
            : `Updated GitHub App integration model to ${input.modelSlug}`,
        });
      }

      return result;
    }),

  // Check if current user has a pending installation.
  // Note: This is intentionally user-scoped (ctx.user.id) even when an organizationId is
  // provided, because GitHub App installations are initiated per-user. The org access
  // check only gates visibility — the pending state itself is always user-global.
  checkUserPendingInstallation: baseProcedure
    .input(optionalOrgInput)
    .query(async ({ ctx, input }) => {
      if (input?.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const pendingInstallation = await githubAppsService.checkUserPendingInstallation(ctx.user.id);

      if (!pendingInstallation) {
        return {
          hasPending: false,
          pendingOrganizationId: null,
          pendingIntegrationId: null,
        };
      }

      return {
        hasPending: true,
        pendingOrganizationId: pendingInstallation.owned_by_organization_id,
        // Names the exact pending row this response describes, so a cancel is
        // pinned to it instead of to whichever pending row matches the owner.
        pendingIntegrationId: pendingInstallation.id,
      };
    }),

  // Uninstall GitHub App
  uninstallApp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(
      z
        .object({
          organizationId: z.string().uuid().optional(),
          integrationId: z.string().uuid().optional(),
        })
        .optional()
    )
    .mutation(async ({ ctx, input }) => {
      const owner = await resolveAuthorizedOwner(
        ctx,
        input?.organizationId,
        input?.organizationId ? ORGANIZATION_MANAGE_ROLES : undefined
      );
      if (input?.organizationId && !input.integrationId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Integration ID is required' });
      }
      const result = await githubAppsService.uninstallApp(
        owner,
        input?.integrationId,
        ctx.user.id,
        ctx.user.google_user_email,
        ctx.user.google_user_name
      );

      if (input?.organizationId) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.uninstalled', integration: 'github' },
          message: `Uninstalled Kilo GitHub App installation ${input.integrationId}`,
        });
      }

      return result;
    }),

  // List repositories accessible by an integration
  listRepositories: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        integrationId: z.string().uuid(),
        forceRefresh: z.boolean().optional().default(false),
      })
    )
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = resolveOwner(ctx, input.organizationId);
      return githubAppsService.listRepositories(owner, input.integrationId, input.forceRefresh);
    }),

  // List branches for a repository
  listBranches: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        integrationId: z.string().uuid(),
        repositoryFullName: z.string(),
      })
    )
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = resolveOwner(ctx, input.organizationId);
      try {
        return await githubAppsService.listBranches(
          owner,
          input.integrationId,
          input.repositoryFullName
        );
      } catch (error) {
        if (!isGitHubIpAllowListDenial(error)) throw error;
        logExceptInTest(
          JSON.stringify({
            event: 'github.list_branches_ip_allow_list_denied',
            reason: GITHUB_IP_ALLOW_LIST_ERROR,
          })
        );
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: GITHUB_BRANCHES_IP_ALLOW_LIST_MESSAGE,
        });
      }
    }),

  // Cancel one pending installation request, named by its integration id so a
  // user with several pending requests cancels the one the client displayed.
  cancelPendingInstallation: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        integrationId: z.string().uuid(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = input.organizationId;
      const access = organizationId ? await resolveOrganizationAccess(ctx, organizationId) : null;
      const owner = resolveOwner(ctx, organizationId);
      const integration = await getGitHubIntegrationById(owner, input.integrationId);
      if (!integration) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Pending installation not found' });
      }
      // A synthesized `owner` role from a staff admission is not a membership,
      // so only a real owner, admin or the requester cancels as an ordinary
      // caller.
      const ordinaryCanCancel =
        organizationId === undefined ||
        (access?.kind === 'member' && (access.role === 'owner' || access.role === 'admin')) ||
        integration.kilo_requester_user_id === ctx.user.id;
      if (!ordinaryCanCancel) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot cancel this request' });
      }

      // Only a caller below the ordinary owner, admin and requester rule, or a
      // staff admission that is not a real membership, writes an admin audit
      // row. Every ordinary caller runs the unchanged service call.
      let result: { success: boolean };
      if (organizationId !== undefined && (!ordinaryCanCancel || access?.kind !== 'member')) {
        const entry = {
          action: 'github_app.pending_installation.cancel' as const,
          target: organizationActionTarget(organizationId),
          message: 'Cancelled pending GitHub App installation request via staff authority',
          metadata: { integrationId: input.integrationId },
        };
        try {
          result = await githubAppsService.cancelPendingInstallation(owner, input.integrationId);
          await recordAdminAction(ctx, entry);
        } catch (error) {
          await recordAdminAction(ctx, {
            ...entry,
            outcome: 'failure',
            errorCode: adminAuditErrorCode(error),
          });
          throw error;
        }
      } else {
        result = await githubAppsService.cancelPendingInstallation(owner, input.integrationId);
      }

      if (organizationId) {
        await createAuditLog({
          organization_id: organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.cancelled', integration: 'github' },
          message: 'Cancelled pending GitHub App installation request',
        });
      }

      return result;
    }),

  // Refresh installation details from GitHub (permissions, events, repositories)
  refreshInstallation: baseProcedure
    .input(
      z
        .object({
          organizationId: z.string().uuid().optional(),
          integrationId: z.string().uuid().optional(),
        })
        .optional()
    )
    .mutation(async ({ ctx, input }) => {
      if (input?.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = resolveOwner(ctx, input?.organizationId);

      if (input?.organizationId && !input.integrationId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Integration ID is required' });
      }
      const integration = input?.integrationId
        ? await getGitHubIntegrationById(owner, input.integrationId)
        : await getIntegrationForOwner(owner, 'github');
      if (!integration || !integration.platform_installation_id) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No GitHub integration found',
        });
      }
      // `bindGitHubIntegrationToCanonicalInstallation` writes only an
      // association that has a connection role and no local disconnect, and
      // throws when it matches no row. The read above applies neither
      // condition, so a page that was loaded before a disconnect, or a legacy
      // row that no writer completed, would otherwise fail there with an
      // opaque error after a needless GitHub request and lifecycle write.
      // Answer the recoverable state here; the bind keeps reporting genuine
      // invariant violations.
      const disconnected = integration.github_disconnected_at != null;
      const connectionRole = integration.github_connection_role;
      if (disconnected || (connectionRole !== 'workflow' && connectionRole !== 'agent_only')) {
        logExceptInTest(
          JSON.stringify({
            event: 'github.refresh_installation_inactive',
            reason: disconnected ? 'github_disconnected' : 'github_connection_role_missing',
          })
        );
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: GITHUB_REFRESH_INSTALLATION_INACTIVE_MESSAGE,
        });
      }

      const installationId = integration.platform_installation_id;
      const appType = integration.github_app_type || 'standard';

      let installationDetails;
      try {
        installationDetails = await fetchGitHubInstallationDetails(installationId, appType);
      } catch (error) {
        if (!isGitHubIpAllowListDenial(error)) throw error;
        logExceptInTest(
          JSON.stringify({
            event: 'github.refresh_installation_ip_allow_list_denied',
            reason: GITHUB_IP_ALLOW_LIST_ERROR,
          })
        );
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: GITHUB_REFRESH_INSTALLATION_IP_ALLOW_LIST_MESSAGE,
        });
      }
      if (!installationDetails.account.id || !installationDetails.account.login) {
        throw new TRPCError({
          code: 'BAD_GATEWAY',
          message: 'GitHub installation account identity unavailable',
        });
      }

      await observeGitHubInstallationLifecycle({
        installationId,
        appType,
        state: 'active',
        accountId: installationDetails.account.id.toString(),
        accountLogin: installationDetails.account.login,
        accountType: installationDetails.account.type === 'Organization' ? 'Organization' : 'User',
        permissions: installationDetails.permissions,
        scopes: installationDetails.events,
        repositoryAccess: installationDetails.repository_selection,
      });
      await bindGitHubIntegrationToCanonicalInstallation({
        integrationId: integration.id,
        installationId,
        appType,
      });
      // Keep this association's own cached account/permissions/scopes fields
      // fresh too: `githubAppsService.getInstallation`/`listIntegrations` read
      // them straight off `platform_integrations`, not the canonical row.
      await syncIntegrationInstallationDetails(integration.id, {
        platformAccountId: installationDetails.account.id.toString(),
        platformAccountLogin: installationDetails.account.login,
        permissions: installationDetails.permissions,
        scopes: installationDetails.events,
        repositoryAccess: installationDetails.repository_selection,
        installedAt: installationDetails.created_at,
      });
      const repositories = await fetchRepositoriesWithinBudget(
        installationId,
        appType,
        integration.id
      );
      await updateRepositoriesForIntegration(integration.id, repositories);

      if (input?.organizationId) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.refreshed', integration: 'github' },
          message: `Refreshed GitHub App installation ${integration.id}`,
        });
      }

      return { success: true };
    }),

  /**
   * The installation's Code Review repository assignments. The installation
   * holder, its parent (when the holder is a sub-organization), and the
   * parent's live direct children are the assignable organizations.
   */
  listReviewRepositoryAssignments: baseProcedure
    .input(z.object({ organizationId: z.string().uuid(), integrationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { integration, holderOrganizationId, family } = await requireReviewAssignmentAuthority(
        ctx,
        input
      );
      const delegatedOrganization = delegatedAssignmentOrganization(ctx);
      const visibleOrganizationIds =
        delegatedOrganization === undefined
          ? family.organizationIds
          : family.organizationIds.filter(
              organizationId => organizationId === delegatedOrganization
            );
      const familyOrganizations = await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, [...visibleOrganizationIds]));
      const byId = new Map(
        familyOrganizations.map(organization => [organization.id, organization])
      );
      const assignments = (
        await listGitHubReviewRepositoryAssignments(integration.github_installation_id as string)
      ).filter(
        assignment =>
          delegatedOrganization === undefined ||
          assignment.organization_id === delegatedOrganization
      );
      return {
        installationId: integration.github_installation_id as string,
        holderOrganizationId,
        organizations: visibleOrganizationIds.flatMap(organizationId => {
          const organization = byId.get(organizationId);
          return organization
            ? [{ ...organization, isInstallationOwner: organizationId === holderOrganizationId }]
            : [];
        }),
        repositories: (requireNumericPlatformRepositories(integration.repositories) ?? []).map(
          repository => ({
            id: repository.id,
            name: repository.name,
            fullName: repository.full_name,
            private: repository.private,
          })
        ),
        assignments: assignments.map(assignment => ({
          repositoryId: assignment.repository_id,
          organizationId: assignment.organization_id,
        })),
      };
    }),

  assignReviewRepository: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid(),
        integrationId: z.string().uuid(),
        repositoryId: z.number().int().positive(),
        targetOrganizationId: z.string().uuid(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { integration, holderOrganizationId, family } = await requireReviewAssignmentAuthority(
        ctx,
        input
      );
      if (input.targetOrganizationId !== input.organizationId) {
        assertSignedOrganizationTarget(ctx, input.targetOrganizationId);
        await ensureOrganizationAccess(ctx, input.targetOrganizationId, ORGANIZATION_MANAGE_ROLES);
      }
      const admission = await assertExistingAssignmentTenant(
        ctx,
        integration.github_installation_id as string,
        input.repositoryId
      );
      if (!family.organizationIds.includes(input.targetOrganizationId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Repositories can only be assigned within the installation organization family',
        });
      }
      const repositories = requireNumericPlatformRepositories(integration.repositories) ?? [];
      if (
        repositories.length === 0 ||
        !repositories.some(repository => repository.id === input.repositoryId)
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Repository is not part of this GitHub installation',
        });
      }
      if (
        input.targetOrganizationId !== holderOrganizationId &&
        !(await getHealthyOrganizationLinkForInstallation(
          input.targetOrganizationId,
          integration.github_installation_id as string
        ))
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'The target organization must connect this GitHub installation before repositories can be assigned to it',
        });
      }

      const assigned = await assignGitHubReviewRepository({
        githubInstallationId: integration.github_installation_id as string,
        repositoryId: input.repositoryId,
        organizationId: input.targetOrganizationId,
        createdBy: ctx.user.id,
        ...(admission === undefined ? {} : { expectedOrganizationId: admission.organizationId }),
      });
      if (assigned === null) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Repository assignment changed; retry',
        });
      }
      await createAuditLog({
        organization_id: holderOrganizationId,
        action: 'organization.settings.change',
        actor_id: ctx.user.id,
        actor_email: ctx.user.google_user_email,
        actor_name: ctx.user.google_user_name,
        message: `Assigned GitHub repository ${input.repositoryId} to organization ${input.targetOrganizationId} for Code Review`,
      });
      return { success: true };
    }),

  unassignReviewRepository: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid(),
        integrationId: z.string().uuid(),
        repositoryId: z.number().int().positive(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { integration, holderOrganizationId } = await requireReviewAssignmentAuthority(
        ctx,
        input
      );
      const admission = await assertExistingAssignmentTenant(
        ctx,
        integration.github_installation_id as string,
        input.repositoryId
      );
      if (admission?.exists === false) return { success: true };
      const removed = await unassignGitHubReviewRepository(
        integration.github_installation_id as string,
        input.repositoryId,
        admission?.organizationId
      );
      if (!removed && admission?.exists) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Repository assignment changed; retry' });
      }
      if (removed) {
        await createAuditLog({
          organization_id: holderOrganizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          message: `Removed the Code Review organization assignment for GitHub repository ${input.repositoryId}`,
        });
      }
      return { success: true };
    }),

  // Dev-only: Add an existing GitHub installation manually
  devAddInstallation: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        installationId: z.string().min(1),
        accountLogin: z.string().min(1),
        appType: z.enum(['standard', 'lite']).optional().default('standard'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (process.env.NODE_ENV !== 'development') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This endpoint is only available in development mode',
        });
      }

      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_MANAGE_ROLES);
      }

      const appType = input.appType;
      const installationDetails = await fetchGitHubInstallationDetails(
        input.installationId,
        appType
      );

      const owner = resolveOwner(ctx, input.organizationId);

      // Intentionally omits kiloUserId/githubUserId: this dev-only E2E
      // seeding shortcut never performs a live GitHub OAuth exchange, so
      // there is no verified GitHub identity to record as authorization
      // provenance. It is gated to NODE_ENV === 'development' above and can
      // never run in production, so leaving provenance null here does not
      // affect production data.
      const devUpsertResult = await upsertPlatformIntegrationForOwner(owner, {
        platform: 'github',
        integrationType: 'app',
        platformInstallationId: input.installationId,
        platformAccountId: installationDetails.account.id.toString(),
        platformAccountLogin: input.accountLogin,
        permissions: installationDetails.permissions,
        scopes: installationDetails.events,
        repositoryAccess: installationDetails.repository_selection,
        installedAt: installationDetails.created_at,
        githubAppType: appType,
      });

      if (!devUpsertResult.ok) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This GitHub installation is already claimed by another account.',
        });
      }

      const integration = await findIntegrationByInstallationId(
        'github',
        input.installationId,
        appType
      );
      const belongsToOwner =
        integration &&
        ((owner.type === 'org' && integration.owned_by_organization_id === owner.id) ||
          (owner.type === 'user' && integration.owned_by_user_id === owner.id));
      if (integration && belongsToOwner) {
        const repositories = await fetchRepositoriesWithinBudget(
          input.installationId,
          appType,
          integration.id
        );
        await updateRepositoriesForIntegration(integration.id, repositories);
      }

      return { success: true };
    }),

  // Dev-only: seed the user's `user_github_app_tokens` row with a FAKE token
  // so the E2E suite can hit the local mock GitHub without a real OAuth
  // round-trip. Encryption uses the same public-key envelope the real
  // `exchangeAndStoreGitHubUserAuthorization` path uses, so the seeded row is
  // decryptable by the production token client.
  devSeedUserGithubToken: baseProcedure
    .input(
      z.object({
        token: z.string().min(1),
        githubLogin: z.string().min(1),
        githubUserId: z.string().min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (process.env.NODE_ENV !== 'development') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This endpoint is only available in development mode',
        });
      }
      const result = await seedUserGithubToken({
        kiloUserId: ctx.user.id,
        token: input.token,
        githubLogin: input.githubLogin,
        githubUserId: input.githubUserId,
      });
      return { success: result.upserted, githubLogin: result.githubLogin };
    }),
});
