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
  );
export type InternalReadProxyR2Prefix = z.infer<typeof InternalReadProxyR2PrefixSchema>;

/**
 * Caps chosen so a worst-case `token.issued` audit event always fits the audit
 * outbox's 50,000-byte synchronous limit (`MAX_SYNC_EVENT_BYTES` in
 * `services/internal-read-proxy/src/audit-outbox.ts`): at most 112 flat grant
 * specs of at most 256 chars each encode to under 112 * 260 = 29,120 JSON bytes,
 * plus allowedBuckets and the remaining attributes stay well under 50,000.
 */
export const MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET = 16;
export const MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS = 112;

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
    for (const grant of grants) {
      if (seen.has(grant.bucket)) {
        ctx.addIssue({
          code: 'custom',
          path: [grants.indexOf(grant), 'bucket'],
          message: 'duplicate R2 bucket grant',
        });
        return;
      }
      seen.add(grant.bucket);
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
