import type { BYOKApiKeyEnvelope } from '@kilocode/db/schema-types';
import {
  encryptByokWithDataKey,
  openByokEnvelope,
  type ByokDataKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import {
  byokKmsFailureName,
  unwrapByokKmsResult,
  type ByokKmsResult,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-failure';
import type { ByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';

/**
 * The KMS service did not open a credential envelope. Distinct from a database or parse
 * failure, so a caller can treat an unreadable credential differently from an unreachable
 * database. The cause is kept for debugging and never carries the plaintext.
 */
export class CredentialKmsError extends Error {
  /** The name of the underlying failure, safe to log; its message is not. */
  readonly causeName: string;

  constructor(cause: unknown) {
    super('The BYOK KMS service did not open the credential envelope', { cause });
    this.name = 'CredentialKmsError';
    this.causeName = byokKmsFailureName({ error: cause, retryable: false });
  }
}

/**
 * Throws unless `dataKey` can encrypt. Callers that must not consume anything before the
 * credential is stored, such as a rotating refresh token, check this first: the KMS
 * response is only validated as non-empty.
 */
export function assertSealable(dataKey: ByokDataKey): void {
  encryptByokWithDataKey('', dataKey);
}

/** `assertSealable` as a result: a data key that cannot encrypt is a non-retryable failure. */
export function sealableDataKey(dataKey: ByokDataKey): ByokKmsResult<ByokDataKey> {
  try {
    assertSealable(dataKey);
    return { ok: true, value: dataKey };
  } catch (error) {
    return { ok: false, failure: { error, retryable: false } };
  }
}

/**
 * Opens a KMS credential envelope; null when the row holds none. A KMS failure is returned, not
 * thrown.
 */
export async function readKmsCredential<Envelope extends BYOKApiKeyEnvelope>(
  envelope: Envelope | null,
  contextFor: (envelope: Envelope) => ByokKmsContext
): Promise<ByokKmsResult<string | null>> {
  if (envelope === null) return { ok: true, value: null };
  return await openByokEnvelope(envelope, contextFor(envelope));
}

/**
 * `readKmsCredential` for callers that handle a KMS failure as a thrown `CredentialKmsError`.
 */
export async function openKmsCredential<Envelope extends BYOKApiKeyEnvelope>(
  envelope: Envelope | null,
  contextFor: (envelope: Envelope) => ByokKmsContext
): Promise<string | null> {
  return unwrapByokKmsResult(
    await readKmsCredential(envelope, contextFor),
    failure => new CredentialKmsError(failure.error)
  );
}
