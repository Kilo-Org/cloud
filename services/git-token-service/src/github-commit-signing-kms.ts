import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  SshSigningError,
  signGitCommitSshSigWithRawSigner,
} from '@kilocode/encryption/ssh-signing';
import {
  AwsRequestError,
  assumeAwsRole,
  awsCredentialsSchema,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import { createAwsKmsClient, parseKmsKeyArn } from '@kilocode/worker-utils/aws-kms';
import { readGitTokenServiceSecret, type GitTokenServiceSecretsEnv } from './secrets.js';

export type KmsCommitSigningFailureReason =
  | 'key_unavailable'
  | 'key_mismatch'
  | 'signing_unavailable';

export class KmsCommitSigningError extends Error {
  constructor(
    readonly reason: KmsCommitSigningFailureReason,
    readonly errorCode: string
  ) {
    super(`commit signing failed: ${reason}`);
    this.name = 'KmsCommitSigningError';
  }
}

export type KmsCommitSigner = {
  signCommit(
    input: {
      keyArn: string;
      publicKey: string;
      commitBytes: Uint8Array;
    },
    options?: { signal?: AbortSignal }
  ): Promise<string>;
};

/** One shared deadline for the whole KMS path (secrets, role assumption and signing),
 * below the sandbox shim's 15-second HTTP timeout so Git receives a typed refusal. */
export const COMMIT_SIGNING_KMS_BUDGET_MS = 10_000;

const SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;

function safeCode(code: string, fallback: string): string {
  return SAFE_CODE_PATTERN.test(code) ? code : fallback;
}

function mapKmsRequestError(error: AwsRequestError): KmsCommitSigningError {
  const code = safeCode(error.code, 'KmsRequestFailed');
  if (
    code === 'DisabledException' ||
    code === 'KMSInvalidStateException' ||
    code === 'NotFoundException' ||
    code === 'InvalidKeyUsageException'
  ) {
    return new KmsCommitSigningError('key_unavailable', code);
  }
  return new KmsCommitSigningError('signing_unavailable', code);
}

/**
 * Builds the KMS commit signer from a raw Ed25519 signing operation. The signer validates
 * the stored key ARN before any KMS call: only keys in the configured signing account
 * (and optionally region) are allowed, so a foreign/customer-account key reference can never
 * be used. The signed SSHSIG armor is produced only after the raw signature verifies against
 * the stored public key.
 */
export function createKmsCommitSigner(input: {
  allowedAccountId: string;
  allowedRegion?: string;
  signEd25519: (
    keyArn: string,
    message: Uint8Array,
    options?: { signal?: AbortSignal }
  ) => Promise<Uint8Array>;
}): KmsCommitSigner {
  if (!/^[0-9]{12}$/.test(input.allowedAccountId)) {
    throw new KmsCommitSigningError('signing_unavailable', 'InvalidSigningAccount');
  }
  return {
    async signCommit({ keyArn, publicKey, commitBytes }, options) {
      let fields: ReturnType<typeof parseKmsKeyArn>;
      try {
        fields = parseKmsKeyArn(keyArn);
      } catch {
        throw new KmsCommitSigningError('key_unavailable', 'InvalidKmsKeyArn');
      }
      if (fields.accountId !== input.allowedAccountId) {
        throw new KmsCommitSigningError('key_unavailable', 'KmsKeyNotAllowed');
      }
      if (input.allowedRegion !== undefined && fields.region !== input.allowedRegion) {
        throw new KmsCommitSigningError('key_unavailable', 'KmsKeyNotAllowed');
      }
      try {
        return await signGitCommitSshSigWithRawSigner(publicKey, commitBytes, message =>
          input.signEd25519(keyArn, message, options)
        );
      } catch (error) {
        if (options?.signal?.aborted) throw deadlineExceeded();
        if (error instanceof KmsCommitSigningError) throw error;
        if (error instanceof AwsRequestError) throw mapKmsRequestError(error);
        if (error instanceof SshSigningError) {
          if (error.reason === 'invalid_public_key') {
            throw new KmsCommitSigningError('key_unavailable', 'InvalidPublicKey');
          }
          if (error.reason === 'key_mismatch') {
            throw new KmsCommitSigningError('key_mismatch', 'KmsKeyMismatch');
          }
          throw new KmsCommitSigningError('signing_unavailable', 'SigningFailed');
        }
        throw new KmsCommitSigningError('signing_unavailable', 'SigningFailed');
      }
    },
  };
}

const ROLE_ARN_PATTERN = /^arn:aws:iam::([0-9]{12}):role\/[A-Za-z0-9+=,.@_/-]+$/;

type SignerCache = {
  cacheKey: string;
  signer: KmsCommitSigner;
  expiresAt: number;
};

let signerCache: SignerCache | undefined;

function deadlineExceeded(): KmsCommitSigningError {
  return new KmsCommitSigningError('signing_unavailable', 'KmsDeadlineExceeded');
}

/** Rejects a pending promise when the shared request deadline aborts. */
function withinDeadline<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(deadlineExceeded());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(deadlineExceeded());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Production signer: reads the signer STS credentials and role once per credential rotation,
 * assumes the role, caches the derived KMS client in this isolate, and maps every failure to
 * a fixed reason plus bounded error code. The optional signal is a shared request deadline
 * that bounds secret/cache reads, role assumption and later signing together. No credential,
 * ARN, commit or AWS message is logged.
 */
export async function createGitHubCommitSignerFromEnv(
  env: GitTokenServiceSecretsEnv,
  ctx?: SecretsExecutionContext,
  fetchImpl?: AwsFetch,
  signal?: AbortSignal
): Promise<KmsCommitSigner> {
  let rawCredentials: string;
  let roleArn: string;
  try {
    [rawCredentials, roleArn] = await withinDeadline(
      Promise.all([
        readGitTokenServiceSecret(env, 'GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS', ctx),
        readGitTokenServiceSecret(env, 'GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN', ctx),
      ]),
      signal
    );
  } catch (error) {
    if (error instanceof KmsCommitSigningError) throw error;
    throw new KmsCommitSigningError('signing_unavailable', 'KmsConfigurationUnavailable');
  }
  const roleMatch = ROLE_ARN_PATTERN.exec(roleArn);
  if (!roleMatch) {
    throw new KmsCommitSigningError('signing_unavailable', 'InvalidSignerRole');
  }
  let bootstrap: AwsCredentials;
  try {
    const parsed = awsCredentialsSchema.safeParse(JSON.parse(rawCredentials));
    if (!parsed.success) {
      throw new KmsCommitSigningError('signing_unavailable', 'InvalidSignerCredentials');
    }
    bootstrap = parsed.data;
  } catch (error) {
    if (error instanceof KmsCommitSigningError) throw error;
    throw new KmsCommitSigningError('signing_unavailable', 'InvalidSignerCredentials');
  }

  const cacheKey = `${roleArn}\n${rawCredentials}`;
  const now = Date.now();
  if (
    signerCache &&
    signerCache.cacheKey === cacheKey &&
    signerCache.expiresAt > now + 5 * 60_000
  ) {
    return signerCache.signer;
  }

  let assumed: AwsCredentials;
  try {
    assumed = await assumeAwsRole({
      credentials: bootstrap,
      region: 'us-east-1',
      roleArn,
      fetch: fetchImpl,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw deadlineExceeded();
    throw new KmsCommitSigningError(
      'signing_unavailable',
      error instanceof AwsRequestError
        ? safeCode(error.code, 'AssumeRoleFailed')
        : 'AssumeRoleFailed'
    );
  }
  const kms = createAwsKmsClient({ credentials: assumed, fetch: fetchImpl });
  const signer = createKmsCommitSigner({
    allowedAccountId: roleMatch[1],
    signEd25519: (keyArn, message, options) => kms.signEd25519(keyArn, message, options),
  });
  signerCache = {
    cacheKey,
    signer,
    expiresAt: assumed.expiresAt ?? Date.now() + 60 * 60_000,
  };
  return signer;
}
