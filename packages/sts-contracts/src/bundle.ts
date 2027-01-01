import { z } from 'zod';
import { WorkloadNameSchema } from './service-names';

export { WorkloadNameSchema };
export type { WorkloadName } from './service-names';

export const STS_ENVIRONMENTS = ['development', 'production'] as const;
export const StsEnvironmentSchema = z.enum(STS_ENVIRONMENTS);
export type StsEnvironment = z.infer<typeof StsEnvironmentSchema>;

export const WORKER_ENV_ERROR_MESSAGE = 'WORKER_ENV must be either "production" or "development"';

/**
 * Classifies a Worker's deployment selector. Only the two exact values name an environment; any
 * other value, an absent one included, fails closed as `undefined`.
 */
export function parseWorkerEnvironment(value: string | undefined): StsEnvironment | undefined {
  return STS_ENVIRONMENTS.find(environment => environment === value);
}

/** Classifies a Worker's deployment selector, refusing anything but production or development. */
export function requireWorkerEnvironment(value: string | undefined): StsEnvironment {
  const environment = parseWorkerEnvironment(value);
  if (environment === undefined) throw new Error(WORKER_ENV_ERROR_MESSAGE);
  return environment;
}

/** Canonical secret names: `<SERVICE>_<PURPOSE>`, no environment suffix. */
export const SecretNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);
export type SecretName = z.infer<typeof SecretNameSchema>;

/** Secret-bearing fields on a top-level STS policy document. */
export const STS_POLICY_SECRET_FIELDS = ['secrets', 'localOnlySecrets'] as const;

/** Secret-bearing fields on an STS environment grant entry. */
export const STS_POLICY_ENV_GRANT_SECRET_FIELDS = [
  'secrets',
  'localOnlySecrets',
  'aliases',
] as const;

export const BundleEtagSchema = z.string().regex(/^"[A-Za-z0-9_-]{16,96}"$/);

/** Positive whole seconds a caller should wait before retrying a retryable STS refusal. */
export const RetryAfterSchema = z.number().int().positive().max(3600);

/** The client serves a bundle from memory for this long before it must revalidate. */
export const BUNDLE_CACHE_SECONDS = 300;
/** The client revalidates in the background after 80 % of the cache lifetime. */
export const BUNDLE_REVALIDATE_AFTER_SECONDS = 240;
/** The client serves its last good bundle, marked stale, for at most this long while STS fails. */
export const BUNDLE_MAX_STALE_SECONDS = 24 * 60 * 60;

export const STS_BUNDLE_HTTP_PATH = '/v1/bundle';

/**
 * Response headers on `POST /v1/bundle` for `ok` and `not_modified`. A 304 has no body, so these
 * carry its `stale` flag (`true` or `false`) and its `fetchedAt` (ISO 8601).
 */
export const STS_STALE_HEADER = 'x-sts-stale';
export const STS_FETCHED_AT_HEADER = 'x-sts-fetched-at';

/** Upper bounds a bundle answer may carry, so a peer cannot force unbounded client memory. */
export const BUNDLE_MAX_SECRETS = 1024;
export const BUNDLE_MAX_SECRET_VALUE_BYTES = 256 * 1024;
export const BUNDLE_MAX_MISSING = 1024;

function utf8ByteLengthWithin(value: string, maxBytes: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return false;
  }
  return true;
}

export const BundleSecretSchema = z.strictObject({
  value: z
    .string()
    .max(BUNDLE_MAX_SECRET_VALUE_BYTES)
    .refine(value => utf8ByteLengthWithin(value, BUNDLE_MAX_SECRET_VALUE_BYTES)),
  version: z.number().int().nonnegative(),
});
export type BundleSecret = z.infer<typeof BundleSecretSchema>;

export const BundleRequestSchema = z.strictObject({
  ifNoneMatch: BundleEtagSchema.optional(),
});
export type BundleRequest = z.infer<typeof BundleRequestSchema>;

const OkBundleSchema = z.strictObject({
  status: z.literal('ok'),
  workload: WorkloadNameSchema,
  environment: StsEnvironmentSchema,
  etag: BundleEtagSchema,
  /**
   * True when STS serves a last-good copy rather than a fresh fetch: the manager was unreachable
   * at the last refresh (a stored `stale` flag), `fetchedAt` is unreadable or older than
   * `STALE_AFTER_MS` (two refresh intervals, 8 minutes), or secrets or expired retained names are
   * served from last-good copies past `STALE_AFTER_MS`.
   */
  stale: z.boolean(),
  fetchedAt: z.iso.datetime(),
  secrets: z
    .record(SecretNameSchema, BundleSecretSchema)
    .refine(secrets => Object.keys(secrets).length <= BUNDLE_MAX_SECRETS),
  /** Names the policy grants that the manager does not hold. */
  missing: z.array(SecretNameSchema).max(BUNDLE_MAX_MISSING),
});

const NotModifiedBundleSchema = z.strictObject({
  status: z.literal('not_modified'),
  etag: BundleEtagSchema,
  stale: z.boolean(),
  fetchedAt: z.iso.datetime(),
});

/** Non-retryable: the caller cannot get a bundle until its identity or policy changes. */
export const CALLER_DENIED_REASONS = [
  'identity_rejected',
  'unknown_workload',
  'environment_mismatch',
] as const;
export type CallerDeniedReason = (typeof CALLER_DENIED_REASONS)[number];

/** Non-retryable: the caller cannot get a bundle until its identity or policy changes. */
export const BUNDLE_DENIED_REASONS = CALLER_DENIED_REASONS;

/** HTTP status for a caller-denied reason: 401 when identity was rejected, 403 otherwise. */
export function callerDeniedHttpStatus(reason: string): 401 | 403 {
  return reason === 'identity_rejected' ? 401 : 403;
}

/** Retryable: the caller should retry after `retryAfterSeconds` and keep serving its last good copy. */
export const BUNDLE_UNAVAILABLE_REASONS = [
  'manager_unreachable_no_copy',
  'audit_write_failed',
  'internal',
] as const;

/** Canonical reasons a secret cannot be read from a bundle. */
export const SECRET_UNAVAILABLE_REASONS = [
  'missing',
  'not_granted',
  'denied',
  'unavailable',
] as const;
export type SecretUnavailableReason = (typeof SECRET_UNAVAILABLE_REASONS)[number];

export const SECRET_UNAVAILABLE_RETRYABLE: Readonly<Record<SecretUnavailableReason, boolean>> = {
  missing: false,
  not_granted: false,
  denied: false,
  unavailable: true,
};

export function isSecretUnavailableReason(value: unknown): value is SecretUnavailableReason {
  return typeof value === 'string' && Object.hasOwn(SECRET_UNAVAILABLE_RETRYABLE, value);
}

const DeniedBundleSchema = z.strictObject({
  status: z.literal('denied'),
  reason: z.enum(BUNDLE_DENIED_REASONS),
});

const UnavailableBundleSchema = z.strictObject({
  status: z.literal('unavailable'),
  reason: z.enum(BUNDLE_UNAVAILABLE_REASONS),
  retryAfterSeconds: RetryAfterSchema,
});

export const BundleResultSchema = z.discriminatedUnion('status', [
  OkBundleSchema,
  NotModifiedBundleSchema,
  DeniedBundleSchema,
  UnavailableBundleSchema,
]);
export type BundleResult = z.infer<typeof BundleResultSchema>;
export type OkBundle = z.infer<typeof OkBundleSchema>;

/**
 * HTTP mapping for `POST /v1/bundle`, used by callers outside the Cloudflare account.
 * ok -> 200 with the JSON body, not_modified -> 304 with `ETag`, denied -> 401 (identity) or 403,
 * unavailable -> 503 with `Retry-After`. Each of these but 304 carries the `BundleResult` as its JSON
 * body. Other statuses carry no `BundleResult`: a body too large (413) or not a valid request (400)
 * gets a JSON `{ error }`, and another method or path gets 404 with a plain-text body, so a client
 * must check the status first.
 */
export function bundleResultHttpStatus(result: BundleResult): 200 | 304 | 401 | 403 | 503 {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'not_modified':
      return 304;
    case 'denied':
      return callerDeniedHttpStatus(result.reason);
    case 'unavailable':
      return 503;
  }
}
