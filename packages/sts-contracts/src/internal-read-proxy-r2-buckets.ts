import { z } from 'zod';

export const INTERNAL_READ_PROXY_R2_BUCKETS = {
  'cloud-agent-runtime': {
    jurisdiction: 'default',
    description: 'Operational runtime releases',
    sensitivity: 'standard',
  },
  // The full-picker policy includes sensitive buckets. A token can read one only if its
  // bucket was explicitly selected at mint time and recorded in the token's audit event.
  'kilocode-sessions': {
    jurisdiction: 'default',
    description: 'Cloud Agent session blobs',
    sensitivity: 'sensitive',
  },
  'cloud-agent-workspace-artifacts': {
    jurisdiction: 'default',
    description: 'Cloud Agent workspace artifacts',
    sensitivity: 'sensitive',
  },
  'cloud-agent-attachments': {
    jurisdiction: 'default',
    description: 'Cloud Agent attachments',
    sensitivity: 'sensitive',
  },
  'session-sync': {
    jurisdiction: 'default',
    description: 'Synced session payloads',
    sensitivity: 'sensitive',
  },
  'kilo-chat-media': {
    jurisdiction: 'default',
    description: 'Chat media uploads',
    sensitivity: 'sensitive',
  },
  'pages-dev-assets': {
    jurisdiction: 'default',
    description: 'Kilo Pages assets',
    sensitivity: 'standard',
  },
} as const;

/**
 * Buckets reachable only through their owning services (export owner/expiry checks, audit-refusal
 * policy), never through an ordinary IRP bucket grant. They stay out of
 * `INTERNAL_READ_PROXY_R2_BUCKETS` so mint, request, result, and stored-token schemas all refuse
 * them — including tokens minted before this exclusion. The IRP R2 client also denies these names
 * at connect time as defense in depth if a caller bypasses schema parsing.
 */
export const INTERNAL_READ_PROXY_R2_RESTRICTED_BUCKETS = [
  'kilo-audit-archive',
  'user-data-export',
] as const;
export type InternalReadProxyR2RestrictedBucket =
  (typeof INTERNAL_READ_PROXY_R2_RESTRICTED_BUCKETS)[number];

export function isInternalReadProxyR2RestrictedBucket(
  bucket: string
): bucket is InternalReadProxyR2RestrictedBucket {
  return (INTERNAL_READ_PROXY_R2_RESTRICTED_BUCKETS as readonly string[]).includes(bucket);
}

export type InternalReadProxyR2Bucket = keyof typeof INTERNAL_READ_PROXY_R2_BUCKETS;
export const InternalReadProxyR2BucketSchema = z.enum(
  // This closed object literal owns all bucket names; Object.keys loses their literal types.
  Object.keys(INTERNAL_READ_PROXY_R2_BUCKETS) as InternalReadProxyR2Bucket[]
);

export const InternalReadProxyR2AllowedBucketsSchema = z
  .array(InternalReadProxyR2BucketSchema)
  .min(1)
  .max(16)
  .transform(buckets => [...new Set(buckets)]);

// In Unicode mode the surrogate range matches only lone surrogates, which cannot encode a key.
// eslint-disable-next-line no-control-regex -- reject control characters, whitespace, and backslashes in R2 prefixes
const INVALID_PREFIX_CHAR = /[\u0000-\u0020\u007f\ud800-\udfff\\]/u;

/**
 * Credential-like value patterns the audit allowlist (`isInternalReadProxyAuditEvent` in
 * `internal-read-proxy.ts`) rejects in any attribute. They live in this leaf module because
 * `internal-read-proxy.ts` imports the R2 grant schemas from here, so importing them back
 * would be circular; both modules share this one definition so a prefix that would poison
 * the `token.issued` audit event is refused at mint-schema parse instead of inside the
 * ledger transaction.
 */
const SAFE_ATTR_VALUE_FORBIDDEN =
  /kilo_irp_|kilo_pat_|kilo_bot_|postgresql:\/\/|postgres:\/\/|xaat-|xapt-|sntry[su]_|phx_|https?:\/\/[0-9a-f]+@[^/\s]+\/\d+/i;
// Case-sensitive: avoids false positives on lowercase `task-…` or `surveyj.users.id` identifiers
// in SQL previews while keeping provider key prefixes and `eyJ` JWT headers strict.
const SAFE_ATTR_VALUE_FORBIDDEN_EXACT =
  /(?<![A-Za-z])sk-[A-Za-z0-9_-]{16,}|(?<![A-Za-z])ghp_[A-Za-z0-9]{20,}|(?<![A-Za-z])github_pat_[A-Za-z0-9_]{20,}|(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./;
// Header-context auth check applied across all attributes (including `sqlPreview`). Requires a
// non-operator 6+ char credential token and excludes SQL keywords so valid SQL array slices such
// as `arr[t$authorization:basic + 1]` pass while pasted `Authorization: Bearer/Basic` headers fail.
const SAFE_ATTR_HEADER_FORBIDDEN =
  /(?<![.$\w])authorization\s*:\s*(?:bearer|basic)\s+(?!(?:and|or|is|in|as|from|where|then|else|end|null|true|false|collate)(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9][A-Za-z0-9._~+/=-]{5,}/i;

export function containsForbiddenSecretValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return (
      SAFE_ATTR_VALUE_FORBIDDEN.test(value) ||
      SAFE_ATTR_VALUE_FORBIDDEN_EXACT.test(value) ||
      SAFE_ATTR_HEADER_FORBIDDEN.test(value)
    );
  }
  if (Array.isArray(value)) return value.some(containsForbiddenSecretValue);
  return false;
}

/**
 * A bucket-relative key prefix: `''` (the whole bucket) or a path ending in `/` whose every
 * segment is non-empty and neither `.` nor `..`. The trailing slash keeps a grant from bleeding
 * across a segment boundary (`ab/` never matches `abc/…`); the segment checks keep `..` from
 * escaping the granted subtree. The 224-char cap keeps every audit `allowedGrantSpecs` entry
 * (`<bucket>:<prefix>`) inside `AuditEvent`'s 256-char string limit: the longest bucket name
 * is 31 chars, so 31 + 1 (`:`) + 224 = 256.
 */
export const InternalReadProxyR2PrefixSchema = z
  .string()
  .max(224)
  .refine(
    prefix =>
      prefix === '' ||
      (prefix.endsWith('/') &&
        !prefix.startsWith('/') &&
        !INVALID_PREFIX_CHAR.test(prefix) &&
        prefix
          .slice(0, -1)
          .split('/')
          .every(segment => segment.length > 0 && segment !== '.' && segment !== '..')),
    'Prefixes must be empty or end with `/`, with no leading `/`, dot segments, or control characters'
  )
  .refine(
    prefix => !containsForbiddenSecretValue(prefix),
    'Prefixes must not contain credential-like values'
  );
export type InternalReadProxyR2Prefix = z.infer<typeof InternalReadProxyR2PrefixSchema>;

/**
 * Caps chosen so a worst-case `token.issued` audit event always fits the audit
 * outbox's 50,000-byte synchronous limit (`MAX_SYNC_EVENT_BYTES` in
 * `services/internal-read-proxy/src/audit-outbox.ts`). Char counts alone cannot
 * guarantee that: a 224-char prefix of 3-byte UTF-8 characters (or of `"`s, which
 * JSON escaping doubles) encodes far past its char count. The binding cap is
 * therefore the UTF-8 byte length of the serialized flat `<bucket>:<prefix>`
 * specs: at most 32,768 spec bytes plus allowedBuckets, ids, and the remaining
 * attributes stay well under 50,000 for every schema-valid grant set.
 */
export const MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET = 16;
export const MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS = 112;
export const MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES = 32_768;

const GRANT_SPECS_ENCODER = new TextEncoder();

export function internalReadProxyR2GrantSpecsJsonBytes(specs: readonly string[]): number {
  return GRANT_SPECS_ENCODER.encode(JSON.stringify(specs)).byteLength;
}

export const InternalReadProxyR2GrantSchema = z.strictObject({
  bucket: InternalReadProxyR2BucketSchema,
  prefixes: z
    .array(InternalReadProxyR2PrefixSchema)
    .min(1)
    .max(MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET)
    .transform(prefixes => [...new Set(prefixes)]),
});
export type InternalReadProxyR2Grant = z.infer<typeof InternalReadProxyR2GrantSchema>;

export const InternalReadProxyR2AllowedGrantsSchema = z
  .array(InternalReadProxyR2GrantSchema)
  .min(1)
  .max(16)
  .superRefine((grants, ctx) => {
    const totalSpecs = grants.reduce((total, grant) => total + grant.prefixes.length, 0);
    if (totalSpecs > MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS) {
      ctx.addIssue({
        code: 'custom',
        message: `at most ${MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS} R2 grant specs in total`,
      });
      return;
    }
    const seen = new Set<string>();
    for (const [index, grant] of grants.entries()) {
      if (seen.has(grant.bucket)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'bucket'],
          message: 'duplicate R2 bucket grant',
        });
        return;
      }
      seen.add(grant.bucket);
    }
    // Every spec lands verbatim in the `token.issued` audit event, whose allowlist
    // rejects credential-like values and whose outbox caps the event at 50,000
    // bytes. Refuse both here so an unmintable grant set fails as `invalid_request`
    // at the boundary, never as a ledger failure mid-transaction.
    const specs: string[] = [];
    for (const [grantIndex, grant] of grants.entries()) {
      for (const [prefixIndex, prefix] of grant.prefixes.entries()) {
        const spec = `${grant.bucket}:${prefix}`;
        specs.push(spec);
        if (containsForbiddenSecretValue(spec)) {
          ctx.addIssue({
            code: 'custom',
            path: [grantIndex, 'prefixes', prefixIndex],
            message: 'R2 grant specs must not contain credential-like values',
          });
        }
      }
    }
    if (
      internalReadProxyR2GrantSpecsJsonBytes(specs) >
      MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `serialized R2 grant specs must be at most ${MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES} UTF-8 JSON bytes`,
      });
    }
  });

export function allowedBucketsFromGrants(
  grants: readonly InternalReadProxyR2Grant[]
): InternalReadProxyR2Bucket[] {
  return [...new Set(grants.map(grant => grant.bucket))];
}

type R2BindingValue = {
  service: string;
  allowedBuckets?: InternalReadProxyR2Bucket[] | undefined;
  allowedGrants?: InternalReadProxyR2Grant[] | undefined;
};

/** Mint binding: an R2 token binds its scope through exactly one of `allowedBuckets` / `allowedGrants`. */
export function requireInternalReadProxyR2BucketBinding(
  value: R2BindingValue,
  ctx: z.RefinementCtx
): void {
  const hasBuckets = value.allowedBuckets !== undefined;
  const hasGrants = value.allowedGrants !== undefined;
  if (hasBuckets && hasGrants) {
    ctx.addIssue({
      code: 'custom',
      path: ['allowedGrants'],
      message: 'Specify allowedBuckets or allowedGrants, not both',
    });
    return;
  }
  if ((value.service === 'r2') === (hasBuckets || hasGrants)) return;
  ctx.addIssue({
    code: 'custom',
    path: ['allowedBuckets'],
    message:
      value.service === 'r2' ? 'Select at least one R2 bucket' : 'Only R2 tokens bind buckets',
  });
}

/**
 * Stored-token binding (summaries, audit attributes): `allowedGrants` may accompany
 * `allowedBuckets` for v2 tokens, in which case `allowedBuckets` must be exactly the buckets
 * derived from the grants so legacy readers see the same scope.
 */
export function requireInternalReadProxyR2TokenBinding(
  value: R2BindingValue,
  ctx: z.RefinementCtx
): void {
  const hasBuckets = value.allowedBuckets !== undefined;
  const hasGrants = value.allowedGrants !== undefined;
  if (value.service !== 'r2') {
    if (hasBuckets || hasGrants) {
      ctx.addIssue({
        code: 'custom',
        path: hasGrants ? ['allowedGrants'] : ['allowedBuckets'],
        message: 'Only R2 tokens bind buckets',
      });
    }
    return;
  }
  if (!hasBuckets && !hasGrants) {
    ctx.addIssue({
      code: 'custom',
      path: ['allowedBuckets'],
      message: 'Select at least one R2 bucket',
    });
    return;
  }
  if (hasGrants && !hasBuckets) {
    ctx.addIssue({
      code: 'custom',
      path: ['allowedBuckets'],
      message: 'allowedBuckets is required with allowedGrants',
    });
    return;
  }
  if (value.allowedBuckets && value.allowedGrants) {
    const allowedBuckets = value.allowedBuckets;
    const derived = allowedBucketsFromGrants(value.allowedGrants);
    if (
      derived.length !== allowedBuckets.length ||
      derived.some((bucket, index) => bucket !== allowedBuckets[index])
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedBuckets'],
        message: 'allowedBuckets must be derived from allowedGrants',
      });
    }
  }
}
