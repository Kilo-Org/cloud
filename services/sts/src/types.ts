import { BUNDLE_MAX_MISSING, BUNDLE_MAX_SECRETS } from '@kilocode/sts-contracts';
import {
  BundleSecretSchema as SharedBundleSecretSchema,
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

/** The provenance tiers a stored bundle secret can carry. */
export const SECRET_SOURCES = ['own', 'shared', 'group'] as const;
export const SecretSourceSchema = z.enum(SECRET_SOURCES);
export type SecretSource = z.infer<typeof SecretSourceSchema>;
/** Provenance recorded for a delivery whose source was absent or unrecognized. */
export const UNKNOWN_SECRET_SOURCE = 'unknown' as const;
/**
 * Whether each provenance tier keeps own-folder delete-gate semantics. Exhaustive over
 * `SECRET_SOURCES` so a new tier cannot silently drift between producers and delete-gate queries.
 */
const OWN_FOLDER_BY_SECRET_SOURCE: Record<SecretSource, boolean> = {
  own: true,
  shared: false,
  group: false,
};
/** Tiers whose delivery never proves a read of the folder's own copy. */
export const NON_OWN_SECRET_SOURCES = SECRET_SOURCES.filter(
  source => !OWN_FOLDER_BY_SECRET_SOURCE[source]
);
/** Missing and `unknown` provenances fail closed as own-folder; only classified non-own tiers exclude. */
export function isNonOwnSecretSource(source: string | undefined): boolean {
  return source !== undefined && (NON_OWN_SECRET_SOURCES as readonly string[]).includes(source);
}
/** Prefix for the `sources[i]` entry naming a `/shared` reference target. */
export const SHARED_REF_SOURCE_PREFIX = 'ref:/shared/';
export function formatSharedReferenceSource(target: string): string {
  return `${SHARED_REF_SOURCE_PREFIX}${target}`;
}
/** The `/shared` target a reference source names (empty for a bare prefix), or undefined. */
export function parseSharedReferenceSource(source: string): string | undefined {
  return source.startsWith(SHARED_REF_SOURCE_PREFIX)
    ? source.slice(SHARED_REF_SOURCE_PREFIX.length)
    : undefined;
}
const BundleSecretSchema = SharedBundleSecretSchema.extend({
  id: z.string().min(1),
  sharedTarget: SecretNameSchema.optional(),
  // The required approval if the raw reference could only offer a retained plain value.
  aliasTarget: SecretNameSchema.optional(),
  source: SecretSourceSchema.optional(),
});

export type StoredBundleSecret = z.infer<typeof BundleSecretSchema>;
/** Serializes a stored secret in the fixed ETag wire order; `extra` catches unhandled fields. */
export function serializeBundleSecretForEtag(secret: StoredBundleSecret): unknown[] {
  const { id, version, value, source, sharedTarget, aliasTarget, ...extra } = secret;
  const _extra: Record<string, never> = extra;
  return [id, version, value, source, sharedTarget, ...(aliasTarget ? [aliasTarget] : [])];
}
/**
 * When a served secret last stopped being canonical and began serving as a retained
 * last-good copy (epoch ms), keyed by folder entry (`path\nname`) in the refresher and by
 * secret name in a bundle object. It lives in an additive KV sidecar beside the sealed
 * snapshot/bundle, never inside a sealed payload, so stored copies stay byte-compatible
 * with a binary that predates retention tracking when this one rolls back.
 */
export const RetainedSinceMapSchema = z.record(z.string(), z.number().int().nonnegative());
export type RetainedSinceMap = z.infer<typeof RetainedSinceMapSchema>;

/** A bundle's secrets as STS stores them: the manager id rides along for change detection. */
export type BundleSecrets = z.infer<typeof BundleSecretsSchema>;
export const BundleSecretsSchema = z
  .record(SecretNameSchema, BundleSecretSchema)
  .refine(secrets => Object.keys(secrets).length <= BUNDLE_MAX_SECRETS);

/**
 * What the refresher hands a bundle object. `stale` is true when it was built from a manager copy
 * the refresher could not confirm at its last read; `policyHash` is the workload's own policy hash.
 */
export const WorkloadBundleSchema = z.strictObject({
  workload: WorkloadNameSchema,
  secrets: BundleSecretsSchema,
  missing: z.array(SecretNameSchema).max(BUNDLE_MAX_MISSING),
  fetchedAt: z.iso.datetime(),
  policyHash: z.string().min(1),
  stale: z.boolean(),
});

export type WorkloadBundle = z.infer<typeof WorkloadBundleSchema>;

export const VersionedWorkloadBundleSchema = WorkloadBundleSchema.extend({
  // Failures and partial CI updates can keep fetchedAt unchanged.
  generation: z.int().nonnegative(),
});

export type VersionedWorkloadBundle = z.infer<typeof VersionedWorkloadBundleSchema>;

/** A capped request body read: the document's text, or why it was not read. */
export type BodyReadResult =
  | { status: 'ok'; text: string }
  | { status: 'too_large' }
  | { status: 'timed_out' };

export type PutBundleResult =
  | { status: 'stored'; changed: boolean; etag: string }
  | { status: 'superseded' }
  | { status: 'mismatch' };

type FillFailure = { status: 'no_policy' } | { status: 'unavailable' };

export type VersionedFillResult =
  | {
      status: 'built';
      bundle: VersionedWorkloadBundle;
      /** Per-secret-name retention stamps for the bundle sidecar; absent on older builders. */
      retainedSince?: RetainedSinceMap;
    }
  | FillFailure;

export const BuildBundleRequestSchema = z.strictObject({
  workload: WorkloadNameSchema,
  fillId: z.int().positive(),
});

export type BuildBundleRequest = z.infer<typeof BuildBundleRequestSchema>;

export const BundleTargetSchema = z.strictObject({
  workload: WorkloadNameSchema,
  environment: StsEnvironmentSchema,
});
