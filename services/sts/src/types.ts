import {
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

const SecretSourceSchema = z.enum(['own', 'shared']);
const BundleSecretSchema = z.strictObject({
  value: z.string(),
  version: z.number().int().nonnegative(),
  id: z.string().min(1),
  sharedTarget: SecretNameSchema.optional(),
  // The required approval if the raw reference could only offer a retained plain value.
  aliasTarget: SecretNameSchema.optional(),
  source: SecretSourceSchema.optional(),
});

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

export type PutBundleResult =
  | { status: 'stored'; changed: boolean; etag: string }
  | { status: 'superseded' }
  | { status: 'mismatch' };

type FillFailure = { status: 'no_policy' } | { status: 'unavailable' };

export type VersionedFillResult =
  | { status: 'built'; bundle: VersionedWorkloadBundle }
  | FillFailure
  | { status: 'retry_soon' };

export const BuildBundleRequestSchema = z.strictObject({
  workload: WorkloadNameSchema,
  fillId: z.int().positive(),
});

export type BuildBundleRequest = z.infer<typeof BuildBundleRequestSchema>;

export const BundleTargetSchema = z.strictObject({
  workload: WorkloadNameSchema,
  environment: StsEnvironmentSchema,
});
