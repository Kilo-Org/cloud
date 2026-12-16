import 'server-only';

import { sshEd25519PublicKeyFromSpkiDer } from '@kilocode/encryption/ssh-signing';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  AwsRequestError,
  assumeAwsRole,
  awsCredentialsSchema,
  awsRegion,
  type AwsCredentials,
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
    readonly retryable: boolean
  ) {
    super(`github signing key KMS error: ${code}`);
    this.name = 'GitHubSigningKeyKmsError';
  }
}

export type GitHubSigningKeyManager = {
  createKey(): Promise<{ keyArn: string; publicKey: string }>;
  /** Returns `scheduled` or `already_unavailable` for a key that is already pending deletion or gone. */
  scheduleKeyDeletion(keyArn: string): Promise<'scheduled' | 'already_unavailable'>;
};

function safeCode(code: string, fallback: string): string {
  return SAFE_CODE_PATTERN.test(code) ? code : fallback;
}

function terminalDeletionCode(code: string): boolean {
  return code === 'NotFoundException' || code === 'KMSInvalidStateException';
}

function kmsErrorFromAws(error: unknown): GitHubSigningKeyKmsError {
  if (error instanceof AwsRequestError) {
    const code = safeCode(error.code, 'KmsRequestFailed');
    return new GitHubSigningKeyKmsError(code, !terminalDeletionCode(code));
  }
  if (error instanceof GitHubSigningKeyKmsError) return error;
  return new GitHubSigningKeyKmsError('KmsRequestFailed', true);
}

/**
 * Web's KMS key management client. It holds only CreateKey/GetPublicKey/TagResource/
 * ScheduleKeyDeletion permissions in the role; it never has kms:Sign. Credentials come
 * from STS workload secrets and never reach the browser.
 */
export function createGitHubSigningKeyManager(
  options: { fetch?: AwsFetch } = {}
): GitHubSigningKeyManager {
  const regionValue = getEnvVariable('GITHUB_COMMIT_SIGNING_KMS_REGION')?.trim() ?? '';
  let region: string;
  try {
    region = awsRegion(regionValue);
  } catch {
    throw new GitHubSigningKeyKmsError('KmsRegionNotConfigured', false);
  }

  let clientPromise:
    | Promise<{
        client: AwsKmsClient;
        roleAccountId: string;
      }>
    | undefined;

  async function resolveClient() {
    if (clientPromise) return clientPromise;
    clientPromise = (async () => {
      let credentialsRaw: string;
      let roleArn: string;
      try {
        [credentialsRaw, roleArn] = await readServerSecrets([
          'GITHUB_COMMIT_SIGNING_KMS_KEY_ADMIN_CREDENTIALS',
          'GITHUB_COMMIT_SIGNING_KMS_KEY_ADMIN_ROLE_ARN',
        ]);
      } catch {
        throw new GitHubSigningKeyKmsError('KmsConfigurationUnavailable', true);
      }
      const roleMatch = ROLE_ARN_PATTERN.exec(roleArn);
      if (!roleMatch) throw new GitHubSigningKeyKmsError('InvalidKeyAdminRole', false);
      let bootstrap: AwsCredentials;
      try {
        const parsed = awsCredentialsSchema.safeParse(JSON.parse(credentialsRaw));
        if (!parsed.success) throw new Error('invalid');
        bootstrap = parsed.data;
      } catch {
        throw new GitHubSigningKeyKmsError('InvalidKeyAdminCredentials', false);
      }
      let assumed: AwsCredentials;
      try {
        assumed = await assumeAwsRole({
          credentials: bootstrap,
          region,
          roleArn,
          fetch: options.fetch,
        });
      } catch (error) {
        throw kmsErrorFromAws(error);
      }
      return {
        client: createAwsKmsClient({ credentials: assumed, fetch: options.fetch }),
        roleAccountId: roleMatch[1],
      };
    })();
    try {
      return await clientPromise;
    } catch (error) {
      clientPromise = undefined;
      throw error;
    }
  }

  function assertKeyAccount(keyArn: string, roleAccountId: string, requireRegion: boolean): void {
    let fields: ReturnType<typeof parseKmsKeyArn>;
    try {
      fields = parseKmsKeyArn(keyArn);
    } catch {
      throw new GitHubSigningKeyKmsError('InvalidKmsKeyArn', false);
    }
    if (fields.accountId !== roleAccountId || (requireRegion && fields.region !== region)) {
      throw new GitHubSigningKeyKmsError('KmsKeyNotAllowed', false);
    }
  }

  async function schedule(keyArn: string): Promise<'scheduled' | 'already_unavailable'> {
    const { client, roleAccountId } = await resolveClient();
    assertKeyAccount(keyArn, roleAccountId, false);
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
      const { client, roleAccountId } = await resolveClient();
      let keyArn: string;
      try {
        const created = await client.createEd25519SigningKey({
          region,
          description: KEY_DESCRIPTION,
          tags: [...SIGNING_KEY_TAGS],
        });
        keyArn = created.keyArn;
        assertKeyAccount(keyArn, roleAccountId, true);
      } catch (error) {
        throw kmsErrorFromAws(error);
      }
      try {
        const publicKey = await client.getEd25519PublicKey(keyArn);
        assertKeyAccount(publicKey.keyArn, roleAccountId, true);
        return {
          keyArn,
          publicKey: await sshEd25519PublicKeyFromSpkiDer(publicKey.publicKeyDer),
        };
      } catch (error) {
        // The KMS key exists; try to retire it so a failed response does not leak a key.
        await schedule(keyArn).catch(() => undefined);
        throw kmsErrorFromAws(error);
      }
    },
    scheduleKeyDeletion: schedule,
  };
}

export function getGitHubSigningKeyManager(): GitHubSigningKeyManager {
  return createGitHubSigningKeyManager();
}
