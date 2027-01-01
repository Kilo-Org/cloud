import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { WorkerDb } from '@kilocode/db';
import {
  awsNetworkSecretRunParametersSql,
  awsNetworkSecretVarParameterSql,
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
} from '@kilocode/db/schema';
import { bindEnvelopeAad, gcpKmsEnvelopeSchema } from '@kilocode/encryption';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  getSandboxAllocationProvider,
  normalizeSandboxAllocation,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  awsNetworkSecretRefSchema,
  NETWORK_SECRET_LIMITS,
  networkSecretEnvelopeSchema,
  networkSecretInputSchema,
  networkSecretPolicySchema,
  networkSecretStoreError,
  networkSecretStoreFor,
  networkSecretStoredPolicySchema,
  type AwsNetworkSecretRef,
  type NetworkSecretChange,
  type NetworkSecretInput,
  type NetworkSecrets,
  type NetworkSecretStore,
} from '@kilocode/worker-utils/network-secrets';
import {
  assertValidEnvironmentKey,
  validateEnvironmentSecretValue,
  type EnvironmentOwner,
} from './environment-contracts';
import {
  buildEnvironmentOwnershipCondition,
  setupRunOwnershipCondition,
} from './environment-lookup';
import { sealSecret, type SecretEncryption } from './secret-sealing';

export const NETWORK_SECRET_POLICY_AAD_VERSION = 2;

type NetworkSecretStoredPolicy = z.infer<typeof networkSecretStoredPolicySchema>;

export function bindNetworkSecretPolicyAad(
  aad: string,
  policy: { allowedHosts: readonly string[]; locations: readonly string[] }
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([policy.allowedHosts, policy.locations]))
    .digest('hex');
  return `${aad}:policy:${digest}`;
}

/**
 * A Cloudflare row seals the value to the Worker, as a legacy RSA or a GCP KMS envelope; an EC2
 * row names its stack's SSM version.
 */
const storedNetworkValueSchema = z.union([
  z.object({ network: networkSecretEnvelopeSchema }).strict(),
  z
    .object({
      network: gcpKmsEnvelopeSchema,
      aadVersion: z.literal(NETWORK_SECRET_POLICY_AAD_VERSION),
    })
    .strict(),
  z.object({ aws: awsNetworkSecretRefSchema }).strict(),
]);
export type StoredNetworkValue = z.infer<typeof storedNetworkValueSchema>;

export function parseStoredNetworkValue(value: string): StoredNetworkValue {
  return storedNetworkValueSchema.parse(JSON.parse(value));
}

/** The SSM reference of a stored row, if it has one. A malformed row has nothing to clean up. */
export function storedAwsNetworkSecret(value: string): AwsNetworkSecretRef | undefined {
  try {
    const stored = parseStoredNetworkValue(value);
    return 'aws' in stored ? stored.aws : undefined;
  } catch {
    return undefined;
  }
}

function storeShape(
  value: StoredNetworkValue,
  aad: () => string,
  policy: NetworkSecretStoredPolicy
) {
  if ('aws' in value) return { aws: value.aws };
  if ('aadVersion' in value) {
    return {
      envelope: bindEnvelopeAad(value.network, () => bindNetworkSecretPolicyAad(aad(), policy)),
    };
  }
  return { envelope: bindEnvelopeAad(value.network, aad) };
}

/**
 * The store that an environment's network secrets use on its allocation. Retained secrets must
 * already be in that store, so a move between Kilo and AWS compute needs them saved again.
 */
export function networkSecretAllocationStore(
  count: number,
  allocation: string | null | undefined,
  retained: readonly StoredNetworkValue[] = []
): NetworkSecretStore {
  const parsed = sandboxAllocationSchema.safeParse(allocation);
  // The default allocation is a Kilo Cloudflare container.
  const store = parsed.success
    ? networkSecretStoreFor(getSandboxAllocationProvider(normalizeSandboxAllocation(parsed.data)))
    : 'envelope';
  const error =
    count > 0 && store === null
      ? networkSecretStoreError(null, [{}])
      : networkSecretStoreError(
          store,
          retained.map(value => ('aws' in value ? { aws: value.aws } : { envelope: value.network }))
        );
  if (error) throw new TRPCError({ code: 'BAD_REQUEST', message: error });
  return store ?? 'envelope';
}

/** The owner's stack SSM, reached through the Worker. */
export type AwsNetworkSecretStore = {
  put(value: string, previous: AwsNetworkSecretRef | undefined): Promise<AwsNetworkSecretRef>;
  remove(parameters: readonly string[]): Promise<void>;
};

/**
 * One request's SSM writes. SSM is written before Postgres commits, so a failed transaction
 * removes the parameters this request created, and a committed one removes those it retired. A
 * new value of a stored secret is a new version of its parameter, so a rollback keeps the old pin.
 * Omitting `pinnedParameters` bypasses the live-workspace pin check: every retired parameter that
 * no stored variable or setup run references is deleted even if a live workspace still pins it,
 * so callers that can retire parameters must supply the lookup.
 */
export function networkSecretWrites(
  aws: AwsNetworkSecretStore,
  owner: EnvironmentOwner,
  /**
   * The parameters a live workspace still pins. A workspace can outlive the row that saved its
   * secret, so a candidate is deleted only when this lookup confirms no live workspace names it.
   * A lookup failure protects every candidate: an orphaned parameter is recoverable, a broken
   * running sandbox is not. Leaving this undefined skips the live-workspace pin check entirely
   * and deletes every unreferenced retired parameter, so callers that can retire parameters must
   * supply the lookup.
   */
  pinnedParameters?: (parameters: readonly string[]) => Promise<readonly string[]>
) {
  const created = new Set<string>();
  const retired = new Set<string>();
  return {
    async put(value: string, previous: AwsNetworkSecretRef | undefined) {
      const ref = await aws.put(value, previous);
      if (ref.parameter !== previous?.parameter) created.add(ref.parameter);
      return ref;
    },
    retire(ref: AwsNetworkSecretRef) {
      retired.add(ref.parameter);
    },
    async settle<T>(db: Pick<WorkerDb, 'select'>, write: () => Promise<T>): Promise<T> {
      let result: T;
      try {
        result = await write();
      } catch (error) {
        // Best effort: an orphaned parameter holds a value that nothing references.
        if (created.size > 0) await aws.remove([...created]).catch(() => undefined);
        throw error;
      }
      const unreferenced = await unreferencedParameters(db, owner, [...retired]);
      const pinned =
        unreferenced.length === 0 || pinnedParameters === undefined
          ? []
          : await pinnedParameters(unreferenced).catch(() => unreferenced);
      const deletable = unreferenced.filter(parameter => !pinned.includes(parameter));
      if (deletable.length > 0) await aws.remove(deletable).catch(() => undefined);
      return result;
    },
  };
}
export type NetworkSecretWrites = ReturnType<typeof networkSecretWrites>;

/**
 * Setup drafts and revert snapshots copy stored values, so a parameter can outlive its row.
 * Only a parameter that no variable and no setup run names is safe to delete.
 */
async function unreferencedParameters(
  db: Pick<WorkerDb, 'select'>,
  owner: EnvironmentOwner,
  parameters: readonly string[]
): Promise<string[]> {
  if (parameters.length === 0) return [];
  const vars = cloud_agent_environment_vars;
  const runs = cloud_agent_environment_setup_runs;
  const environments = cloud_agent_environments;
  const parameterList = [...parameters];
  const varParameter = awsNetworkSecretVarParameterSql(vars.value);
  const runParameters = awsNetworkSecretRunParametersSql(runs.data);
  const candidateParameters = sql`ARRAY[${sql.join(
    parameterList.map(parameter => sql`${parameter}`),
    sql`, `
  )}]::text[]`;
  const [values, data] = await Promise.all([
    db
      .select({ parameter: varParameter })
      .from(vars)
      .innerJoin(environments, eq(vars.environment_id, environments.id))
      .where(
        and(
          buildEnvironmentOwnershipCondition(owner),
          eq(vars.is_secret, true),
          eq(vars.delivery, 'network'),
          isNotNull(varParameter),
          inArray(varParameter, parameterList)
        )
      ),
    db
      .select({ parameters: runParameters })
      .from(runs)
      .where(
        and(
          setupRunOwnershipCondition(owner),
          sql`${runs.data}->>'previous_configuration' IS NOT NULL`,
          sql`jsonb_typeof(${runs.data}->'previous_configuration'->'vars') = 'array'`,
          sql`${runParameters} && ${candidateParameters}`
        )
      ),
  ]);
  const referenced = new Set<string>();
  for (const row of values) {
    if (row.parameter) referenced.add(row.parameter);
  }
  for (const row of data) {
    for (const parameter of row.parameters ?? []) referenced.add(parameter);
  }
  return parameterList.filter(parameter => !referenced.has(parameter));
}

export function validateNetworkSecretChanges(changes: readonly NetworkSecretChange[]): void {
  if (changes.length > NETWORK_SECRET_LIMITS.MAX_SECRETS * 2) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Too many network secret changes' });
  }
  const keys = new Set<string>();
  for (const change of changes) {
    assertValidEnvironmentKey(change.key);
    if (keys.has(change.key))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Duplicate network secret: ${change.key}`,
      });
    keys.add(change.key);
    if ('delete' in change) continue;
    if (!networkSecretInputSchema.safeParse(change).success) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Invalid network secret: ${change.key}`,
      });
    }
    validateEnvironmentSecretValue(change.value);
  }
}

/**
 * The columns of one envelope-stored network secret. `aad` derives the row-identity AAD a Cloud
 * KMS write binds; the matching reader derives the same one.
 */
export async function networkSecretColumns(
  encryption: SecretEncryption,
  input: NetworkSecretInput,
  aad: () => string
) {
  const policy = networkSecretPolicySchema.parse(input);
  const envelope = await sealSecret(encryption, input.value, () =>
    bindNetworkSecretPolicyAad(aad(), policy)
  );
  const value =
    'scheme' in envelope
      ? { network: envelope, aadVersion: NETWORK_SECRET_POLICY_AAD_VERSION }
      : { network: envelope };
  return {
    key: input.key,
    value: JSON.stringify(value),
    is_secret: true,
    delivery: 'network' as const,
    allowed_hosts: policy.allowedHosts,
    injection_locations: policy.locations,
  };
}

/**
 * The row columns for one saved environment network secret. An EC2 secret writes its value to
 * the stack's SSM and keeps only the parameter version; a Cloudflare secret keeps an envelope.
 */
export async function networkSecretRow(
  store: NetworkSecretStore,
  encryption: SecretEncryption,
  input: NetworkSecretInput,
  previous: StoredNetworkValue | undefined,
  writes: NetworkSecretWrites | undefined,
  aad: () => string
) {
  const previousRef = previous && 'aws' in previous ? previous.aws : undefined;
  if (store === 'envelope') {
    const columns = await networkSecretColumns(encryption, input, aad);
    if (previousRef) writes?.retire(previousRef);
    return columns;
  }
  if (!writes)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'AWS network secrets are unavailable here',
    });
  const policy = networkSecretPolicySchema.parse(input);
  const aws = await writes.put(input.value, previousRef);
  return {
    key: input.key,
    value: JSON.stringify({ aws }),
    is_secret: true,
    delivery: 'network' as const,
    allowed_hosts: policy.allowedHosts,
    injection_locations: policy.locations,
  };
}

export function assertNetworkSecretKeySpace(
  envKeys: Iterable<string>,
  networkKeys: Iterable<string>
): void {
  const keys = new Set(networkKeys);
  if (keys.size > NETWORK_SECRET_LIMITS.MAX_SECRETS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Maximum ${NETWORK_SECRET_LIMITS.MAX_SECRETS} network secrets allowed`,
    });
  }
  for (const key of envKeys) {
    if (keys.has(key))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `"${key}" cannot be both an environment variable and a network secret`,
      });
  }
}

/**
 * A loaded network secret row. `aad` derives the row-identity AAD, attached only to a KMS
 * envelope so the Worker can open it after the row is gone from view.
 */
export function storedNetworkSecret(
  variable: {
    value: string;
    allowedHosts: string[] | null;
    locations: string[] | null;
  },
  aad: () => string
): NetworkSecrets[string] {
  const policy = networkSecretStoredPolicySchema.parse({
    allowedHosts: variable.allowedHosts,
    locations: variable.locations,
  });
  return {
    ...policy,
    ...storeShape(parseStoredNetworkValue(variable.value), aad, policy),
  };
}
