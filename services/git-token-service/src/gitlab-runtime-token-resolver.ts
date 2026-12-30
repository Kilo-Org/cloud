import * as z from 'zod';
import { isValidGitLabRepositoryUrl } from '@kilocode/worker-utils/gitlab-url';
import type {
  GitLabAuthorizedIntegrationCredentialResult,
  GitLabCredentialActor,
  GitLabCredentialService,
} from './gitlab-credential-service.js';
import {
  matchGitLabRepositoryToIntegration,
  type AuthorizedGitLabIntegration,
  type GitLabLookupService,
  type GitLabRepositoryMatch,
} from './gitlab-lookup-service.js';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type {
  GetGitLabTokenFailure,
  GetGitLabTokenParams,
  GetGitLabTokenSuccess as SharedGetGitLabTokenSuccess,
  GitLabCapabilityCredentialSource,
} from '@kilocode/worker-utils/github-authorization';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { fetchGitLabInstance } from './lib/gitlab-instance-fetch.js';

export type {
  GetGitLabTokenFailure,
  GetGitLabTokenParams,
} from '@kilocode/worker-utils/github-authorization';

export type GetGitLabTokenSuccess = SharedGetGitLabTokenSuccess & {
  integrationId: string;
  source: GitLabCapabilityCredentialSource;
};

export type GetGitLabTokenResult = GetGitLabTokenSuccess | GetGitLabTokenFailure;

type GitLabCredentialResolver = Pick<GitLabCredentialService, 'getCredential'> & {
  getAuthorizedIntegrationCredential?(
    actor: GitLabCredentialActor
  ): Promise<GitLabAuthorizedIntegrationCredentialResult>;
  hasProjectCredentialCandidates?(
    actor: { userId: string; orgId?: string },
    integrationId: string,
    authorizedIntegration?: AuthorizedGitLabIntegration
  ): Promise<boolean>;
  findProjectCredentialCandidateIntegrationIds?(
    actor: GitLabCredentialActor,
    integrationIds: string[],
    authorizedIntegrations?: AuthorizedGitLabIntegration[]
  ): Promise<string[]>;
};

function toAuthorizedIntegration(
  integration: AuthorizedGitLabIntegration
): AuthorizedGitLabIntegration {
  return {
    integrationId: integration.integrationId,
    integrationType: integration.integrationType,
    accountId: integration.accountId,
    accountLogin: integration.accountLogin,
    metadata: integration.metadata,
  };
}

type GitLabRuntimeTokenDependencies = {
  lookupService: Pick<
    GitLabLookupService,
    'findGitLabIntegration' | 'findAuthorizedGitLabIntegrations'
  >;
  credentialResolver: GitLabCredentialResolver;
  projectLookupTimeoutMs?: number;
  projectIdCache?: GitLabProjectIdCache;
};

export type GitLabProjectIdCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
  negativeTtlMs?: number;
  now?: () => number;
};

export type GitLabProjectIdCache = {
  get(key: string): number | null | undefined;
  set(key: string, value: number | null, integrationId: string): void;
  getOrLoad?(
    key: string,
    integrationId: string,
    loader: () => Promise<number | null>
  ): Promise<number | null>;
  invalidateIntegration(integrationId: string): void;
  clear(): void;
  size(): number;
};

type GitLabProjectIdCacheEntry = {
  integrationId: string;
  value: number | null;
  expiresAt: number;
};

export const DEFAULT_GITLAB_PROJECT_ID_CACHE_MAX_ENTRIES = 1000;
export const DEFAULT_GITLAB_PROJECT_ID_CACHE_TTL_MS = 60_000;
export const DEFAULT_GITLAB_PROJECT_ID_NEGATIVE_CACHE_TTL_MS = 10_000;
export const DEFAULT_GITLAB_PROJECT_LOOKUP_TIMEOUT_MS = 10_000;

type GitLabProjectIdCacheInFlight = {
  integrationId: string;
  promise: Promise<number | null>;
  cacheable: boolean;
};

export function createGitLabProjectIdCache(
  options: GitLabProjectIdCacheOptions = {}
): GitLabProjectIdCache {
  const maxEntries = options.maxEntries ?? DEFAULT_GITLAB_PROJECT_ID_CACHE_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_GITLAB_PROJECT_ID_CACHE_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_GITLAB_PROJECT_ID_NEGATIVE_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, GitLabProjectIdCacheEntry>();
  const inFlight = new Map<string, GitLabProjectIdCacheInFlight>();

  function getCached(key: string): number | null | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (now() >= entry.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    // Refresh recency without extending expiry.
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  }

  function setCached(key: string, value: number | null, integrationId: string): void {
    let expiresInMs = ttlMs;
    if (value === null) {
      if (negativeTtlMs <= 0) return;
      const existing = entries.get(key);
      if (existing && existing.value !== null && now() < existing.expiresAt) return;
      expiresInMs = negativeTtlMs;
    } else if (!Number.isInteger(value) || value <= 0) {
      return;
    }
    if (entries.has(key)) entries.delete(key);
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    entries.set(key, { integrationId, value, expiresAt: now() + expiresInMs });
  }

  return {
    get(key) {
      return getCached(key);
    },
    set(key, value, integrationId) {
      setCached(key, value, integrationId);
    },
    getOrLoad(key, integrationId, loader) {
      const cached = getCached(key);
      if (cached !== undefined) return Promise.resolve(cached);
      const existing = inFlight.get(key);
      if (existing) return existing.promise;
      if (inFlight.size >= maxEntries) {
        const oldestKey = inFlight.keys().next().value;
        if (oldestKey !== undefined) inFlight.delete(oldestKey);
      }
      let loaded: Promise<number | null>;
      try {
        loaded = Promise.resolve(loader());
      } catch (error) {
        loaded = Promise.reject(error);
      }
      const promise = loaded
        .then(value => {
          if (inFlightEntry.cacheable) setCached(key, value, integrationId);
          return value;
        })
        .finally(() => {
          if (inFlight.get(key) === inFlightEntry) inFlight.delete(key);
        });
      const inFlightEntry: GitLabProjectIdCacheInFlight = {
        integrationId,
        promise,
        cacheable: true,
      };
      inFlight.set(key, inFlightEntry);
      return promise;
    },
    invalidateIntegration(integrationId) {
      for (const [key, entry] of entries) {
        if (entry.integrationId === integrationId) entries.delete(key);
      }
      for (const [key, entry] of inFlight) {
        if (entry.integrationId === integrationId) {
          entry.cacheable = false;
          inFlight.delete(key);
        }
      }
    },
    clear() {
      entries.clear();
      for (const entry of inFlight.values()) entry.cacheable = false;
      inFlight.clear();
    },
    size() {
      return entries.size;
    },
  };
}

const defaultGitLabProjectIdCache = createGitLabProjectIdCache();

export function invalidateGitLabProjectIdCacheForIntegration(integrationId: string): void {
  defaultGitLabProjectIdCache.invalidateIntegration(integrationId);
}

export function clearGitLabProjectIdCache(): void {
  defaultGitLabProjectIdCache.clear();
}

type GitLabProjectTokenCandidate = {
  token: string;
  instanceUrl: string;
  integrationId: string;
  projectId: number;
  credentialId?: string;
  credentialVersion?: number;
};

type GitLabCandidateEvaluation =
  | { status: 'qualified'; candidate: GitLabProjectTokenCandidate }
  | { status: 'ruled_out' }
  | { status: 'lookup_failed' }
  | { status: 'token_failed'; failure: GetGitLabTokenFailure };

const GitLabProjectIdentitySchema = z.object({ id: z.number().int().positive() });
const MAX_PROJECT_LOOKUP_RESPONSE_BYTES = 16_000;

function mapCredentialFailure(status: string, project = false): GetGitLabTokenFailure {
  return {
    success: false,
    reason:
      status === 'temporarily_unavailable'
        ? 'token_refresh_failed'
        : status === 'invalid_request'
          ? 'invalid_org_id'
          : project
            ? 'no_project_token'
            : 'no_token',
  };
}

async function cancelUnreadBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Body cancellation is best effort.
  }
}

async function readBoundedProjectIdentity(response: Response): Promise<number | null> {
  const stream = response.body;
  if (!stream) return null;
  const contentLength = response.headers.get('Content-Length');
  if (
    contentLength &&
    (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > MAX_PROJECT_LOOKUP_RESPONSE_BYTES)
  ) {
    await cancelUnreadBody(response);
    return null;
  }
  try {
    const parsed = GitLabProjectIdentitySchema.safeParse(
      await readBoundedJsonBody(stream, MAX_PROJECT_LOOKUP_RESPONSE_BYTES)
    );
    return parsed.success ? parsed.data.id : null;
  } catch {
    await cancelUnreadBody(response);
    return null;
  }
}

function projectIdCacheKey(input: {
  integrationId: string;
  credentialId?: string;
  credentialVersion?: number;
  instanceUrl: string;
  projectPath: string;
}): string {
  return JSON.stringify([
    input.integrationId,
    input.credentialId ?? null,
    input.credentialVersion ?? null,
    input.instanceUrl,
    input.projectPath,
  ]);
}

async function lookupGitLabProjectId(
  match: GitLabRepositoryMatch,
  integrationToken: string,
  credential: { credentialId?: string; credentialVersion?: number },
  cache: GitLabProjectIdCache,
  timeoutMs: number
): Promise<number | null> {
  const key = projectIdCacheKey({
    integrationId: match.integrationId,
    credentialId: credential.credentialId,
    credentialVersion: credential.credentialVersion,
    instanceUrl: match.instanceUrl,
    projectPath: match.projectPath,
  });
  const load = async (): Promise<number | null> => {
    try {
      const response = await fetchGitLabInstance(
        `${match.instanceUrl}/api/v4/projects/${encodeURIComponent(match.projectPath)}`,
        {
          headers: { Authorization: `Bearer ${integrationToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
      if (!response.ok) {
        await cancelUnreadBody(response);
        return null;
      }
      return await readBoundedProjectIdentity(response);
    } catch {
      return null;
    }
  };
  if (cache.getOrLoad) return cache.getOrLoad(key, match.integrationId, load);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const projectId = await load();
  cache.set(key, projectId, match.integrationId);
  return projectId;
}

async function evaluateGitLabProjectTokenCandidate(
  params: GetGitLabTokenParams,
  match: GitLabRepositoryMatch,
  resolver: GitLabCredentialResolver,
  cache: GitLabProjectIdCache,
  timeoutMs: number,
  projectCredentialCandidates?: ReadonlySet<string>
): Promise<GitLabCandidateEvaluation> {
  const authorizedIntegration = toAuthorizedIntegration(match);
  if (projectCredentialCandidates) {
    if (!projectCredentialCandidates.has(match.integrationId)) {
      cache.invalidateIntegration(match.integrationId);
      return { status: 'ruled_out' };
    }
  } else if (resolver.hasProjectCredentialCandidates) {
    try {
      if (
        !(await resolver.hasProjectCredentialCandidates(
          params,
          match.integrationId,
          authorizedIntegration
        ))
      ) {
        cache.invalidateIntegration(match.integrationId);
        return { status: 'ruled_out' };
      }
    } catch {
      return {
        status: 'token_failed',
        failure: { success: false, reason: 'token_refresh_failed' },
      };
    }
  }

  const integrationCredential = await resolver.getCredential(
    params,
    {
      credential: 'integration',
      integrationId: match.integrationId,
    },
    undefined,
    { authorizedIntegration }
  );
  if (integrationCredential.status !== 'available') {
    if (
      integrationCredential.status === 'reconnect_required' ||
      integrationCredential.status === 'not_connected'
    ) {
      cache.invalidateIntegration(match.integrationId);
    }
    return { status: 'token_failed', failure: mapCredentialFailure(integrationCredential.status) };
  }
  if (integrationCredential.instanceUrl !== match.instanceUrl) {
    cache.invalidateIntegration(match.integrationId);
    return { status: 'ruled_out' };
  }

  const projectId = await lookupGitLabProjectId(
    match,
    integrationCredential.token,
    integrationCredential,
    cache,
    timeoutMs
  );
  if (projectId === null) return { status: 'lookup_failed' };

  const projectCredential = await resolver.getCredential(
    params,
    {
      credential: 'project-exact',
      integrationId: match.integrationId,
      projectId: String(projectId),
    },
    undefined,
    { authorizedIntegration }
  );
  if (projectCredential.status !== 'available') {
    return projectCredential.status === 'not_connected'
      ? { status: 'ruled_out' }
      : { status: 'token_failed', failure: mapCredentialFailure(projectCredential.status, true) };
  }
  return {
    status: 'qualified',
    candidate: {
      token: projectCredential.token,
      instanceUrl: projectCredential.instanceUrl,
      integrationId: projectCredential.integrationId,
      projectId,
      ...(projectCredential.credentialId
        ? {
            credentialId: projectCredential.credentialId,
            credentialVersion: projectCredential.credentialVersion,
          }
        : {}),
    },
  };
}

function integrationSource(input: {
  glabIsOAuth2: boolean;
  credentialId?: string;
  credentialVersion?: number;
}): GitLabCapabilityCredentialSource {
  if (!input.credentialId) return { type: 'integration' };
  if (input.glabIsOAuth2) return { type: 'integration', credentialId: input.credentialId };
  if (!input.credentialVersion) throw new Error('PAT credential version is missing');
  return {
    type: 'integration',
    credentialId: input.credentialId,
    credentialVersion: input.credentialVersion,
  };
}

export async function resolveGitLabRuntimeToken(
  params: GetGitLabTokenParams,
  dependencies: GitLabRuntimeTokenDependencies
): Promise<GetGitLabTokenResult> {
  if (params.createdOnPlatform !== 'code-review') {
    if (dependencies.credentialResolver.getAuthorizedIntegrationCredential) {
      const credential =
        await dependencies.credentialResolver.getAuthorizedIntegrationCredential(params);
      if (credential.status === 'available') {
        return {
          success: true,
          token: credential.token,
          instanceUrl: credential.instanceUrl,
          glabIsOAuth2: credential.glabIsOAuth2,
          integrationId: credential.integrationId,
          source: integrationSource(credential),
        };
      }
      if (
        credential.status === 'database_not_configured' ||
        credential.status === 'no_integration_found' ||
        credential.status === 'invalid_org_id'
      ) {
        return { success: false, reason: credential.status };
      }
      return mapCredentialFailure(credential.status);
    }
    const integration = await dependencies.lookupService.findGitLabIntegration(params);
    if (!integration.success) return integration;
    const credential = await dependencies.credentialResolver.getCredential(
      params,
      {
        credential: 'integration',
        integrationId: integration.integrationId,
      },
      undefined,
      { authorizedIntegration: toAuthorizedIntegration(integration) }
    );
    if (credential.status !== 'available') return mapCredentialFailure(credential.status);
    return {
      success: true,
      token: credential.token,
      instanceUrl: credential.instanceUrl,
      glabIsOAuth2: credential.glabIsOAuth2,
      integrationId: credential.integrationId,
      source: integrationSource(credential),
    };
  }

  const repositoryUrl = params.repositoryUrl;
  if (!repositoryUrl) return { success: false, reason: 'repository_url_required' };
  if (!isValidGitLabRepositoryUrl(repositoryUrl)) {
    return { success: false, reason: 'invalid_repository_url' };
  }
  const authorized = await dependencies.lookupService.findAuthorizedGitLabIntegrations(params);
  if (!authorized.success) return authorized;
  const matches = authorized.integrations
    .map(integration => matchGitLabRepositoryToIntegration(repositoryUrl, integration))
    .filter((match): match is GitLabRepositoryMatch => match !== null);
  if (matches.length === 0) return { success: false, reason: 'no_matching_integration' };

  const cache = dependencies.projectIdCache ?? defaultGitLabProjectIdCache;
  const timeoutMs = dependencies.projectLookupTimeoutMs ?? DEFAULT_GITLAB_PROJECT_LOOKUP_TIMEOUT_MS;
  let projectCredentialCandidates: Set<string> | undefined;
  if (dependencies.credentialResolver.findProjectCredentialCandidateIntegrationIds) {
    try {
      const candidateIds =
        await dependencies.credentialResolver.findProjectCredentialCandidateIntegrationIds(
          params,
          matches.map(match => match.integrationId),
          matches.map(toAuthorizedIntegration)
        );
      projectCredentialCandidates = new Set(candidateIds);
    } catch {
      return { success: false, reason: 'token_refresh_failed' };
    }
  }
  const evaluations = await Promise.all(
    matches.map(match =>
      evaluateGitLabProjectTokenCandidate(
        params,
        match,
        dependencies.credentialResolver,
        cache,
        timeoutMs,
        projectCredentialCandidates
      )
    )
  );
  const qualified = evaluations.flatMap(evaluation =>
    evaluation.status === 'qualified' ? [evaluation.candidate] : []
  );
  if (qualified.length > 1) return { success: false, reason: 'ambiguous_integration' };
  if (qualified.length === 0) {
    const tokenFailure = evaluations.find(evaluation => evaluation.status === 'token_failed');
    if (tokenFailure?.status === 'token_failed') return tokenFailure.failure;
  }
  if (evaluations.some(evaluation => evaluation.status === 'lookup_failed')) {
    return { success: false, reason: 'project_lookup_failed' };
  }
  const candidate = qualified[0];
  if (!candidate) return { success: false, reason: 'no_project_token' };

  const source: GitLabCapabilityCredentialSource =
    candidate.credentialId && candidate.credentialVersion
      ? {
          type: 'project',
          projectId: candidate.projectId,
          credentialId: candidate.credentialId,
          credentialVersion: candidate.credentialVersion,
        }
      : {
          type: 'project',
          projectId: candidate.projectId,
          tokenDigest: await sha256Hex(candidate.token),
        };
  return {
    success: true,
    token: candidate.token,
    instanceUrl: candidate.instanceUrl,
    glabIsOAuth2: false,
    integrationId: candidate.integrationId,
    source,
  };
}
