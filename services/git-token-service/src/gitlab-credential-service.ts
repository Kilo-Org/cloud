import { createHash } from 'node:crypto';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GitLabOAuthCredentialRowSchema,
  GitLabPersonalAccessTokenCredentialRowSchema,
  GitLabProjectAccessTokenCredentialRowSchema,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  hasGitLabForgeGrantKey,
  readGitLabForgeGrantBinding,
  type GitLabCredentialBrokerRequest,
  type GitLabCredentialOwner,
  type GitLabOAuthCredentialRow,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { normalizeGitLabInstanceUrl } from '@kilocode/worker-utils/gitlab-url';
import type { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import type { AuthorizedGitLabIntegration } from './gitlab-lookup-service.js';
import { needsGitLabOAuthRefresh } from './lib/gitlab-oauth-expiry.js';
import { isLastUsedAtFresh, lastUsedAtStaleBefore } from './lib/last-used-at.js';

export type GitLabCredentialActor = { userId: string; orgId?: string };

export type GitLabCredentialSelector = GitLabCredentialBrokerRequest;

export type GitLabForgeGrantState =
  | { status: 'absent' }
  | { status: 'tombstone' }
  | { status: 'live'; binding: GitLabForgeGrantBinding }
  | { status: 'invalid' };

export function classifyGitLabForgeGrantState(metadata: unknown): GitLabForgeGrantState {
  if (!hasGitLabForgeGrantKey(metadata)) return { status: 'absent' };
  const binding = readGitLabForgeGrantBinding(metadata);
  if (binding !== null) return { status: 'live', binding };
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>)[GITLAB_FORGE_GRANT_METADATA_KEY] === null
  ) {
    return { status: 'tombstone' };
  }
  return { status: 'invalid' };
}

export type GitLabCredentialParent = {
  integrationId: string;
  platform: string;
  integrationType: string;
  integrationStatus: string | null;
  ownedByUserId: string | null;
  ownedByOrganizationId: string | null;
  providerBaseUrl: string | null;
  providerSubjectId?: string | null;
  providerSubjectLogin?: string | null;
  forgeGrantState?: GitLabForgeGrantState;
  /** Whether the enabled config allows the requested project; set for project-exact reads. */
  projectSelected?: boolean;
};

export type GitLabCredentialFence = {
  credentialTable: 'oauth' | 'access-token';
  integrationId: string;
  credentialId: string;
  credentialVersion: number;
  actor: GitLabCredentialActor;
  workflow?: { binding: GitLabForgeGrantBinding; ciphertext: string };
  /**
   * Set on an unenrolled STS fallback release: the final last-use update must still see no grant
   * key on the integration and an enabled reviewer selecting the project. An enrollment or
   * deselection that lands after the initial read updates zero rows, so no credential is released.
   */
  unenrolledFallback?: {
    projectId: string;
    ownerUserId: string | null;
    ownerOrgId: string | null;
    providerAccountId: string | null;
  };
  /**
   * Set on an enrollment read from an older Web release: the final last-use update must still
   * see the selected project, the same live binding or retired binding state, and the same
   * active owner. An enrollment, deselection or binding change that lands after the initial
   * read updates zero rows, so no credential is released against a stale eligibility check.
   */
  enrollmentRead?: {
    projectId: string;
    ownerUserId: string | null;
    ownerOrgId: string | null;
    providerAccountId: string | null;
    /** The live binding the read observed, or null for the retired binding tombstone. */
    binding: GitLabForgeGrantBinding | null;
  };
  /**
   * Set on a non-workflow, non-fallback project-exact release: the final last-use update must
   * still see the same GitLab account and either no grant key (never enrolled) or the exact live
   * binding the read observed. A concurrent retirement, enrollment, or account swap updates zero
   * rows, so no credential is released against a stale eligibility check.
   */
  projectExactForgeGrant?: {
    providerAccountId: string | null;
    binding: GitLabForgeGrantBinding | null;
  };
};

export type GitLabAuthorizedIntegrationCredentialLookup =
  | { status: 'found'; parent: GitLabCredentialParent; credential: unknown }
  | { status: 'database_not_configured' | 'no_integration_found' | 'invalid_org_id' };

export type GitLabCredentialStore = {
  findCredential(input: {
    actor: GitLabCredentialActor;
    selector: GitLabCredentialSelector;
    workflowGrantId?: string;
    authorizedIntegration?: AuthorizedGitLabIntegration;
  }): Promise<{ parent: GitLabCredentialParent; credential: unknown } | null>;
  findAuthorizedIntegrationCredential?(input: {
    actor: GitLabCredentialActor;
  }): Promise<GitLabAuthorizedIntegrationCredentialLookup>;
  hasProjectCredentialCandidates(input: {
    actor: GitLabCredentialActor;
    integrationId: string;
    authorizedIntegration?: AuthorizedGitLabIntegration;
  }): Promise<boolean>;
  findProjectCredentialCandidateIntegrationIds?(input: {
    actor: GitLabCredentialActor;
    integrationIds: string[];
    authorizedIntegrations?: AuthorizedGitLabIntegration[];
  }): Promise<string[]>;
  verifyFence(fence: GitLabCredentialFence): Promise<boolean>;
  markUsed(fence: GitLabCredentialFence, at: string, staleBefore?: string): Promise<boolean>;
};

export type GitLabCredentialResult =
  | {
      status: 'available';
      token: string;
      instanceUrl: string;
      integrationId: string;
      glabIsOAuth2: boolean;
      credentialId: string;
      credentialVersion: number;
      source: { type: 'integration' } | { type: 'project'; projectId: string };
    }
  | { status: 'not_connected' }
  | { status: 'reconnect_required' }
  | { status: 'temporarily_unavailable' };

export type GitLabAuthorizedIntegrationCredentialResult =
  | GitLabCredentialResult
  | { status: 'database_not_configured' | 'no_integration_found' | 'invalid_org_id' };

export type GitLabOAuthCredentialRefreshResult =
  | { status: 'available'; token: string; credentialVersion: number }
  | { status: 'reconnect_required' }
  | { status: 'temporarily_unavailable' };

export type GitLabOAuthCredentialRefresher = {
  refresh(input: {
    actor: GitLabCredentialActor;
    parent: GitLabCredentialParent;
    owner: GitLabCredentialOwner;
    credential: GitLabOAuthCredentialRow;
  }): Promise<GitLabOAuthCredentialRefreshResult>;
};

/**
 * The last instant an older Web release may call the canonical non-UTS project-exact route for an
 * enrollment read while a Worker rollout completes. Newer Web releases reuse a provider-checked
 * live binding or rotate with the connection credential, so this lane closes on its own.
 */
export const GITLAB_ENROLLMENT_READ_COMPAT_UNTIL_MS = Date.parse('2026-12-31T23:59:59.999Z');

function parentOwner(
  parent: GitLabCredentialParent,
  actor: GitLabCredentialActor
): GitLabCredentialOwner | null {
  if (actor.orgId) {
    if (parent.ownedByOrganizationId !== actor.orgId || parent.ownedByUserId !== null) {
      return null;
    }
    return { type: 'org', id: actor.orgId };
  }
  if (parent.ownedByUserId !== actor.userId || parent.ownedByOrganizationId !== null) {
    return null;
  }
  return { type: 'user', id: actor.userId };
}

function canonicalProviderBaseUrl(value: string | null): string | null {
  if (!value) return null;
  const normalized = normalizeGitLabInstanceUrl(value);
  return normalized === value ? normalized : null;
}

export class GitLabCredentialService {
  constructor(
    private store: GitLabCredentialStore,
    private crypto: Pick<GitLabCredentialCrypto, 'decrypt'>,
    private oauthRefresher?: GitLabOAuthCredentialRefresher,
    private now: () => number = Date.now
  ) {}

  hasProjectCredentialCandidates(
    actor: GitLabCredentialActor,
    integrationId: string,
    authorizedIntegration?: AuthorizedGitLabIntegration
  ): Promise<boolean> {
    return this.store.hasProjectCredentialCandidates({
      actor,
      integrationId,
      ...(authorizedIntegration ? { authorizedIntegration } : {}),
    });
  }

  async findProjectCredentialCandidateIntegrationIds(
    actor: GitLabCredentialActor,
    integrationIds: string[],
    authorizedIntegrations: AuthorizedGitLabIntegration[] = []
  ): Promise<string[]> {
    const uniqueIds = [...new Set(integrationIds)];
    if (uniqueIds.length === 0) return [];
    if (this.store.findProjectCredentialCandidateIntegrationIds) {
      return this.store.findProjectCredentialCandidateIntegrationIds({
        actor,
        integrationIds: uniqueIds,
        ...(authorizedIntegrations.length > 0 ? { authorizedIntegrations } : {}),
      });
    }
    const authorizedById = new Map(
      authorizedIntegrations.map(integration => [integration.integrationId, integration])
    );
    const candidates: string[] = [];
    for (const integrationId of uniqueIds) {
      const authorizedIntegration = authorizedById.get(integrationId);
      if (
        await this.store.hasProjectCredentialCandidates({
          actor,
          integrationId,
          ...(authorizedIntegration ? { authorizedIntegration } : {}),
        })
      ) {
        candidates.push(integrationId);
      }
    }
    return candidates;
  }

  async getAuthorizedIntegrationCredential(
    actor: GitLabCredentialActor
  ): Promise<GitLabAuthorizedIntegrationCredentialResult> {
    if (!this.store.findAuthorizedIntegrationCredential) {
      return { status: 'temporarily_unavailable' };
    }
    const loaded = await this.store.findAuthorizedIntegrationCredential({ actor });
    if (loaded.status !== 'found') return { status: loaded.status };
    return this.resolveLoadedCredential(
      actor,
      { credential: 'integration', integrationId: loaded.parent.integrationId },
      undefined,
      {},
      loaded
    );
  }

  private async verifyFenceAndMaybeMarkUsed(
    fence: GitLabCredentialFence,
    lastUsedAt: string | null
  ): Promise<'ok' | 'reconnect_required' | 'temporarily_unavailable'> {
    const now = Date.now();
    if (isLastUsedAtFresh(lastUsedAt, now)) {
      try {
        return (await this.store.verifyFence(fence)) ? 'ok' : 'reconnect_required';
      } catch {
        return 'temporarily_unavailable';
      }
    }

    try {
      const marked = await this.store.markUsed(
        fence,
        new Date(now).toISOString(),
        lastUsedAtStaleBefore(now)
      );
      if (marked) return 'ok';
      // A zero-row update can mean a concurrent timestamp refresh or that a fence predicate
      // changed after the credential was loaded, so re-check the fence before releasing it.
      const stillVerified = await this.store.verifyFence(fence);
      return stillVerified ? 'ok' : 'reconnect_required';
    } catch {
      return 'temporarily_unavailable';
    }
  }

  async getCredential(
    actor: GitLabCredentialActor,
    selector: GitLabCredentialSelector,
    workflowGrantId?: string,
    options: {
      unenrolledFallback?: boolean;
      enrollmentRead?: boolean;
      authorizedIntegration?: AuthorizedGitLabIntegration;
    } = {}
  ): Promise<GitLabCredentialResult> {
    let loaded: Awaited<ReturnType<GitLabCredentialStore['findCredential']>>;
    try {
      loaded = await this.store.findCredential({
        actor,
        selector,
        workflowGrantId,
        ...(options.authorizedIntegration
          ? { authorizedIntegration: options.authorizedIntegration }
          : {}),
      });
    } catch {
      return { status: 'temporarily_unavailable' };
    }
    if (!loaded) return { status: 'not_connected' };
    return this.resolveLoadedCredential(actor, selector, workflowGrantId, options, loaded);
  }

  private async resolveLoadedCredential(
    actor: GitLabCredentialActor,
    selector: GitLabCredentialSelector,
    workflowGrantId: string | undefined,
    options: {
      unenrolledFallback?: boolean;
      enrollmentRead?: boolean;
      authorizedIntegration?: AuthorizedGitLabIntegration;
    },
    loaded: { parent: GitLabCredentialParent; credential: unknown }
  ): Promise<GitLabCredentialResult> {
    const { parent } = loaded;
    const owner = parentOwner(parent, actor);
    const instanceUrl = canonicalProviderBaseUrl(parent.providerBaseUrl);
    if (
      !owner ||
      !instanceUrl ||
      parent.integrationId !== selector.integrationId ||
      parent.platform !== 'gitlab' ||
      parent.integrationStatus !== 'active'
    ) {
      return { status: 'reconnect_required' };
    }
    const forgeGrantState = parent.forgeGrantState;
    const liveBinding = forgeGrantState?.status === 'live' ? forgeGrantState.binding : null;
    const grant = workflowGrantId === undefined ? null : liveBinding;
    const enrollmentRead =
      workflowGrantId === undefined &&
      selector.credential === 'project-exact' &&
      options.enrollmentRead === true &&
      (forgeGrantState?.status === 'live' || forgeGrantState?.status === 'tombstone') &&
      this.now() <= GITLAB_ENROLLMENT_READ_COMPAT_UNTIL_MS;
    const unenrolledFallback =
      (options.unenrolledFallback === true || options.enrollmentRead === true) && !enrollmentRead;
    if (workflowGrantId === undefined && selector.credential === 'project-exact') {
      if (enrollmentRead) {
        // An older Web release's enrollment read releases a project credential only for a project
        // the enabled reviewer allows and only while its short rollout window is open. Its binding
        // state and account are checked with the credential below.
        if (parent.projectSelected !== true) return { status: 'reconnect_required' };
      } else if (unenrolledFallback) {
        // The pre-enrolment fallback releases a project credential only for a project the enabled
        // reviewer still allows; a deselected project is final even before the credential is read.
        if (parent.projectSelected !== true) return { status: 'reconnect_required' };
        // The claimed unenrolled fallback is only valid while the integration carries no grant key.
        // An enrollment, tombstone or malformed binding that landed between the Web read and this
        // dispatch refuses here instead of releasing a credential the binding no longer covers.
        if (forgeGrantState?.status !== 'absent') return { status: 'reconnect_required' };
      } else {
        // Internal non-fallback callers preserve the legacy deselection check.
        if (parent.projectSelected === false) return { status: 'reconnect_required' };
        if (
          !forgeGrantState ||
          (forgeGrantState.status !== 'absent' && forgeGrantState.status !== 'live')
        ) {
          return { status: 'reconnect_required' };
        }
        if (
          forgeGrantState.status === 'live' &&
          (forgeGrantState.binding.organization_id !== (actor.orgId ?? null) ||
            forgeGrantState.binding.provider_account_id !== parent.providerSubjectId)
        ) {
          return { status: 'reconnect_required' };
        }
      }
    }
    if (
      workflowGrantId !== undefined &&
      (selector.credential !== 'project-exact' ||
        !grant ||
        grant.grant_id !== workflowGrantId ||
        grant.subject_user_id !== actor.userId ||
        grant.organization_id !== (actor.orgId ?? null) ||
        grant.provider_account_id !== parent.providerSubjectId ||
        !Object.hasOwn(grant.projects, selector.projectId))
    ) {
      return { status: 'reconnect_required' };
    }
    if (loaded.credential === null || loaded.credential === undefined) {
      // No encrypted credential row exists for this selector. All GitLab
      // credentials have been backfilled to encrypted storage, so this means
      // there is genuinely no credential to resolve (e.g. no project-specific
      // token has been created, or the integration needs to be reconnected).
      return selector.credential === 'project-exact'
        ? { status: 'not_connected' }
        : { status: 'reconnect_required' };
    }

    if (selector.credential === 'project-exact') {
      const parsed = GitLabProjectAccessTokenCredentialRowSchema.safeParse(loaded.credential);
      if (!parsed.success) return { status: 'reconnect_required' };
      const credential = parsed.data;
      if (
        credential.platform_integration_id !== parent.integrationId ||
        credential.provider_resource_id !== selector.projectId ||
        credential.provider_base_url !== instanceUrl
      ) {
        return { status: 'reconnect_required' };
      }
      if (credential.provider_metadata.unusableReason !== undefined) {
        return { status: 'reconnect_required' };
      }
      if (
        credential.provider_metadata.authorizedAccountId === undefined ||
        credential.provider_metadata.authorizedAccountId !== parent.providerSubjectId
      ) {
        return { status: 'reconnect_required' };
      }
      if (
        credential.provider_metadata.expiresOn <= new Date(this.now()).toISOString().slice(0, 10)
      ) {
        // Project credentials must never release once their expiresOn date has passed.
        return { status: 'reconnect_required' };
      }
      if (enrollmentRead) {
        if (
          liveBinding !== null &&
          (liveBinding.organization_id !== (actor.orgId ?? null) ||
            liveBinding.provider_account_id !== parent.providerSubjectId)
        ) {
          return { status: 'reconnect_required' };
        }
      }
      // An older Web release's enrollment read repairs stale or unbound binding entries; workflow
      // reads still match against the grant source entry below, while fallback reads have no grant.
      const source = enrollmentRead ? undefined : grant?.projects[selector.projectId];
      if (
        source &&
        (source.credential_id !== credential.id ||
          source.credential_version !== credential.credential_version)
      ) {
        return { status: 'reconnect_required' };
      }

      const decrypted = await this.crypto.decrypt({
        ciphertext: credential.token_encrypted,
        credentialId: credential.id,
        scheme: GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
        aad: buildGitLabProjectAccessTokenAad({
          credentialId: credential.id,
          integrationId: credential.platform_integration_id,
          providerBaseUrl: credential.provider_base_url,
          owner,
          providerResourceId: credential.provider_resource_id,
          credentialVersion: credential.credential_version,
        }),
      });
      if (decrypted.status === 'temporarily_unavailable') return decrypted;
      if (decrypted.status === 'unreadable') return { status: 'reconnect_required' };
      if (
        source &&
        createHash('sha256').update(decrypted.token).digest('hex') !== source.token_digest
      ) {
        return { status: 'reconnect_required' };
      }

      const fence: GitLabCredentialFence = {
        credentialTable: 'access-token' as const,
        integrationId: parent.integrationId,
        credentialId: credential.id,
        credentialVersion: credential.credential_version,
        actor,
        ...(grant && { workflow: { binding: grant, ciphertext: credential.token_encrypted } }),
        ...(workflowGrantId === undefined && unenrolledFallback
          ? {
              unenrolledFallback: {
                projectId: selector.projectId,
                ownerUserId: parent.ownedByUserId,
                ownerOrgId: parent.ownedByOrganizationId,
                providerAccountId: parent.providerSubjectId ?? null,
              },
            }
          : {}),
        ...(enrollmentRead
          ? {
              enrollmentRead: {
                projectId: selector.projectId,
                ownerUserId: parent.ownedByUserId,
                ownerOrgId: parent.ownedByOrganizationId,
                providerAccountId: parent.providerSubjectId ?? null,
                binding: liveBinding,
              },
            }
          : {}),
        ...(workflowGrantId === undefined && !unenrolledFallback && !enrollmentRead
          ? {
              projectExactForgeGrant: {
                providerAccountId: parent.providerSubjectId ?? null,
                binding: liveBinding,
              },
            }
          : {}),
      };
      const usage = await this.verifyFenceAndMaybeMarkUsed(fence, credential.last_used_at);
      if (usage !== 'ok') return { status: usage };
      return {
        status: 'available',
        token: decrypted.token,
        instanceUrl,
        integrationId: parent.integrationId,
        glabIsOAuth2: false,
        credentialId: credential.id,
        credentialVersion: credential.credential_version,
        source: { type: 'project', projectId: credential.provider_resource_id },
      };
    }

    if (parent.integrationType === 'oauth') {
      const parsed = GitLabOAuthCredentialRowSchema.safeParse(loaded.credential);
      if (!parsed.success) return { status: 'reconnect_required' };
      const credential = parsed.data;
      if (
        credential.platform_integration_id !== parent.integrationId ||
        credential.provider_base_url !== instanceUrl ||
        credential.revoked_at !== null ||
        (parent.providerSubjectId !== undefined &&
          credential.provider_subject_id !== parent.providerSubjectId) ||
        (parent.providerSubjectLogin !== undefined &&
          credential.provider_subject_login !== parent.providerSubjectLogin) ||
        (owner.type === 'user' && credential.authorized_by_user_id !== owner.id)
      ) {
        return { status: 'reconnect_required' };
      }

      if (needsGitLabOAuthRefresh(credential.access_token_expires_at, this.now())) {
        if (!this.oauthRefresher) return { status: 'temporarily_unavailable' };
        let refreshed: GitLabOAuthCredentialRefreshResult;
        try {
          refreshed = await this.oauthRefresher.refresh({ actor, parent, owner, credential });
        } catch {
          return { status: 'temporarily_unavailable' };
        }
        if (refreshed.status !== 'available') return refreshed;
        return {
          status: 'available',
          token: refreshed.token,
          instanceUrl,
          integrationId: parent.integrationId,
          glabIsOAuth2: true,
          credentialId: credential.id,
          credentialVersion: refreshed.credentialVersion,
          source: { type: 'integration' },
        };
      }

      const decrypted = await this.crypto.decrypt({
        ciphertext: credential.access_token_encrypted,
        credentialId: credential.id,
        scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
        aad: buildGitLabOAuthCredentialAad({
          credentialId: credential.id,
          integrationId: credential.platform_integration_id,
          providerBaseUrl: credential.provider_base_url,
          owner,
          authorizedByUserId: credential.authorized_by_user_id,
          credentialVersion: credential.credential_version,
          kind: 'access',
        }),
      });
      if (decrypted.status === 'temporarily_unavailable') return decrypted;
      if (decrypted.status === 'unreadable') return { status: 'reconnect_required' };

      const fence = {
        credentialTable: 'oauth' as const,
        integrationId: parent.integrationId,
        credentialId: credential.id,
        credentialVersion: credential.credential_version,
        actor,
      };
      const usage = await this.verifyFenceAndMaybeMarkUsed(fence, credential.last_used_at);
      if (usage !== 'ok') return { status: usage };
      return {
        status: 'available',
        token: decrypted.token,
        instanceUrl,
        integrationId: parent.integrationId,
        glabIsOAuth2: true,
        credentialId: credential.id,
        credentialVersion: credential.credential_version,
        source: { type: 'integration' },
      };
    }

    if (parent.integrationType !== 'pat') return { status: 'reconnect_required' };

    const parsed = GitLabPersonalAccessTokenCredentialRowSchema.safeParse(loaded.credential);
    if (!parsed.success) return { status: 'reconnect_required' };
    const credential = parsed.data;
    if (
      credential.platform_integration_id !== parent.integrationId ||
      credential.provider_base_url !== instanceUrl ||
      (owner.type === 'user' && credential.authorized_by_user_id !== owner.id)
    ) {
      return { status: 'reconnect_required' };
    }

    const decrypted = await this.crypto.decrypt({
      ciphertext: credential.token_encrypted,
      credentialId: credential.id,
      scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      aad: buildGitLabPersonalAccessTokenAad({
        credentialId: credential.id,
        integrationId: credential.platform_integration_id,
        providerBaseUrl: credential.provider_base_url,
        owner,
        authorizedByUserId: credential.authorized_by_user_id,
        credentialVersion: credential.credential_version,
      }),
    });
    if (decrypted.status === 'temporarily_unavailable') return decrypted;
    if (decrypted.status === 'unreadable') return { status: 'reconnect_required' };

    const fence = {
      credentialTable: 'access-token' as const,
      integrationId: parent.integrationId,
      credentialId: credential.id,
      credentialVersion: credential.credential_version,
      actor,
    };
    const usage = await this.verifyFenceAndMaybeMarkUsed(fence, credential.last_used_at);
    if (usage !== 'ok') return { status: usage };

    return {
      status: 'available',
      token: decrypted.token,
      instanceUrl,
      integrationId: parent.integrationId,
      glabIsOAuth2: false,
      credentialId: credential.id,
      credentialVersion: credential.credential_version,
      source: { type: 'integration' },
    };
  }
}
