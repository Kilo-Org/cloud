/**
 * Failure taxonomy for the GCP Cloud KMS envelope primitive.
 *
 * Callers switch on `kind` and `retryable`, never on a provider message. No
 * member carries a response body, a request body, a token, or key material:
 * those can echo the plaintext DEK or an exchanged access token into a log.
 */
export type GcpKmsErrorKind =
  | 'configuration'
  | 'format'
  | 'auth'
  | 'rejected'
  | 'integrity'
  | 'transient';

export class GcpKmsError extends Error {
  readonly kind: GcpKmsErrorKind;
  /** HTTP status when Cloud KMS or the token exchange answered. */
  readonly status: number | undefined;
  /** Only a transient failure is worth the same call again. */
  readonly retryable: boolean;

  constructor(kind: GcpKmsErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'GcpKmsError';
    this.kind = kind;
    this.status = status;
    this.retryable = kind === 'transient';
  }
}

/** The caller passed key material, an AAD, or an option the primitive cannot use. */
export class GcpKmsConfigurationError extends GcpKmsError {
  constructor(message: string) {
    super('configuration', message);
    this.name = 'GcpKmsConfigurationError';
  }
}

/** A stored envelope is not the shape this primitive writes or reads. */
export class GcpKmsFormatError extends GcpKmsError {
  constructor(message: string) {
    super('format', message);
    this.name = 'GcpKmsFormatError';
  }
}

/** Cloud KMS or the token source refused the credential (401/403). */
export class GcpKmsAuthError extends GcpKmsError {
  constructor(message: string, status?: number) {
    super('auth', message, status);
    this.name = 'GcpKmsAuthError';
  }
}

/** Cloud KMS rejected the request itself, for example an AAD mismatch (400). */
export class GcpKmsRejectedError extends GcpKmsError {
  constructor(message: string, status: number) {
    super('rejected', message, status);
    this.name = 'GcpKmsRejectedError';
  }
}

/** The local AES-256-GCM authentication failed: wrong AAD, wrong key, or tampering. */
export class GcpKmsIntegrityError extends GcpKmsError {
  constructor(message = 'Envelope authentication failed') {
    super('integrity', message);
    this.name = 'GcpKmsIntegrityError';
  }
}

/** Cloud KMS stayed unavailable after the bounded retries (429, 5xx, transport). */
export class GcpKmsTransientError extends GcpKmsError {
  constructor(message: string, status?: number) {
    super('transient', message, status);
    this.name = 'GcpKmsTransientError';
  }
}
