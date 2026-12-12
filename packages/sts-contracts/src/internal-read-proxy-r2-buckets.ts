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
  'kilo-audit-archive': {
    jurisdiction: 'eu',
    description: 'Write-once audit archive (400-day retention)',
    sensitivity: 'restricted',
  },
  'user-data-export': {
    jurisdiction: 'default',
    description: 'GDPR user exports',
    sensitivity: 'restricted',
  },
} as const;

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

export function requireInternalReadProxyR2BucketBinding(
  value: { service: string; allowedBuckets?: InternalReadProxyR2Bucket[] | undefined },
  ctx: z.RefinementCtx
): void {
  if ((value.service === 'r2') === (value.allowedBuckets !== undefined)) return;
  ctx.addIssue({
    code: 'custom',
    path: ['allowedBuckets'],
    message:
      value.service === 'r2' ? 'Select at least one R2 bucket' : 'Only R2 tokens bind buckets',
  });
}
