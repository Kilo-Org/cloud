import {
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

/** A bundle's secrets as STS stores them: the manager id rides along for change detection. */
export type BundleSecrets = Record<
  string,
  {
    value: string;
    version: number;
    id: string;
    sharedTarget?: string;
    /** The required approval if the raw reference could only offer a retained plain value. */
    aliasTarget?: string;
    source?: 'own' | 'shared';
  }
>;

export const BundleSecretsSchema: z.ZodType<BundleSecrets> = z.record(
  SecretNameSchema,
  z.strictObject({
    value: z.string(),
    version: z.number().int().nonnegative(),
    id: z.string().min(1),
    sharedTarget: SecretNameSchema.optional(),
    aliasTarget: SecretNameSchema.optional(),
    source: z.enum(['own', 'shared']).optional(),
  })
);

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

export function legacyBundle({ generation: _generation, ...bundle }: VersionedWorkloadBundle) {
  return bundle;
}

export type PutBundleResult =
  | { status: 'stored'; changed: boolean; etag: string }
  | { status: 'superseded' }
  | { status: 'mismatch' };

/** What a fill asks the refresher for: a bundle, or why there is none. */
export type FillResult<T extends WorkloadBundle = WorkloadBundle> =
  | { status: 'built'; bundle: T }
  | { status: 'no_policy' }
  | { status: 'unavailable' };

export const BuildBundleRequestSchema = z.strictObject({
  workload: WorkloadNameSchema,
  fillId: z.int().positive(),
});

export type BuildBundleRequest = z.infer<typeof BuildBundleRequestSchema>;

export const BundleTargetSchema = z.strictObject({
  workload: WorkloadNameSchema,
  environment: StsEnvironmentSchema,
});
