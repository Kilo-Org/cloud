import {
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

const LegacyBundleSecretSchema = z.strictObject({
  value: z.string(),
  version: z.number().int().nonnegative(),
  id: z.string().min(1),
});

const SecretSourceSchema = z.enum(['own', 'shared']);
const BundleSecretSchema = LegacyBundleSecretSchema.extend({
  sharedTarget: SecretNameSchema.optional(),
  // The required approval if the raw reference could only offer a retained plain value.
  aliasTarget: SecretNameSchema.optional(),
  source: SecretSourceSchema.optional(),
});

/** A bundle's secrets as STS stores them: the manager id rides along for change detection. */
export type BundleSecrets = z.infer<typeof BundleSecretsSchema>;
export const BundleSecretsSchema = z.record(SecretNameSchema, BundleSecretSchema);

const AliasSecretSchema = BundleSecretSchema.refine(
  secret => secret.aliasTarget !== undefined || secret.sharedTarget !== undefined
);
export const BundleProvenanceSchema = z.record(
  SecretNameSchema,
  z.union([AliasSecretSchema, z.strictObject({ source: SecretSourceSchema })])
);
export type BundleProvenance = z.infer<typeof BundleProvenanceSchema>;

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

type LegacyWorkloadBundle = Omit<WorkloadBundle, 'secrets'> & {
  secrets: Record<string, z.infer<typeof LegacyBundleSecretSchema>>;
};

type LegacyBundlePayload = { bundle: LegacyWorkloadBundle; provenance?: BundleProvenance };

export function legacyBundle(bundle: WorkloadBundle): LegacyBundlePayload {
  const secrets: LegacyWorkloadBundle['secrets'] = {};
  let provenance: BundleProvenance | undefined;
  let missing = bundle.missing;
  for (const [name, secret] of Object.entries(bundle.secrets)) {
    const { value, version, id, source, sharedTarget, aliasTarget } = secret;
    if (sharedTarget !== undefined || aliasTarget !== undefined) {
      // A pre-alias recipient cannot enforce alias approvals. Only current recipients get these.
      provenance ??= {};
      provenance[name] = secret;
      if (missing === bundle.missing) missing = [...missing];
      missing.push(name);
    } else {
      secrets[name] = { value, version, id };
      if (source !== undefined) {
        provenance ??= {};
        provenance[name] = { source };
      }
    }
  }
  const { workload, fetchedAt, policyHash, stale } = bundle;
  const legacy = { workload, secrets, missing, fetchedAt, policyHash, stale };
  return provenance === undefined ? { bundle: legacy } : { bundle: legacy, provenance };
}

export function restoreBundleProvenance(
  secrets: BundleSecrets,
  missing: string[],
  provenance: BundleProvenance
): string[] {
  let restored: Set<string> | undefined;
  for (const [name, entry] of Object.entries(provenance)) {
    if ('value' in entry) {
      if (Object.hasOwn(secrets, name) || !missing.includes(name)) {
        throw new Error('alias provenance does not match its bundle');
      }
      secrets[name] = entry;
      restored ??= new Set();
      restored.add(name);
    } else {
      const secret = secrets[name];
      if (
        !Object.hasOwn(secrets, name) ||
        secret.source !== undefined ||
        secret.sharedTarget !== undefined ||
        secret.aliasTarget !== undefined
      ) {
        throw new Error('source provenance does not match its bundle');
      }
      secret.source = entry.source;
    }
  }
  return restored === undefined ? missing : missing.filter(name => !restored.has(name));
}

export type PutBundleResult =
  | { status: 'stored'; changed: boolean; etag: string }
  | { status: 'superseded' }
  | { status: 'mismatch' };

type FillFailure = { status: 'no_policy' } | { status: 'unavailable' };

/** What a fill asks the refresher for: a bundle, or why there is none. */
export type FillResult = ({ status: 'built' } & LegacyBundlePayload) | FillFailure;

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
