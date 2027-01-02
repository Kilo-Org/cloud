import 'server-only';

import {
  sshEd25519PublicKeyFromSpkiDer,
  sshP384PublicKeyFromSpkiDer,
} from '@kilocode/encryption/ssh-signing';
import { withTimeout } from '@kilocode/worker-utils/timeout';
import { getVercelOidcToken } from '@vercel/oidc';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  AwsRequestError,
  awsRoleArnAccountId,
  readStsCredentials,
  awsRegion,
  type AwsFetch,
  type AwsCredentials,
} from '@kilocode/worker-utils/aws-client';
import {
  createAwsKmsClient,
  KMS_P384_KEY_SPEC,
  parseKmsKeyArn,
  type AwsKmsClient,
  type KmsSigningKeySpec,
} from '@kilocode/worker-utils/aws-kms';

const SIGNING_KEY_TAGS = [
  { TagKey: 'kilo:service', TagValue: 'git-token-service' },
  { TagKey: 'kilo:purpose', TagValue: 'github-commit-signing' },
] as const;
const KEY_DESCRIPTION = 'Kilo Cloud Agent GitHub commit signing key (git-token-service)';
const SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const STS_REFRESH_MARGIN_MS = 60_000;
const MAX_SESSION_TTL_MS = 840_000;
const MAX_SESSION_ENTRIES = 8;
const STS_TOKEN_REJECTION_CODES = new Set([
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'UnrecognizedClientException',
]);

type StsSession = {
  credentials: AwsCredentials;
  refreshAt: number;
  createdAt: number;
  defaultClient?: AwsKmsClient;
};

const stsSessions = new Map<string, StsSession>();
const stsInFlight = new Map<string, Promise<StsSession>>();
let stsCacheGeneration = 0;

/** Explicit invalidation for the module-level STS session cache (also used for test isolation). */
export function clearGitHubSigningKeySessionCache(): void {
  stsCacheGeneration++;
  stsSessions.clear();
  stsInFlight.clear();
}

function isStsTokenRejection(code: string): boolean {
  return STS_TOKEN_REJECTION_CODES.has(code);
}

function evictStsSessionIfCurrent(key: string, session: StsSession): void {
  if (stsSessions.get(key) === session) stsSessions.delete(key);
}

function storeStsSession(key: string, session: StsSession): void {
  const now = Date.now();
  stsSessions.delete(key);
  for (const [candidateKey, candidate] of stsSessions) {
    if (candidate.refreshAt <= now) stsSessions.delete(candidateKey);
  }
  while (stsSessions.size >= MAX_SESSION_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestCreatedAt = Infinity;
    for (const [candidateKey, candidate] of stsSessions) {
      if (candidate.createdAt < oldestCreatedAt) {
        oldestCreatedAt = candidate.createdAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey === undefined) break;
    stsSessions.delete(oldestKey);
  }
  stsSessions.set(key, session);
}

async function exchangeStsSession(
  region: string,
  roleArn: string,
  fetchImpl: (request: Request, init?: RequestInit) => Promise<Response>
): Promise<StsSession> {
  const token = await withTimeout(getVercelOidcToken(), 5_000, 'OIDC timeout').catch(() => '');
  if (!token) throw new GitHubSigningKeyKmsError('OidcTokenUnavailable');
  try {
    const request = new Request(`https://sts.${region}.amazonaws.com/`, {
      method: 'POST',
      body: new URLSearchParams({
        Action: 'AssumeRoleWithWebIdentity',
        Version: '2011-06-15',
        RoleArn: roleArn,
        RoleSessionName: 'git-signing-key-manager',
        DurationSeconds: '900',
        WebIdentityToken: token,
      }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    const response = await fetchImpl(request, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubSigningKeyKmsError('WebIdentityRejected');
    }
    const credentials = await readStsCredentials(response);
    const now = Date.now();
    const expiresRefreshAt = (credentials.expiresAt ?? 0) - STS_REFRESH_MARGIN_MS;
    if (expiresRefreshAt <= now) throw new GitHubSigningKeyKmsError('InvalidCredentialsResponse');
    return {
      credentials,
      refreshAt: Math.min(expiresRefreshAt, now + MAX_SESSION_TTL_MS),
      createdAt: now,
    };
  } catch (error) {
    if (error instanceof GitHubSigningKeyKmsError) throw error;
    throw new GitHubSigningKeyKmsError('WebIdentityExchangeFailed');
  }
}

async function resolveStsSession(
  key: string,
  region: string,
  roleArn: string,
  fetchImpl: (request: Request, init?: RequestInit) => Promise<Response>
): Promise<StsSession> {
  const existing = stsSessions.get(key);
  if (existing && Date.now() < existing.refreshAt) return existing;
  if (existing) stsSessions.delete(key);
  const pending = stsInFlight.get(key);
  if (pending) return pending;
  const generation = stsCacheGeneration;
  const promise = exchangeStsSession(region, roleArn, fetchImpl).then(session => {
    if (generation === stsCacheGeneration) storeStsSession(key, session);
    return session;
  });
  stsInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (stsInFlight.get(key) === promise) stsInFlight.delete(key);
  }
}

/** Fixed, non-sensitive failure classification for KMS signing key management. */
export class GitHubSigningKeyKmsError extends Error {
  constructor(
    readonly code: string,
    readonly unregisteredKeyArn?: string
  ) {
    super(`github signing key KMS error: ${code}`);
    this.name = 'GitHubSigningKeyKmsError';
  }
}

export type GitHubSigningKeyManager = {
  createKey(): Promise<{ keyArn: string; publicKey: string }>;
  /**
   * Returns `scheduled` on success or `already_unavailable` when KMS reports the key is missing.
   * Throws on other failures, including KMSInvalidStateException, so cleanup can retry.
   */
  scheduleKeyDeletion(keyArn: string): Promise<'scheduled' | 'already_unavailable'>;
};

function safeCode(code: string, fallback: string): string {
  return SAFE_CODE_PATTERN.test(code) ? code : fallback;
}

function terminalDeletionCode(code: string): boolean {
  return code === 'NotFoundException';
}

function kmsErrorFromAws(error: unknown): GitHubSigningKeyKmsError {
  if (error instanceof AwsRequestError) {
    const code = safeCode(error.code, 'KmsRequestFailed');
    return new GitHubSigningKeyKmsError(code);
  }
  if (error instanceof GitHubSigningKeyKmsError) return error;
  return new GitHubSigningKeyKmsError('KmsRequestFailed');
}

/** Vercel supplies the invocation identity for both user requests and scheduled cleanup. */
export function createGitHubSigningKeyManager(
  options: { fetch?: AwsFetch; keySpec?: KmsSigningKeySpec } = {}
): GitHubSigningKeyManager {
  // Step 2 CNSA 1.0 default flip (#17926 P-384 signing support is live in production).
  // Existing Ed25519 user keys keep signing via git-token-service without rotation disruption.
  const keySpec = options.keySpec ?? KMS_P384_KEY_SPEC;
  let region: string;
  try {
    region = awsRegion(getEnvVariable('GITHUB_COMMIT_SIGNING_KMS_REGION').trim());
  } catch {
    throw new GitHubSigningKeyKmsError('KmsRegionNotConfigured');
  }
  const roleArn = getEnvVariable('GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN')?.trim() ?? '';
  const roleAccountId = awsRoleArnAccountId(roleArn);
  if (!roleAccountId) throw new GitHubSigningKeyKmsError('InvalidKeyAdminRole');
  const cacheKey = `${region}\u0000${roleArn}`;
  let boundCustomClient: { session: StsSession; client: AwsKmsClient } | undefined;

  async function resolveClient(): Promise<{ client: AwsKmsClient; session: StsSession }> {
    const session = await resolveStsSession(cacheKey, region, roleArn, options.fetch ?? fetch);
    if (options.fetch) {
      if (!boundCustomClient || boundCustomClient.session !== session) {
        boundCustomClient = {
          session,
          client: createAwsKmsClient({ credentials: session.credentials, fetch: options.fetch }),
        };
      }
      return { client: boundCustomClient.client, session };
    }
    session.defaultClient ??= createAwsKmsClient({ credentials: session.credentials });
    return { client: session.defaultClient, session };
  }

  function assertKeyScope(keyArn: string): void {
    let fields: ReturnType<typeof parseKmsKeyArn>;
    try {
      fields = parseKmsKeyArn(keyArn);
    } catch {
      throw new GitHubSigningKeyKmsError('InvalidKmsKeyArn');
    }
    if (fields.accountId !== roleAccountId || fields.region !== region) {
      throw new GitHubSigningKeyKmsError('KmsKeyNotAllowed');
    }
  }

  async function schedule(keyArn: string): Promise<'scheduled' | 'already_unavailable'> {
    assertKeyScope(keyArn);
    const { client, session } = await resolveClient();
    try {
      await client.scheduleKeyDeletion(keyArn, 7);
      return 'scheduled';
    } catch (error) {
      const mapped = kmsErrorFromAws(error);
      if (isStsTokenRejection(mapped.code)) evictStsSessionIfCurrent(cacheKey, session);
      if (terminalDeletionCode(mapped.code)) return 'already_unavailable';
      throw mapped;
    }
  }

  return {
    async createKey() {
      const { client, session } = await resolveClient();
      let keyArn: string;
      try {
        const created = await client.createSigningKey(keySpec, {
          region,
          description: KEY_DESCRIPTION,
          tags: [...SIGNING_KEY_TAGS],
        });
        keyArn = created.keyArn;
        assertKeyScope(keyArn);
      } catch (error) {
        const mapped = kmsErrorFromAws(error);
        if (isStsTokenRejection(mapped.code)) evictStsSessionIfCurrent(cacheKey, session);
        throw mapped;
      }
      try {
        const publicKey = await client.getSigningPublicKey(keySpec, keyArn);
        assertKeyScope(publicKey.keyArn);
        const convert =
          keySpec === KMS_P384_KEY_SPEC
            ? sshP384PublicKeyFromSpkiDer
            : sshEd25519PublicKeyFromSpkiDer;
        return { keyArn, publicKey: await convert(publicKey.publicKeyDer) };
      } catch (error) {
        const mapped = kmsErrorFromAws(error);
        if (isStsTokenRejection(mapped.code)) evictStsSessionIfCurrent(cacheKey, session);
        // The caller records the unused key durably before scheduling deletion.
        throw new GitHubSigningKeyKmsError(mapped.code, keyArn);
      }
    },
    scheduleKeyDeletion: schedule,
  };
}

export function getGitHubSigningKeyManager(): GitHubSigningKeyManager {
  return createGitHubSigningKeyManager();
}
