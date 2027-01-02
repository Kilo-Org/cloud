import {
  SSH_P384_KEY_TYPE,
  SshSigningError,
  signGitCommitSshSigWithRawSigner,
} from '@kilocode/encryption/ssh-signing';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { awsRegion, AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  createAwsKmsClient,
  parseKmsKeyArn,
  type AwsKmsClient,
} from '@kilocode/worker-utils/aws-kms';

export type KmsSigningEnv = {
  GITHUB_COMMIT_SIGNING_KMS?: Pick<AwsCredentialBinding, 'fetch'>;
  GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID?: string;
  GITHUB_COMMIT_SIGNING_KMS_REGION?: string;
};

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

/** One shared deadline for the whole KMS path (federation and signing),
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
 * Builds the KMS commit signer from raw signing operations. The signer validates
 * the stored key ARN before any KMS call: only keys in the configured signing account
 * and region are allowed, so a foreign/customer-account key reference can never
 * be used. The signed SSHSIG armor is produced only after the raw signature verifies against
 * the stored public key.
 */
export function createKmsCommitSigner(input: {
  allowedAccountId: string;
  allowedRegion: string;
  signEd25519: AwsKmsClient['signEd25519'];
  signP384?: AwsKmsClient['signP384'];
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
      if (fields.accountId !== input.allowedAccountId || fields.region !== input.allowedRegion) {
        throw new KmsCommitSigningError('key_unavailable', 'KmsKeyNotAllowed');
      }
      if (options?.signal?.aborted) throw deadlineExceeded();
      try {
        return await signGitCommitSshSigWithRawSigner(publicKey, commitBytes, (message, type) => {
          const sign = type === SSH_P384_KEY_TYPE ? input.signP384 : input.signEd25519;
          if (!sign) {
            throw new KmsCommitSigningError('signing_unavailable', 'KmsConfigurationUnavailable');
          }
          return withinDeadline(sign(keyArn, message, options), options?.signal);
        });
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

function deadlineExceeded(): KmsCommitSigningError {
  return new KmsCommitSigningError('signing_unavailable', 'KmsDeadlineExceeded');
}

/** Rejects a pending promise when the shared request deadline aborts. */
function withinDeadline<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(deadlineExceeded());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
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

/** Cloudflare owns the AWS session and SigV4 signing. Never log binding errors with identity claims. */
export function createGitHubCommitSignerFromEnv(env: KmsSigningEnv): KmsCommitSigner {
  const binding = env.GITHUB_COMMIT_SIGNING_KMS;
  const allowedAccountId = env.GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID?.trim();
  if (!binding || !allowedAccountId) {
    throw new KmsCommitSigningError('signing_unavailable', 'KmsConfigurationUnavailable');
  }
  let allowedRegion: string;
  try {
    allowedRegion = awsRegion(env.GITHUB_COMMIT_SIGNING_KMS_REGION?.trim() ?? '');
  } catch {
    throw new KmsCommitSigningError('signing_unavailable', 'KmsConfigurationUnavailable');
  }
  const kms = createAwsKmsClient({
    federatedFetch: request =>
      fetchWithTimeout(
        binding.fetch.bind(binding),
        request,
        undefined,
        COMMIT_SIGNING_KMS_BUDGET_MS
      ),
  });
  return createKmsCommitSigner({
    allowedAccountId,
    allowedRegion,
    signEd25519: kms.signEd25519,
    signP384: kms.signP384,
  });
}
