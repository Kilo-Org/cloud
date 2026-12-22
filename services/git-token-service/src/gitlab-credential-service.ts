import { createHash } from 'node:crypto';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GitLabOAuthCredentialRowSchema,
  GitLabPersonalAccessTokenCredentialRowSchema,
  GitLabProjectAccessTokenCredentialRowSchema,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  type GitLabCredentialBrokerRequest,
  type GitLabCredentialOwner,
  type GitLabOAuthCredentialRow,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { normalizeGitLabInstanceUrl } from '@kilocode/worker-utils/gitlab-url';
import type { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';

export type GitLabCredentialActor = { userId: string; orgId?: string };

export type GitLabCredentialSelector = GitLabCredentialBrokerRequest;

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
  forgeGrant?: GitLabForgeGrantBinding | null;
  /** Whether the integration metadata carries the grant key in any form: live, null or malformed. */
  hasForgeGrantKey?: boolean;
  /** Whether the enabled config allows the requested project; set for project-exact reads. */
  projectSelected?: boolean;
};

export type GitLabCredentialFence = {
  credentialTable: 'oauth' | 'access-token';
  integrationId: string;
  credentialId: string;
  credentialVersion: number;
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
  };
};

export type GitLabCredentialStore = {
  findCredential(input: {
    actor: GitLabCredentialActor;
    selector: GitLabCredentialSelector;
    workflowGrantId?: string;
  }): Promise<{ parent: GitLabCredentialParent; credential: unknown } | null>;
  hasProjectCredentialCandidates(input: {
    actor: GitLabCredentialActor;
    integrationId: string;
  }): Promise<boolean>;
  markUsed(fence: GitLabCredentialFence, at: string): Promise<boolean>;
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
  | { status: 'credential_absent' }
  | { status: 'reconnect_required' }
  | { status: 'temporarily_unavailable' };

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

const OAUTH_REFRESH_BUFFER_MS = 5 * 60 * 1000;

function needsOAuthRefresh(expiresAt: string | null): boolean {
  return !expiresAt || new Date(expiresAt).getTime() - Date.now() <= OAUTH_REFRESH_BUFFER_MS;
}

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
    private oauthRefresher?: GitLabOAuthCredentialRefresher
  ) {}

  hasProjectCredentialCandidates(
    actor: GitLabCredentialActor,
    integrationId: string
  ): Promise<boolean> {
    return this.store.hasProjectCredentialCandidates({ actor, integrationId });
  }

  async getCredential(
    actor: GitLabCredentialActor,
    selector: GitLabCredentialSelector,
    workflowGrantId?: string,
    options: { unenrolledFallback?: boolean; enrollment?: boolean } = {}
  ): Promise<GitLabCredentialResult> {
    let loaded: Awaited<ReturnType<GitLabCredentialStore['findCredential']>>;
    try {
      loaded = await this.store.findCredential({ actor, selector, workflowGrantId });
    } catch {
      return { status: 'temporarily_unavailable' };
    }
    if (!loaded) return { status: 'not_connected' };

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
    const isProjectExact = selector.credential === 'project-exact';
    const enrollment = options.enrollment === true;
    const nonWorkflowProjectRead = workflowGrantId === undefined && isProjectExact && !enrollment;
    if (workflowGrantId === undefined && isProjectExact) {
      // The claimed unenrolled fallback is only valid while the integration carries no grant key.
      // An enrollment, tombstone or malformed binding that landed between the Web read and this
      // dispatch refuses here instead of releasing a credential the binding no longer covers.
      if (options.unenrolledFallback === true && parent.hasForgeGrantKey !== false) {
        return { status: 'reconnect_required' };
      }
    }
    let grant: GitLabForgeGrantBinding | null = null;
    if (nonWorkflowProjectRead) {
      if (parent.hasForgeGrantKey === true) {
        // An enrolled integration must still carry a valid binding; a tombstoned (null) or
        // malformed key refuses the read instead of falling back to the bare credential row.
        const activeGrant = parent.forgeGrant;
        if (
          !activeGrant ||
          activeGrant.organization_id !== (actor.orgId ?? null) ||
          activeGrant.provider_account_id !== parent.providerSubjectId ||
          (activeGrant.organization_id === null && activeGrant.subject_user_id !== actor.userId) ||
          !Object.hasOwn(activeGrant.projects, selector.projectId)
        ) {
          return { status: 'reconnect_required' };
        }
        grant = activeGrant;
      } else {
        // The pre-enrolment fallback releases a project credential only for a project the enabled
        // reviewer still allows; a deselected project is final even before the credential is read.
        if (parent.projectSelected === false) return { status: 'reconnect_required' };
      }
    }
    if (workflowGrantId !== undefined) {
      const workflowGrant = parent.forgeGrant;
      if (
        !isProjectExact ||
        !workflowGrant ||
        workflowGrant.grant_id !== workflowGrantId ||
        workflowGrant.subject_user_id !== actor.userId ||
        workflowGrant.organization_id !== (actor.orgId ?? null) ||
        workflowGrant.provider_account_id !== parent.providerSubjectId ||
        !Object.hasOwn(workflowGrant.projects, selector.projectId)
      ) {
        return { status: 'reconnect_required' };
      }
      grant = workflowGrant;
    }
    if (loaded.credential === null || loaded.credential === undefined) {
      return { status: 'credential_absent' };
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
      if (credential.provider_metadata.expiresOn <= new Date().toISOString().slice(0, 10)) {
        // Project access tokens must never be released once expired, on any read path.
        return { status: 'reconnect_required' };
      }
      const source = grant?.projects[selector.projectId];
      if (
        source &&
        (source.credential_id !== credential.id ||
          source.credential_version !== credential.credential_version)
      ) {
        return { status: 'reconnect_required' };
      }

      const decrypted = await this.crypto.decrypt({
        ciphertext: credential.token_encrypted,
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
        ...(grant && { workflow: { binding: grant, ciphertext: credential.token_encrypted } }),
        ...(nonWorkflowProjectRead && !grant
          ? {
              unenrolledFallback: {
                projectId: selector.projectId,
                ownerUserId: parent.ownedByUserId,
                ownerOrgId: parent.ownedByOrganizationId,
              },
            }
          : {}),
      };
      try {
        if (!(await this.store.markUsed(fence, new Date().toISOString()))) {
          return { status: 'reconnect_required' };
        }
      } catch {
        return { status: 'temporarily_unavailable' };
      }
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

      if (needsOAuthRefresh(credential.access_token_expires_at)) {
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
      };
      try {
        if (!(await this.store.markUsed(fence, new Date().toISOString()))) {
          return { status: 'reconnect_required' };
        }
      } catch {
        return { status: 'temporarily_unavailable' };
      }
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
    };
    try {
      if (!(await this.store.markUsed(fence, new Date().toISOString()))) {
        return { status: 'reconnect_required' };
      }
    } catch {
      return { status: 'temporarily_unavailable' };
    }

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
