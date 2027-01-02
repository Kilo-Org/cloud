import { NETWORK_SECRET_LIMITS, type NetworkSecrets } from '@kilocode/worker-utils/network-secrets';
import { mapWithKmsConcurrency } from '@kilocode/encryption';
import type { EnvironmentBuildInput as ProfileBuildInput } from '@kilocode/cloud-agent-profile';
import { cloudAgentEnvelopeKeys, openStoredEnvelope } from '../kms-envelope.js';
import {
  mintNetworkSecretGrants,
  networkSecretEnvironment,
  networkSecretGrantsSchema,
  networkSecretInfrastructureUrls,
  type NetworkSecretGrant,
} from '../network-secrets/grants.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import {
  matchNetworkSecret,
  networkSecretBatchFailure,
  type NetworkSecretAuthority,
} from '../network-secrets/admission.js';
import type { Env } from '../types.js';
import {
  resolvedNetworkSecretSchema,
  type NetworkSecretBatchResolution,
  type NetworkSecretResolution,
} from '../network-secrets/contract.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import {
  batchFailureOutcomes,
  expandNetworkSecretBatchOutcomes,
  planNetworkSecretBatch,
} from '../network-secrets/batch.js';
import type { CheckBuildAuthority } from './build-authority.js';
import type { BuilderRefusal } from './builder-errors.js';
import type { EnvironmentScope } from './reference.js';
import type { EnvironmentBuildTarget } from './target.js';
import { parseBuildInput, type BuildRow, type BuildStore } from './store.js';

export function networkSecretBuildRejection(
  secrets: NetworkSecrets | undefined,
  target: EnvironmentBuildTarget
): 'network_secrets_require_cloudflare' | null {
  return Object.keys(secrets ?? {}).length > 0 && target.provider !== 'cloudflare-containers'
    ? 'network_secrets_require_cloudflare'
    : null;
}

export function buildNetworkSecretGrants(
  environmentId: string,
  input: ProfileBuildInput,
  target: EnvironmentBuildTarget,
  excludedUrls: () => readonly string[]
): string | null {
  if (Object.keys(input.networkSecrets ?? {}).length === 0) return null;
  if (networkSecretBuildRejection(input.networkSecrets, target))
    throw new Error('Network secrets require a Cloudflare builder');
  const repositories = input.reference.repositories ?? [];
  const gitlabUrls = repositories.flatMap(repository =>
    repository.identity.platform === 'gitlab' ? [repository.identity.cloneUrl] : []
  );
  if (input.reference.repository?.platform === 'gitlab')
    gitlabUrls.push(input.reference.repository.cloneUrl);
  const grants = mintNetworkSecretGrants(
    builderCredentialScope(environmentId),
    input.networkSecrets,
    [...excludedUrls(), ...gitlabUrls]
  );
  return JSON.stringify(grants);
}

export function readBuildNetworkSecretGrants(build: Pick<BuildRow, 'network_secret_grants'>) {
  return build.network_secret_grants == null
    ? []
    : networkSecretGrantsSchema.parse(JSON.parse(build.network_secret_grants));
}

export function buildNetworkSecretEnvironment(
  build: Pick<BuildRow, 'network_secret_grants'>
): Record<string, string> {
  return networkSecretEnvironment(readBuildNetworkSecretGrants(build));
}

const NETWORK_SECRET_CACHE_TTL_MS = 5 * 60_000;
// A build carries at most NETWORK_SECRET_LIMITS.MAX_SECRETS grants, so the per-store cache
// holds every envelope the active build can resolve without evicting one before reuse.
const NETWORK_SECRET_CACHE_MAX_SECRETS = NETWORK_SECRET_LIMITS.MAX_SECRETS;

type CachedBuildNetworkSecrets = {
  signature: string;
  grants: ReturnType<typeof readBuildNetworkSecretGrants>;
  reference: EnvironmentScope;
  expiresAt: number;
};

type CachedNetworkSecretValue = {
  value: string;
  expiresAt: number;
};

type BuilderNetworkSecretCache = {
  build: CachedBuildNetworkSecrets | null;
  secrets: Map<string, CachedNetworkSecretValue>;
};

const builderNetworkSecretCaches = new WeakMap<object, BuilderNetworkSecretCache>();

function cacheFor(store: object): BuilderNetworkSecretCache {
  let cache = builderNetworkSecretCaches.get(store);
  if (cache === undefined) {
    cache = { build: null, secrets: new Map() };
    builderNetworkSecretCaches.set(store, cache);
  }
  return cache;
}

function clearCache(cache: BuilderNetworkSecretCache): void {
  cache.build = null;
  cache.secrets.clear();
}

/** Drop a store's cached builder state and decrypted values after a build lifecycle change. */
export function invalidateBuilderNetworkSecretCache(store: object): void {
  builderNetworkSecretCaches.delete(store);
}

function buildSignature(build: BuildRow): string {
  return `${build.id}\0${build.input}\0${build.network_secret_grants ?? ''}`;
}

function readLiveBuilderBuild(input: {
  store: Pick<BuildStore, 'environment' | 'activeBuild'>;
  environmentId: string;
  now: number;
}): (CachedBuildNetworkSecrets & { build: BuildRow }) | null {
  const cache = cacheFor(input.store);
  const environment = input.store.environment();
  if (environment?.environmentId !== input.environmentId || environment.deletedAt !== null) {
    clearCache(cache);
    return null;
  }
  const build = input.store.activeBuild();
  if (
    !build ||
    build.state !== 'preparing' ||
    !build.allocation_id ||
    build.created_at > input.now ||
    build.deadline_at <= input.now
  ) {
    clearCache(cache);
    return null;
  }
  const signature = buildSignature(build);
  const cached = cache.build;
  if (cached && cached.signature === signature && cached.expiresAt > input.now) {
    return { ...cached, build };
  }
  clearCache(cache);
  const record = parseBuildInput(build);
  if (record.target?.provider === 'vercel') return null;
  const grants = readBuildNetworkSecretGrants(build);
  if (grants.length === 0) return null;
  const live: CachedBuildNetworkSecrets = {
    signature,
    grants,
    reference: record.reference,
    expiresAt: Math.min(build.deadline_at, input.now + NETWORK_SECRET_CACHE_TTL_MS),
  };
  cache.build = live;
  return { ...live, build };
}

type EnvelopeSecret = Extract<
  ReturnType<typeof readBuildNetworkSecretGrants>[number],
  { envelope: unknown }
>;

function envelopeCacheKey(secret: EnvelopeSecret): string {
  const { envelope } = secret;
  return 'scheme' in envelope
    ? `${secret.key}\0${envelope.wrappedDek}\0${envelope.ciphertext}\0${envelope.aad}`
    : `${secret.key}\0${envelope.encryptedData}\0${envelope.encryptedDEK}`;
}

function readCachedSecret(
  cache: BuilderNetworkSecretCache,
  key: string,
  now: number
): string | undefined {
  const entry = cache.secrets.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    cache.secrets.delete(key);
    return undefined;
  }
  cache.secrets.delete(key);
  cache.secrets.set(key, entry);
  return entry.value;
}

function writeCachedSecret(
  cache: BuilderNetworkSecretCache,
  key: string,
  value: string,
  expiresAt: number
): void {
  cache.secrets.delete(key);
  cache.secrets.set(key, { value, expiresAt });
  while (cache.secrets.size > NETWORK_SECRET_CACHE_MAX_SECRETS) {
    const oldest = cache.secrets.keys().next().value;
    if (oldest === undefined) break;
    cache.secrets.delete(oldest);
  }
}

function resolvedNetworkSecret(secret: EnvelopeSecret, value: string): NetworkSecretResolution {
  return resolvedNetworkSecretSchema.parse({
    type: 'network',
    key: secret.key,
    allowedHosts: [...secret.allowedHosts],
    locations: [...secret.locations],
    value,
  });
}

export async function resolveBuilderNetworkSecret(input: {
  env: Env;
  store: Pick<BuildStore, 'environment' | 'activeBuild'>;
  environmentId: string;
  physicalSandboxId: string;
  request: { credential: string; outboundContainerId: string; url: string; method: string };
  authority: CheckBuildAuthority;
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
  now?: () => number;
}): Promise<NetworkSecretResolution | null> {
  const alias = parseControlPlaneCredential(input.request.credential);
  if (alias?.purpose !== 'secret') return null;
  const scope = builderCredentialScope(input.environmentId);
  if (alias.sandboxId !== scope) return null;
  const containerId = input.env.SANDBOX_CONTAINERS.idFromName(input.physicalSandboxId).toString();
  if (containerId !== input.request.outboundContainerId) return null;

  const now = (input.now ?? Date.now)();
  const live = readLiveBuilderBuild({
    store: input.store,
    environmentId: input.environmentId,
    now,
  });
  if (!live) return null;
  const authority: NetworkSecretAuthority = {
    userId: live.build.actor_user_id,
    sandboxId: scope,
    provider: 'cloudflare-containers',
    outboundContainerId: containerId,
    preparedAt: live.build.created_at,
    expiresAt: live.build.deadline_at,
    members: [{ sessionId: live.build.id }],
    networkSecrets: live.grants,
  };
  const match = matchNetworkSecret(
    [authority],
    input.request.credential,
    networkSecretInfrastructureUrls(input.env),
    input.request.url
  );
  if (match === null || 'type' in match) return match;
  const { secret } = match;
  if (live.build.allocation_id === null) return null;
  const verdict = await input.authority({
    buildId: live.build.id,
    allocationId: live.build.allocation_id,
    revision: live.build.revision,
    deadlineAt: live.build.deadline_at,
    trigger: live.build.trigger,
    actorUserId: live.build.actor_user_id,
    environmentId: live.reference.environmentId,
    owner: live.reference.owner,
    reference: live.reference,
  });
  if (!verdict.ok) {
    invalidateBuilderNetworkSecretCache(input.store);
    await input.refuse(live.build.id, verdict.reason);
    return null;
  }
  if (!('envelope' in secret)) return null;

  const stillLive = (at: number) => {
    const current = readLiveBuilderBuild({
      store: input.store,
      environmentId: input.environmentId,
      now: at,
    });
    return current && current.signature === live.signature ? current : null;
  };
  const cache = cacheFor(input.store);
  const cacheKey = envelopeCacheKey(secret);
  const cachedAt = (input.now ?? Date.now)();
  const cached = readCachedSecret(cache, cacheKey, cachedAt);
  if (cached !== undefined) {
    if (!stillLive(cachedAt)) return null;
    return resolvedNetworkSecret(secret, cached);
  }

  const keys = cloudAgentEnvelopeKeys(input.env, 'cloud-agent-env');
  // A missing legacy key stays optional until a matched legacy envelope needs it. The key read is
  // awaited first, so the check below also covers the build changing during that read.
  if (keys.legacyPrivateKey && !('scheme' in secret.envelope)) await keys.legacyPrivateKey();
  // A cancelled, stopped or replaced build makes no Cloud KMS call.
  if (!stillLive((input.now ?? Date.now)())) return null;
  const value = await openStoredEnvelope(secret.envelope, keys);
  const afterNow = (input.now ?? Date.now)();
  const current = stillLive(afterNow);
  if (!current) return null;
  const result = resolvedNetworkSecret(secret, value);
  const expiresAt = Math.min(current.build.deadline_at, afterNow + NETWORK_SECRET_CACHE_TTL_MS);
  if (expiresAt > afterNow) writeCachedSecret(cache, cacheKey, value, expiresAt);
  return result;
}

type ResolveBuilderNetworkSecretsInput = {
  env: Env;
  store: Pick<BuildStore, 'environment' | 'activeBuild'>;
  environmentId: string;
  physicalSandboxId: string;
  request: {
    credentials: readonly string[];
    outboundContainerId: string;
    url: string;
    method: string;
  };
  authority: CheckBuildAuthority;
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
  now?: () => number;
};

/**
 * Resolves every presented builder alias against one live build read and one builder authority
 * check. Duplicate aliases share one resolution, matched envelopes open with bounded concurrency,
 * and each alias keeps its own cache entry, liveness checks and failure outcome so presented-order
 * denial and error precedence is preserved.
 */
export async function resolveBuilderNetworkSecrets(
  input: ResolveBuilderNetworkSecretsInput
): Promise<NetworkSecretBatchResolution[]> {
  const originalCredentials = input.request.credentials;
  const plan = planNetworkSecretBatch(originalCredentials);
  if (plan === null) return batchFailureOutcomes(originalCredentials.length);
  const outcomes = await resolveBuilderNetworkSecretBatch({
    ...input,
    request: { ...input.request, credentials: plan.credentials },
  });
  return expandNetworkSecretBatchOutcomes(plan.sources, outcomes, originalCredentials.length);
}

async function resolveBuilderNetworkSecretBatch(
  input: ResolveBuilderNetworkSecretsInput
): Promise<NetworkSecretBatchResolution[]> {
  const credentials = input.request.credentials;
  const outcomes: (NetworkSecretBatchResolution | undefined)[] = new Array<
    NetworkSecretBatchResolution | undefined
  >(credentials.length);
  const scope = builderCredentialScope(input.environmentId);
  const candidates: { index: number; credential: string }[] = [];
  for (const [index, credential] of credentials.entries()) {
    const alias = parseControlPlaneCredential(credential);
    if (alias?.purpose !== 'secret' || alias.sandboxId !== scope) {
      outcomes[index] = { ok: true, result: null };
      continue;
    }
    candidates.push({ index, credential });
  }
  if (candidates.length === 0) return outcomes as NetworkSecretBatchResolution[];
  let containerId: string;
  try {
    containerId = input.env.SANDBOX_CONTAINERS.idFromName(input.physicalSandboxId).toString();
  } catch (error) {
    for (const candidate of candidates) {
      outcomes[candidate.index] = networkSecretBatchFailure(error);
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  const matching = candidates.filter(candidate => {
    if (containerId === input.request.outboundContainerId) return true;
    outcomes[candidate.index] = { ok: true, result: null };
    return false;
  });
  if (matching.length === 0) return outcomes as NetworkSecretBatchResolution[];
  const readNow = input.now ?? Date.now;
  const live = readLiveBuilderBuild({
    store: input.store,
    environmentId: input.environmentId,
    now: readNow(),
  });
  if (!live) {
    for (const candidate of matching) outcomes[candidate.index] = { ok: true, result: null };
    return outcomes as NetworkSecretBatchResolution[];
  }
  const authority: NetworkSecretAuthority = {
    userId: live.build.actor_user_id,
    sandboxId: scope,
    provider: 'cloudflare-containers',
    outboundContainerId: containerId,
    preparedAt: live.build.created_at,
    expiresAt: live.build.deadline_at,
    members: [{ sessionId: live.build.id }],
    networkSecrets: live.grants,
  };
  let excludedUrls: readonly string[];
  try {
    excludedUrls = networkSecretInfrastructureUrls(input.env);
  } catch (error) {
    for (const candidate of matching) {
      outcomes[candidate.index] = networkSecretBatchFailure(error);
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  const liveAllocationId = live.build.allocation_id;
  const toAuthorize: { index: number; secret: NetworkSecretGrant }[] = [];
  for (const candidate of matching) {
    try {
      const match = matchNetworkSecret(
        [authority],
        candidate.credential,
        excludedUrls,
        input.request.url
      );
      if (match === null) {
        outcomes[candidate.index] = { ok: true, result: null };
      } else if ('type' in match) {
        outcomes[candidate.index] = { ok: true, result: match };
      } else if (liveAllocationId === null) {
        outcomes[candidate.index] = { ok: true, result: null };
      } else {
        toAuthorize.push({ index: candidate.index, secret: match.secret });
      }
    } catch (error) {
      outcomes[candidate.index] = networkSecretBatchFailure(error);
    }
  }
  if (toAuthorize.length === 0) return outcomes as NetworkSecretBatchResolution[];
  if (liveAllocationId === null) return outcomes as NetworkSecretBatchResolution[];
  let denied = false;
  try {
    const verdict = await input.authority({
      buildId: live.build.id,
      allocationId: liveAllocationId,
      revision: live.build.revision,
      deadlineAt: live.build.deadline_at,
      trigger: live.build.trigger,
      actorUserId: live.build.actor_user_id,
      environmentId: live.reference.environmentId,
      owner: live.reference.owner,
      reference: live.reference,
    });
    if (!verdict.ok) {
      invalidateBuilderNetworkSecretCache(input.store);
      await input.refuse(live.build.id, verdict.reason);
      denied = true;
    }
  } catch (error) {
    for (const entry of toAuthorize) {
      outcomes[entry.index] = networkSecretBatchFailure(error);
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  if (denied) {
    for (const entry of toAuthorize) outcomes[entry.index] = { ok: true, result: null };
    return outcomes as NetworkSecretBatchResolution[];
  }
  const stillLive = (at: number) => {
    const current = readLiveBuilderBuild({
      store: input.store,
      environmentId: input.environmentId,
      now: at,
    });
    return current && current.signature === live.signature ? current : null;
  };
  const envelopeEntries: { index: number; secret: EnvelopeSecret }[] = [];
  for (const entry of toAuthorize) {
    if (!('envelope' in entry.secret)) {
      outcomes[entry.index] = { ok: true, result: null };
    } else {
      envelopeEntries.push({ index: entry.index, secret: entry.secret });
    }
  }
  if (envelopeEntries.length === 0) return outcomes as NetworkSecretBatchResolution[];
  const cache = cacheFor(input.store);
  const hits: { index: number; secret: EnvelopeSecret; cached: string }[] = [];
  const misses: { index: number; secret: EnvelopeSecret; cacheKey: string }[] = [];
  const cachedAt = readNow();
  for (const entry of envelopeEntries) {
    const cacheKey = envelopeCacheKey(entry.secret);
    let cached: string | undefined;
    try {
      cached = readCachedSecret(cache, cacheKey, cachedAt);
    } catch (error) {
      outcomes[entry.index] = networkSecretBatchFailure(error);
      continue;
    }
    if (cached === undefined) {
      misses.push({ index: entry.index, secret: entry.secret, cacheKey });
    } else {
      hits.push({ index: entry.index, secret: entry.secret, cached });
    }
  }
  if (hits.length === 0 && misses.length === 0) return outcomes as NetworkSecretBatchResolution[];
  let checkedLive = false;
  if (hits.length > 0) {
    let current: ReturnType<typeof stillLive> = null;
    try {
      current = stillLive(cachedAt);
    } catch (error) {
      for (const entry of hits) outcomes[entry.index] = networkSecretBatchFailure(error);
      for (const miss of misses) outcomes[miss.index] = networkSecretBatchFailure(error);
      return outcomes as NetworkSecretBatchResolution[];
    }
    if (!current) {
      for (const entry of hits) outcomes[entry.index] = { ok: true, result: null };
      for (const miss of misses) outcomes[miss.index] = { ok: true, result: null };
      return outcomes as NetworkSecretBatchResolution[];
    }
    checkedLive = true;
    for (const entry of hits) {
      try {
        outcomes[entry.index] = {
          ok: true,
          result: resolvedNetworkSecret(entry.secret, entry.cached),
        };
      } catch (error) {
        outcomes[entry.index] = networkSecretBatchFailure(error);
      }
    }
  }
  if (misses.length === 0) return outcomes as NetworkSecretBatchResolution[];
  let keys: ReturnType<typeof cloudAgentEnvelopeKeys>;
  try {
    keys = cloudAgentEnvelopeKeys(input.env, 'cloud-agent-env');
  } catch (error) {
    for (const miss of misses) outcomes[miss.index] = networkSecretBatchFailure(error);
    return outcomes as NetworkSecretBatchResolution[];
  }
  if (keys.legacyPrivateKey && misses.some(miss => !('scheme' in miss.secret.envelope))) {
    checkedLive = false;
    try {
      await keys.legacyPrivateKey();
    } catch (error) {
      const remaining: typeof misses = [];
      for (const miss of misses) {
        if ('scheme' in miss.secret.envelope) remaining.push(miss);
        else outcomes[miss.index] = networkSecretBatchFailure(error);
      }
      misses.length = 0;
      misses.push(...remaining);
    }
  }
  if (misses.length === 0) return outcomes as NetworkSecretBatchResolution[];
  if (!checkedLive) {
    try {
      if (!stillLive(readNow())) {
        for (const miss of misses) outcomes[miss.index] = { ok: true, result: null };
        return outcomes as NetworkSecretBatchResolution[];
      }
    } catch (error) {
      for (const miss of misses) outcomes[miss.index] = networkSecretBatchFailure(error);
      return outcomes as NetworkSecretBatchResolution[];
    }
  }
  const opened = await mapWithKmsConcurrency(misses, async miss => {
    try {
      return {
        miss,
        ok: true as const,
        value: await openStoredEnvelope(miss.secret.envelope, keys),
      };
    } catch (error) {
      return { miss, ok: false as const, error };
    }
  });
  const openedOk: { miss: (typeof misses)[number]; value: string }[] = [];
  for (const entry of opened) {
    if (!entry.ok) {
      outcomes[entry.miss.index] = networkSecretBatchFailure(entry.error);
      continue;
    }
    openedOk.push({ miss: entry.miss, value: entry.value });
  }
  if (openedOk.length === 0) return outcomes as NetworkSecretBatchResolution[];
  const afterNow = readNow();
  let current: ReturnType<typeof stillLive> = null;
  try {
    current = stillLive(afterNow);
  } catch (error) {
    for (const entry of openedOk) {
      outcomes[entry.miss.index] = networkSecretBatchFailure(error);
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  if (!current) {
    for (const entry of openedOk) outcomes[entry.miss.index] = { ok: true, result: null };
    return outcomes as NetworkSecretBatchResolution[];
  }
  const expiresAt = Math.min(current.build.deadline_at, afterNow + NETWORK_SECRET_CACHE_TTL_MS);
  for (const entry of openedOk) {
    try {
      const result = resolvedNetworkSecret(entry.miss.secret, entry.value);
      if (expiresAt > afterNow)
        writeCachedSecret(cache, entry.miss.cacheKey, entry.value, expiresAt);
      outcomes[entry.miss.index] = { ok: true, result };
    } catch (error) {
      outcomes[entry.miss.index] = networkSecretBatchFailure(error);
    }
  }
  return outcomes as NetworkSecretBatchResolution[];
}
