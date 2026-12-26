import { requireNativeModule } from 'expo';

import { SSH_ERROR_CODES, type SshErrorCode } from './ReactNativeSsh.types';

/** A failed SSH call, categorised by [`SshErrorCode`]. */
export class SshError extends Error {
  readonly code: SshErrorCode;

  constructor(code: SshErrorCode, message: string) {
    super(message);
    this.name = 'SshError';
    this.code = code;
  }
}

/** The slice of the native module needed to ask about retryability. */
type RetryabilityContract = {
  isRetryableCode(code: SshErrorCode): boolean;
};

let retryability: RetryabilityContract | null = null;

function retryabilityContract(): RetryabilityContract {
  retryability ??= requireNativeModule<RetryabilityContract>('ReactNativeSsh');
  return retryability;
}

/**
 * Whether repeating a call that failed with `code` can succeed without changing
 * its inputs. Delegates to the Rust core's canonical contract.
 */
export function isRetryableCode(code: SshErrorCode): boolean {
  return retryabilityContract().isRetryableCode(code);
}

/**
 * Whether repeating the call that failed can succeed without changing its
 * inputs. Only transient transport failures are retryable.
 */
export function isRetryableError(error: SshError): boolean {
  return isRetryableCode(error.code);
}

export async function guard<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw translate(error);
  }
}

export function translate(cause: unknown): SshError {
  if (cause instanceof SshError) {
    return cause;
  }

  const message = cause instanceof Error ? cause.message : String(cause);
  return new SshError(codeOf(cause), message);
}

function codeOf(cause: unknown): SshErrorCode {
  const candidate = hasCode(cause) ? cause.code : undefined;
  const match = SSH_ERROR_CODES.find(code => code === candidate);

  return match ?? 'Protocol';
}

function hasCode(cause: unknown): cause is { code: unknown } {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a native rejection arrives as `unknown`, so typeof is the entry-boundary decode before reading its code
  return typeof cause === 'object' && cause !== null && 'code' in cause;
}
