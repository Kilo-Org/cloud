import {
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

const SecretSourceSchema = z.enum(['own', 'shared', 'group']);
const BundleSecretSchema = z.strictObject({
  value: z.string(),
  version: z.number().int().nonnegative(),
  id: z.string().min(1),
  sharedTarget: SecretNameSchema.optional(),
  // The required approval if the raw reference could only offer a retained plain value.
  aliasTarget: SecretNameSchema.optional(),
  source: SecretSourceSchema.optional(),
});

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
export const BundleSecretsSchema = z.record(SecretNameSchema, BundleSecretSchema);

/**
 * What the refresher hands a bundle object. `stale` is true when it was built from a manager copy
 * the refresher could not confirm at its last read; `policyHash` is the workload's own policy hash.
 */
export const WorkloadBundleSchema = z.strictObject({
  workload: WorkloadNameSchema,
  secrets: BundleSecretsSchema,
  missing: z.array(SecretNameSchema),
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
