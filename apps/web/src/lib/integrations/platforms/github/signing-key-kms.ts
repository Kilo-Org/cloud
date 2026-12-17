import 'server-only';

import { sshEd25519PublicKeyFromSpkiDer } from '@kilocode/encryption/ssh-signing';
import { withTimeout } from '@kilocode/worker-utils/timeout';
import { getVercelOidcToken } from '@vercel/oidc';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  AwsRequestError,
  readStsCredentials,
  awsRegion,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import {
  createAwsKmsClient,
  parseKmsKeyArn,
  type AwsKmsClient,
} from '@kilocode/worker-utils/aws-kms';

const ROLE_ARN_PATTERN = /^arn:aws:iam::([0-9]{12}):role\/[A-Za-z0-9+=,.@_/-]+$/;
const SIGNING_KEY_TAGS = [
  { TagKey: 'kilo:service', TagValue: 'git-token-service' },
  { TagKey: 'kilo:purpose', TagValue: 'github-commit-signing' },
] as const;
const KEY_DESCRIPTION = 'Kilo Cloud Agent GitHub commit signing key (git-token-service)';
const SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;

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
  options: { fetch?: AwsFetch } = {}
): GitHubSigningKeyManager {
  let region: string;
  try {
    region = awsRegion(getEnvVariable('GITHUB_COMMIT_SIGNING_KMS_REGION').trim());
  } catch {
    throw new GitHubSigningKeyKmsError('KmsRegionNotConfigured');
  }
  const roleArn = getEnvVariable('GITHUB_COMMIT_SIGNING_KMS_WEB_ROLE_ARN')?.trim() ?? '';
  const roleAccountId = ROLE_ARN_PATTERN.exec(roleArn)?.[1];
  if (!roleAccountId) throw new GitHubSigningKeyKmsError('InvalidKeyAdminRole');

  // One manager serves at most one request or cleanup batch.
  let session: { client: AwsKmsClient; refreshAt: number } | undefined;
  async function resolveClient() {
    if (session && Date.now() < session.refreshAt) return session.client;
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
      const response = await (options.fetch ?? fetch)(request);
      if (!response.ok) {
        await response.body?.cancel();
        throw new GitHubSigningKeyKmsError('WebIdentityRejected');
      }
      const credentials = await readStsCredentials(response);
      const refreshAt = (credentials.expiresAt ?? 0) - 60_000;
      if (refreshAt <= Date.now()) throw new GitHubSigningKeyKmsError('InvalidCredentialsResponse');
      session = { client: createAwsKmsClient({ credentials, fetch: options.fetch }), refreshAt };
      return session.client;
    } catch (error) {
      if (error instanceof GitHubSigningKeyKmsError) throw error;
      throw new GitHubSigningKeyKmsError('WebIdentityExchangeFailed');
    }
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
    const client = await resolveClient();
    try {
      await client.scheduleKeyDeletion(keyArn, 7);
      return 'scheduled';
    } catch (error) {
      const mapped = kmsErrorFromAws(error);
      if (terminalDeletionCode(mapped.code)) return 'already_unavailable';
      throw mapped;
    }
  }

  return {
    async createKey() {
      const client = await resolveClient();
      let keyArn: string;
      try {
        const created = await client.createEd25519SigningKey({
          region,
          description: KEY_DESCRIPTION,
          tags: [...SIGNING_KEY_TAGS],
        });
        keyArn = created.keyArn;
        assertKeyScope(keyArn);
      } catch (error) {
        throw kmsErrorFromAws(error);
      }
      try {
        const publicKey = await client.getEd25519PublicKey(keyArn);
        assertKeyScope(publicKey.keyArn);
        return {
          keyArn,
          publicKey: await sshEd25519PublicKeyFromSpkiDer(publicKey.publicKeyDer),
        };
      } catch (error) {
        // The caller records the unused key durably before scheduling deletion.
        throw new GitHubSigningKeyKmsError(kmsErrorFromAws(error).code, keyArn);
      }
    },
    scheduleKeyDeletion: schedule,
  };
}

export function getGitHubSigningKeyManager(): GitHubSigningKeyManager {
  return createGitHubSigningKeyManager();
}
