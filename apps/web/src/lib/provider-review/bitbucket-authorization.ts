/**
 * Server-derived Bitbucket Cloud credentials for the PR review layer.
 *
 * Bitbucket Cloud exists in an organization context only — there is no
 * personal Bitbucket integration. A caller supplies an owner, a workspace
 * slug, and a repository slug; the workspace identity (UUID + slug), the
 * repository identity (UUID + full name), and the workspace access token are
 * resolved here and only here. The workspace access token never leaves the
 * web process in plaintext form: it is brokered from the git-token-service,
 * which holds the private credential key, so a caller can never re-target the
 * layer at another workspace by pasting an identity.
 */
import 'server-only';

import { z } from 'zod';
import { and, eq, exists, isNull } from 'drizzle-orm';
import { organization_memberships, platform_integrations } from '@kilocode/db/schema';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { BitbucketWorkspaceAccessTokenMetadataSchema } from '@/lib/integrations/platforms/bitbucket/metadata';
import {
  hasForgeGrantMetadataKey,
  isUnenrolledGitForgeFallbackEnabled,
  logUnenrolledGitForgeFallback,
  mintGitForgeToken,
} from '@/lib/integrations/platforms/git-forge-grants';
import { TRPCError } from '@trpc/server';
import {
  isNetworkFailure,
  ProviderApiStatusError,
  ProviderReviewError,
  type ProviderReviewErrorKind,
} from '@kilocode/app-shared/provider-review';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { toUnenrolledGitTokenPath } from '@kilocode/worker-utils/git-token-assertion';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '@/lib/integrations/platforms/git-token-service-auth';
import {
  loadBitbucketWorkspaceAuthorizationSnapshot,
  type BitbucketWorkspaceAccessTokenRepositoryListResult,
  type BitbucketWorkspaceAuthorizationSnapshot,
  type BitbucketWorkspaceGrantSnapshotRow,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * The account that owns the review context. Bitbucket Cloud is supported in
 * organization context only, so a user owner is refused with a clear
 * not-found error that names the organization requirement.
 */
export type BitbucketReviewOwner =
  | { type: 'user'; userId: string }
  | { type: 'organization'; organizationId: string; userId: string };

/**
 * The explicit org-only unavailable state, shared by every refusal site (this
 * layer, the branch listing, and the routers) so the copy never drifts.
 */
export const BITBUCKET_ORGANIZATION_ONLY_MESSAGE =
  'Bitbucket pull requests are available in an organization context only. Switch to an organization with a connected Bitbucket workspace.';

/**
 * The stale-head reason, declared beside the status classification that
 * produces it: a provider 409 (the refs moved while merging) and the write
 * layer's own head fence both answer with this exact copy, so a locally
 * detected moved head and a provider-detected one read identically.
 */
export const BITBUCKET_STALE_HEAD_REASON =
  'The pull request changed since it was loaded. Reload the pull request and try again.';

export type BitbucketReviewErrorKind = ProviderReviewErrorKind;

/**
 * A classified provider failure. `retryable` is true only for 5xx/network
 * outcomes. The message is fixed copy and never embeds a token or a
 * workspace identity, so every output of this layer is safe to show or log.
 */
export class BitbucketReviewError extends ProviderReviewError {
  constructor(kind: ProviderReviewErrorKind, message: string) {
    super(kind, message);
    this.name = 'BitbucketReviewError';
  }
}

/** An HTTP failure raised by this layer's own Bitbucket JSON requests. */
export class BitbucketApiStatusError extends ProviderApiStatusError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = 'BitbucketApiStatusError';
  }
}

/**
 * Bitbucket status → kind: 404 not_found, 401 reconnect, 403 forbidden, 409
 * stale head, 400/405/422 bad request, 5xx/429 retryable.
 *
 * A 401 is the released workspace token being refused, so the remedy is a
 * reconnect; 403 is a real refusal of the workspace's access to this pull
 * request.
 */
export function classifyBitbucketStatus(status: number): BitbucketReviewError {
  if (status === 404) {
    return new BitbucketReviewError(
      'not_found',
      'The Bitbucket pull request or repository was not found, or you do not have access to it.'
    );
  }
  if (status === 401) {
    return new BitbucketReviewError(
      'reconnect',
      'Your Bitbucket connection is no longer valid. Reconnect Bitbucket and try again.'
    );
  }
  if (status === 403) {
    return new BitbucketReviewError(
      'forbidden',
      'Your Bitbucket workspace access does not allow this action on this pull request.'
    );
  }
  if (status === 409) {
    return new BitbucketReviewError('stale_head', BITBUCKET_STALE_HEAD_REASON);
  }
  if (status === 400 || status === 405 || status === 422) {
    return new BitbucketReviewError('bad_request', 'Bitbucket rejected this request.');
  }
  if (status === 429 || status >= 500) {
    return new BitbucketReviewError(
      'retryable',
      'Bitbucket is temporarily unavailable. Try again.'
    );
  }
  return new BitbucketReviewError('retryable', 'Bitbucket returned an unexpected error.');
}

function classifyTrpcError(code: TRPCError['code']): BitbucketReviewError {
  switch (code) {
    case 'NOT_FOUND':
      return new BitbucketReviewError('not_found', 'Bitbucket integration not found.');
    case 'UNAUTHORIZED':
      // The workspace credential was refused: the connection must be
      // re-established. The member's organization access is intact.
      return new BitbucketReviewError(
        'reconnect',
        'Your Bitbucket connection is no longer valid. Reconnect Bitbucket and try again.'
      );
    case 'SERVICE_UNAVAILABLE':
      return new BitbucketReviewError(
        'retryable',
        'Bitbucket credentials are temporarily unavailable.'
      );
    default:
      return new BitbucketReviewError('retryable', 'Could not resolve your Bitbucket credentials.');
  }
}

/**
 * Map one provider failure onto the mobile error states. The fixed-copy
 * contract matches gitlab-authorization: only the status code survives from a
 * provider failure, so no response body — and no token — can leak into the
 * classified message.
 */
export function classifyBitbucketError(error: unknown): BitbucketReviewError {
  if (error instanceof BitbucketReviewError) return error;
  if (error instanceof TRPCError) {
    return classifyTrpcError(error.code);
  }
  if (error instanceof BitbucketApiStatusError) {
    return classifyBitbucketStatus(error.status);
  }
  if (error instanceof Error) {
    const status = error.message.match(/:\s*(\d{3})\b/);
    if (status?.[1]) {
      return classifyBitbucketStatus(Number(status[1]));
    }
    if (isNetworkFailure(error)) {
      return new BitbucketReviewError('retryable', 'Could not reach Bitbucket. Please try again.');
    }
  }
  logExceptInTest('[bitbucket-authorization] Unclassified Bitbucket failure:', error);
  return new BitbucketReviewError('retryable', 'Bitbucket returned an unexpected error.');
}

/** The connected workspace identity of the organization integration. */
export type BitbucketWorkspace = { uuid: string; slug: string };

export type BitbucketRepositoryIdentity = {
  /** The provider repository UUID from the integration's repository cache. */
  uuid: string;
  slug: string;
  fullName: string;
};

/** The credentials and canonical workspace identity one workspace request may use. */
export type BitbucketWorkspaceAccess = {
  accessToken: string;
  workspace: BitbucketWorkspace;
  owner: BitbucketReviewOwner;
};

/**
 * Workspace access plus the repositories the integration is configured for:
 * its cached repository set, resolved before the token is released. A
 * workspace-wide read scopes its provider requests to exactly this set.
 */
export type BitbucketWorkspaceRepositoryAccess = BitbucketWorkspaceAccess & {
  repositories: BitbucketRepositoryIdentity[];
};

/** The credentials and resolved repository identity one repository request may use. */
export type BitbucketRepositoryAccess = BitbucketWorkspaceAccess & {
  repository: BitbucketRepositoryIdentity;
};

/**
 * The audience the review layer mints its internal service token for when it
 * asks the git-token-service to release the workspace access token. The
 * git-token-service holds the private credential key — the web process stores
 * the token only as a public-key envelope — so the release endpoint is the
 * only path that can hand a usable Bitbucket token to this layer. The
 * endpoint (POST {GIT_TOKEN_SERVICE_API_URL}/internal/bitbucket/workspace-access-token)
 * mirrors the GitLab credential broker: it verifies this operation-specific
 * audience, re-resolves the integration for the org, decrypts the credential,
 * and re-checks the workspace identity before answering. The audience string
 * lives in @kilocode/worker-utils/internal-service-token-audiences next to the
 * endpoint so both sides import one constant.
 */
export { BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE };

const BITBUCKET_WORKSPACE_ACCESS_TOKEN_RELEASE_PATH = '/internal/bitbucket/workspace-access-token';
const BITBUCKET_WORKSPACE_ACCESS_TOKEN_RESPONSE_MAX_BYTES = 16_384;
const BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUEST_TIMEOUT_MS = 30_000;

type BitbucketWorkspaceGrant =
  | { kind: 'bound'; grantId: string; subjectUserId: string }
  | { kind: 'unenrolled' }
  | { kind: 'refused' };

function resolveWorkspaceGrantFromRow(
  row: BitbucketWorkspaceGrantSnapshotRow | null
): BitbucketWorkspaceGrant {
  if (!row || !row.integrationEligible || !row.parsedMetadata) return { kind: 'refused' };
  const hasGrantId = hasForgeGrantMetadataKey(row.metadata, 'workflowGrantId');
  const hasSubject = hasForgeGrantMetadataKey(row.metadata, 'workflowGrantSubjectId');
  if (!hasGrantId && !hasSubject) {
    if (!isUnenrolledGitForgeFallbackEnabled()) return { kind: 'refused' };
    return { kind: 'unenrolled' };
  }
  // A partial binding — a subject or a null tombstone without a grant — is never unenrolled.
  if (!hasGrantId || row.parsedMetadata.workflowGrantId === undefined) {
    return { kind: 'refused' };
  }
  // The grant is the organization's consent, not the connector's: any active member releases
  // the token as the recorded subject, exactly as the token service verifies. Fail closed for a
  // caller outside the organization before minting anything.
  if (row.member !== true) return { kind: 'refused' };
  const subjectUserId = row.parsedMetadata.workflowGrantSubjectId ?? row.createdByUserId;
  if (!subjectUserId) return { kind: 'refused' };
  return { kind: 'bound', grantId: row.parsedMetadata.workflowGrantId, subjectUserId };
}

/**
 * The grant state of the exact live workspace integration. The caller cannot select a different
 * grant subject or use consent from another workspace.
 *
 * A metadata object without the `workflowGrantId` key never carried a binding: the connection
 * never enrolled, so the caller (any member of the owning organization) may keep the pre-enrolment
 * STS + Ed25519 assertion. A present key — malformed or mismatched, including a subject that is
 * neither the connector nor the recorded consent subject — is refused.
 *
 * A bound grant is one organization consent, as GitLab's is: any active member of the owning
 * organization releases the workspace token as the grant's recorded subject, which is what the
 * token service verifies. A caller outside the organization is refused before any mint.
 */
async function resolveWorkspaceGrant(input: {
  userId: string;
  organizationId: string;
  integrationId: string;
  expectedWorkspace: BitbucketWorkspace;
}): Promise<BitbucketWorkspaceGrant> {
  const membership = exists(
    db
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, input.organizationId),
          eq(organization_memberships.kilo_user_id, input.userId)
        )
      )
  );
  const [row] = await db
    .select({
      metadata: platform_integrations.metadata,
      createdByUserId: platform_integrations.created_by_user_id,
      member: membership,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.platform_account_id, input.expectedWorkspace.uuid),
        eq(platform_integrations.platform_account_login, input.expectedWorkspace.slug),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        )
      )
    )
    .limit(1);
  if (!row) return { kind: 'refused' };
  const parsed = BitbucketWorkspaceAccessTokenMetadataSchema.safeParse(row.metadata);
  return resolveWorkspaceGrantFromRow({
    metadata: row.metadata,
    parsedMetadata: parsed.success ? parsed.data : null,
    createdByUserId: row.createdByUserId,
    member: row.member === true,
    integrationEligible: true,
  });
}

const BitbucketWorkspaceAccessTokenReleaseResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      token: z.string().min(1).max(8_192),
      workspace: z.object({ uuid: z.string().min(1), slug: z.string().min(1) }).strict(),
    })
    .strict(),
  z.object({ status: z.literal('invalid_request') }).strict(),
  z.object({ status: z.literal('not_connected') }).strict(),
  z.object({ status: z.literal('reconnect_required') }).strict(),
  z.object({ status: z.literal('temporarily_unavailable') }).strict(),
]);

export type BitbucketWorkspaceAccessTokenReleaseResult = z.infer<
  typeof BitbucketWorkspaceAccessTokenReleaseResultSchema
>;

/**
 * Read the release response with a hard byte cap. The `Content-Length` guard
 * only runs when the header is present, so a chunked response — or one whose
 * header understates its body — would otherwise buffer the whole body before
 * the size check, leaving the cap unenforced. The body is streamed with the
 * cap counted per chunk and the reader cancelled on breach, the same bounded
 * read the Bitbucket transport and the git-token-service request reader use.
 */
async function readBoundedReleaseJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('invalid_response');
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (
    contentLength &&
    (!/^[0-9]+$/.test(contentLength) ||
      Number(contentLength) > BITBUCKET_WORKSPACE_ACCESS_TOKEN_RESPONSE_MAX_BYTES)
  ) {
    throw new Error('invalid_response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('invalid_response');
      totalBytes += value.byteLength;
      if (totalBytes > BITBUCKET_WORKSPACE_ACCESS_TOKEN_RESPONSE_MAX_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The read remains rejected when cancellation itself fails.
        }
        throw new Error('invalid_response');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged));
}

/**
 * Ask the git-token-service to release the workspace access token of the
 * organization integration. The service re-verifies the workspace identity
 * against its own database before releasing, so a stale integration id can
 * never release another workspace's token. Every transport or schema failure
 * degrades to `temporarily_unavailable` — the client never throws past this
 * union.
 */
async function releaseBitbucketWorkspaceAccessToken(input: {
  userId: string;
  organizationId: string;
  integrationId: string;
  expectedWorkspace: BitbucketWorkspace;
  grant: BitbucketWorkspaceGrant;
}): Promise<BitbucketWorkspaceAccessTokenReleaseResult> {
  if (!GIT_TOKEN_SERVICE_API_URL) return { status: 'temporarily_unavailable' };
  // A refused grant state ends the release without falling back. A connection that never
  // enrolled keeps the Web STS caller token plus the Ed25519 web user assertion.
  if (input.grant.kind === 'refused') return { status: 'reconnect_required' };

  const body = JSON.stringify({
    integrationId: input.integrationId,
    workspaceUuid: input.expectedWorkspace.uuid,
    workspaceSlug: input.expectedWorkspace.slug,
  });

  let response: Response;
  let unenrolledFallback = false;
  try {
    if (input.grant.kind === 'unenrolled') {
      logUnenrolledGitForgeFallback({
        platform: 'bitbucket_workspace',
        resourceId: input.integrationId,
      });
    }
    // The receiver verifies the workflow subject (or the connector) and its active membership,
    // so both the mint and the caller token name the grant's recorded subject.
    const releaseUserId = input.grant.kind === 'bound' ? input.grant.subjectUserId : input.userId;
    let utsBearer: string | undefined;
    if (input.grant.kind === 'bound') {
      const minted = await mintGitForgeToken({
        grantId: input.grant.grantId,
        scope: BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
        userId: input.grant.subjectUserId,
        org: input.organizationId,
        destination: GIT_TOKEN_SERVICE_API_URL,
      });
      if (minted.kind === 'refused') return { status: 'reconnect_required' };
      if (minted.kind !== 'ok') return { status: 'temporarily_unavailable' };
      utsBearer = minted.token;
    } else {
      unenrolledFallback = true;
    }
    const { headers } = await gitTokenServiceAuth(
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_RELEASE_PATH,
      releaseUserId,
      input.organizationId,
      body,
      utsBearer,
      { unenrolledFallback }
    );
    response = await fetch(
      `${GIT_TOKEN_SERVICE_API_URL}${
        unenrolledFallback
          ? toUnenrolledGitTokenPath(BITBUCKET_WORKSPACE_ACCESS_TOKEN_RELEASE_PATH)
          : BITBUCKET_WORKSPACE_ACCESS_TOKEN_RELEASE_PATH
      }`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...headers,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUEST_TIMEOUT_MS),
      }
    );
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  if (!response.ok || response.redirected) return { status: 'temporarily_unavailable' };

  try {
    const parsed = BitbucketWorkspaceAccessTokenReleaseResultSchema.safeParse(
      await readBoundedReleaseJson(response)
    );
    if (!parsed.success) return { status: 'temporarily_unavailable' };
    // A released token is only usable for the workspace it was requested
    // for: refuse a workspace identity that does not match the integration.
    if (parsed.data.status === 'available') {
      const released = parsed.data;
      if (
        released.workspace.uuid !== input.expectedWorkspace.uuid ||
        released.workspace.slug !== input.expectedWorkspace.slug
      ) {
        return { status: 'reconnect_required' };
      }
    }
    return parsed.data;
  } catch {
    return { status: 'temporarily_unavailable' };
  }
}

export async function fetchBitbucketWorkspaceAccessToken(input: {
  userId: string;
  organizationId: string;
  integrationId: string;
  expectedWorkspace: BitbucketWorkspace;
}): Promise<BitbucketWorkspaceAccessTokenReleaseResult> {
  if (!GIT_TOKEN_SERVICE_API_URL) return { status: 'temporarily_unavailable' };

  let grant: BitbucketWorkspaceGrant;
  try {
    grant = await resolveWorkspaceGrant(input);
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  return releaseBitbucketWorkspaceAccessToken({ ...input, grant });
}

function releaseFailureToReviewError(status: BitbucketWorkspaceAccessTokenReleaseResult['status']) {
  switch (status) {
    case 'not_connected':
      return new BitbucketReviewError(
        'not_found',
        'No Bitbucket connection found for this organization. Connect Bitbucket first.'
      );
    case 'reconnect_required':
      return new BitbucketReviewError(
        'reconnect',
        'The Bitbucket connection is no longer active. Reconnect Bitbucket to continue.'
      );
    case 'invalid_request':
      return new BitbucketReviewError('bad_request', 'Bitbucket rejected the credential request.');
    default:
      return new BitbucketReviewError(
        'retryable',
        'Bitbucket credentials are temporarily unavailable.'
      );
  }
}

const BITBUCKET_WORKSPACE_SLUG_SCHEMA = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/);

function cleanSlugSegment(value: string): string {
  return value.trim().replace(/^\/+|\/+$/g, '');
}

type ConnectedAuthorizationSnapshot = Extract<
  BitbucketWorkspaceAuthorizationSnapshot,
  { status: 'connected' }
>;

function requireConnectedSnapshot(
  snapshot: BitbucketWorkspaceAuthorizationSnapshot
): ConnectedAuthorizationSnapshot {
  if (snapshot.status === 'not_connected') {
    throw new BitbucketReviewError(
      'not_found',
      'No Bitbucket connection found for this organization. Connect Bitbucket first.'
    );
  }
  if (snapshot.status !== 'connected' || !snapshot.workspace || !snapshot.integrationId) {
    throw new BitbucketReviewError(
      'reconnect',
      'The Bitbucket connection is no longer active. Reconnect Bitbucket to continue.'
    );
  }
  return snapshot;
}

/**
 * Read the integration's cached repository set — the repository authorization
 * boundary — mapped onto the review layer's error kinds. A set that cannot be
 * read is a classified failure, so a caller always knows which repositories
 * the integration covers.
 */
function requireAvailableRepositoryCache(
  cache: BitbucketWorkspaceAccessTokenRepositoryListResult | null
): Extract<
  BitbucketWorkspaceAccessTokenRepositoryListResult,
  { status: 'available' }
>['repositories'] {
  if (cache?.status === 'not_connected') {
    throw new BitbucketReviewError(
      'not_found',
      'No Bitbucket connection found for this organization. Connect Bitbucket first.'
    );
  }
  if (cache?.status === 'reconnect_required') {
    throw new BitbucketReviewError(
      'reconnect',
      'The Bitbucket connection is no longer active. Reconnect Bitbucket to continue.'
    );
  }
  if (cache?.status === 'invalid_request') {
    throw new BitbucketReviewError('bad_request', 'Bitbucket rejected the repository request.');
  }
  // A permanent token-scope failure: the connected integration cannot list the
  // workspace's repositories, so no retry helps. The remedy is reconnecting
  // with repository read access, not the member's permission.
  if (cache?.status === 'insufficient_permissions') {
    throw new BitbucketReviewError(
      'reconnect',
      'The Bitbucket connection is missing the repository scope. Reconnect Bitbucket with repository read access to continue.'
    );
  }
  if (cache?.status !== 'available') {
    throw new BitbucketReviewError(
      'retryable',
      'The Bitbucket repository list is temporarily unavailable. Try again.'
    );
  }
  return cache.repositories;
}

function projectRepositoryIdentity(repository: {
  id: string;
  fullName: string;
}): BitbucketRepositoryIdentity | null {
  const [workspace, slug] = repository.fullName.split('/');
  return workspace && slug ? { uuid: repository.id, slug, fullName: repository.fullName } : null;
}

/**
 * Resolve the active organization integration, read its cached repository
 * set, and release its workspace access token. The inbox has no single
 * repository to verify, so it scopes its provider reads to this returned
 * repository set instead of using authorizeRepository. The set is read before
 * the token is released, so an unreadable set yields no token.
 */
export async function authorizeWorkspace(
  owner: BitbucketReviewOwner
): Promise<BitbucketWorkspaceRepositoryAccess> {
  if (owner.type !== 'organization') {
    // Bitbucket Cloud has no personal integration: an understandable state in
    // personal context is a clear refusal, never a partial workflow.
    throw new BitbucketReviewError('not_found', BITBUCKET_ORGANIZATION_ONLY_MESSAGE);
  }
  const snapshot = requireConnectedSnapshot(
    await loadBitbucketWorkspaceAuthorizationSnapshot({
      organizationId: owner.organizationId,
      userId: owner.userId,
    })
  );
  const repositories = requireAvailableRepositoryCache(snapshot.repositories).flatMap(
    repository => {
      const identity = projectRepositoryIdentity(repository);
      return identity ? [identity] : [];
    }
  );
  const accessToken = await releaseWorkspaceAccessToken({
    owner,
    workspace: snapshot.workspace,
    integrationId: snapshot.integrationId,
    grant: resolveWorkspaceGrantFromRow(snapshot.grantRow),
  });
  return { accessToken, workspace: snapshot.workspace, owner, repositories };
}

/**
 * Verify the repository belongs to the connected workspace by matching the
 * integration's repository cache the same way the repository-cache and
 * code-review flows do (exact `workspace/repo` full name, case-insensitive).
 * A repository outside the cache is a clear not_found — the cache is the
 * authorization boundary. The workspace access token is released only after
 * the identity checks pass.
 */
export async function authorizeRepository(
  owner: BitbucketReviewOwner,
  workspaceSlug: string,
  repoSlug: string
): Promise<BitbucketRepositoryAccess> {
  const requestedWorkspace = cleanSlugSegment(workspaceSlug).toLowerCase();
  const requestedRepository = cleanSlugSegment(repoSlug).toLowerCase();
  if (
    !BITBUCKET_WORKSPACE_SLUG_SCHEMA.safeParse(requestedWorkspace).success ||
    requestedRepository.length === 0 ||
    requestedRepository.includes('/')
  ) {
    throw new BitbucketReviewError(
      'not_found',
      'The Bitbucket repository could not be found with the given identity.'
    );
  }
  if (owner.type !== 'organization') {
    throw new BitbucketReviewError('not_found', BITBUCKET_ORGANIZATION_ONLY_MESSAGE);
  }

  const snapshot = requireConnectedSnapshot(
    await loadBitbucketWorkspaceAuthorizationSnapshot({
      organizationId: owner.organizationId,
      userId: owner.userId,
      expectedWorkspaceSlug: requestedWorkspace,
    })
  );
  // A pasted identity pointing at another workspace must never read the
  // connected workspace's repositories: refuse as not-found without revealing
  // the connected workspace.
  if (requestedWorkspace !== snapshot.workspace.slug.toLowerCase()) {
    throw new BitbucketReviewError(
      'not_found',
      'This pull request is not available in your connected Bitbucket workspace.'
    );
  }

  const repositories = requireAvailableRepositoryCache(snapshot.repositories);

  const requestedFullName = `${requestedWorkspace}/${requestedRepository}`;
  let match: BitbucketRepositoryIdentity | null = null;
  for (const repository of repositories) {
    if (repository.fullName.toLowerCase() !== requestedFullName) continue;
    match = projectRepositoryIdentity(repository);
    break;
  }
  if (!match) {
    throw new BitbucketReviewError(
      'not_found',
      'This repository is not part of your connected Bitbucket workspace.'
    );
  }

  const accessToken = await releaseWorkspaceAccessToken({
    owner,
    workspace: snapshot.workspace,
    integrationId: snapshot.integrationId,
    grant: resolveWorkspaceGrantFromRow(snapshot.grantRow),
  });
  return {
    accessToken,
    workspace: snapshot.workspace,
    repository: match,
    owner,
  };
}

async function releaseWorkspaceAccessToken(input: {
  owner: BitbucketReviewOwner & { type: 'organization' };
  workspace: BitbucketWorkspace;
  integrationId: string;
  grant: BitbucketWorkspaceGrant;
}): Promise<string> {
  const released = await releaseBitbucketWorkspaceAccessToken({
    userId: input.owner.userId,
    organizationId: input.owner.organizationId,
    integrationId: input.integrationId,
    expectedWorkspace: input.workspace,
    grant: input.grant,
  });
  if (released.status !== 'available') {
    throw releaseFailureToReviewError(released.status);
  }
  return released.token;
}
