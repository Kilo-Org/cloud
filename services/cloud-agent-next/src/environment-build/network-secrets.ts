import { NETWORK_SECRET_LIMITS, type NetworkSecrets } from '@kilocode/worker-utils/network-secrets';
import type { EnvironmentBuildInput as ProfileBuildInput } from '@kilocode/cloud-agent-profile';
import { cloudAgentEnvelopeKeys, openStoredEnvelope } from '../kms-envelope.js';
import {
  mintNetworkSecretGrants,
  networkSecretEnvironment,
  networkSecretGrantsSchema,
  networkSecretInfrastructureUrls,
} from '../network-secrets/grants.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { matchNetworkSecret, type NetworkSecretAuthority } from '../network-secrets/admission.js';
import type { Env } from '../types.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  resolvedNetworkSecretSchema,
  type NetworkSecretResolution,
} from '../network-secrets/contract.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { resolveBuildAuthorityChecker, type BuildAuthoritySource } from './build-authority.js';
import type { BuilderRefusal } from './builder-errors.js';
import type { EnvironmentBuildTarget } from './target.js';
import { parseBuildInput, type BuildInputRecord, type BuildRow, type BuildStore } from './store.js';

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
  reference: BuildInputRecord['reference'];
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

type BuilderNetworkSecretAuthorityDeps = BuildAuthoritySource & {
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
};

export async function resolveBuilderNetworkSecret(
  input: {
    env: Env;
    /** The invocation's context, for a secret read's bundle revalidation. */
    ctx?: SecretsExecutionContext;
    store: Pick<BuildStore, 'environment' | 'activeBuild'>;
    environmentId: string;
    physicalSandboxId: string;
    request: { credential: string; outboundContainerId: string; url: string; method: string };
    now?: () => number;
  } & BuilderNetworkSecretAuthorityDeps
): Promise<NetworkSecretResolution | null> {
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
  if (!('envelope' in secret)) return null;

  const checkAuthority = resolveBuildAuthorityChecker(input);
  const subject = {
    buildId: live.build.id,
    allocationId: live.build.allocation_id ?? '',
    environmentId: input.environmentId,
    owner: live.reference.owner,
    actorUserId: live.build.actor_user_id,
    trigger: live.build.trigger,
    revision: live.build.revision,
    deadlineAt: live.build.deadline_at,
    reference: live.reference,
  };
  const denyAuthority = async (reason: BuilderRefusal): Promise<null> => {
    invalidateBuilderNetworkSecretCache(input.store);
    await input.refuse(live.build.id, reason);
    return null;
  };

  const stillLive = (at: number) => {
    const current = readLiveBuilderBuild({
      store: input.store,
      environmentId: input.environmentId,
      now: at,
    });
    return current && current.signature === live.signature ? current : null;
  };
  // Live PostgreSQL authority is checked before returning a cached secret or consulting KMS.
  const verdict = await checkAuthority(subject);
  if (!verdict.ok) return denyAuthority(verdict.reason);
  // Authority I/O can outlast the local build; recheck liveness and the clock before serving or
  // decrypting anything.
  const afterAuthorityNow = (input.now ?? Date.now)();
  if (!stillLive(afterAuthorityNow)) return null;

  const cache = cacheFor(input.store);
  const cacheKey = envelopeCacheKey(secret);
  const cached = readCachedSecret(cache, cacheKey, afterAuthorityNow);
  if (cached !== undefined) return resolvedNetworkSecret(secret, cached);

  const keys = cloudAgentEnvelopeKeys(input.env, 'cloud-agent-env', () =>
    readCloudAgentNextSecret(input.env, 'AGENT_ENV_VARS_PRIVATE_KEY', input.ctx).catch(
      () => undefined
    )
  );
  // A missing legacy key stays optional until a matched legacy envelope needs it. The key read is
  // awaited first, so the check below also covers the build changing during that read.
  if (!('scheme' in secret.envelope)) await keys.legacyPrivateKey();
  // A cancelled, stopped or replaced build makes no Cloud KMS call.
  if (!stillLive((input.now ?? Date.now)())) return null;
  const value = await openStoredEnvelope(secret.envelope, keys);
  // Revalidate fresh authority and local liveness after decryption before caching or returning.
  const fresh = await checkAuthority(subject, { fresh: true });
  if (!fresh.ok) return denyAuthority(fresh.reason);
  const afterNow = (input.now ?? Date.now)();
  const current = stillLive(afterNow);
  if (!current) return null;
  const result = resolvedNetworkSecret(secret, value);
  const expiresAt = Math.min(current.build.deadline_at, afterNow + NETWORK_SECRET_CACHE_TTL_MS);
  if (expiresAt > afterNow) writeCachedSecret(cache, cacheKey, value, expiresAt);
  return result;
}
