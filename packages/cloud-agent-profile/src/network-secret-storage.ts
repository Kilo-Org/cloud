import { TRPCError } from '@trpc/server';
import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
} from '@kilocode/db/schema';
import { encryptWithPublicKey } from '@kilocode/encryption';
import { and, eq, inArray, sql } from 'drizzle-orm';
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
import { assertValidEnvironmentKey, validateEnvironmentSecretValue } from './environment-contracts';

/** A Cloudflare row seals the value to the Worker; an EC2 row names its stack's SSM version. */
const storedNetworkValueSchema = z.union([
  z.object({ network: networkSecretEnvelopeSchema }).strict(),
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

function storeShape(value: StoredNetworkValue) {
  return 'aws' in value ? { aws: value.aws } : { envelope: value.network };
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
      : networkSecretStoreError(store, retained.map(storeShape));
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
 */
export function networkSecretWrites(
  aws: AwsNetworkSecretStore,
  /**
   * The parameters a live workspace still pins. A workspace can outlive the row that saved its
   * secret, so a candidate is deleted only when this lookup confirms no live workspace names it.
   * A lookup failure protects every candidate: an orphaned parameter is recoverable, a broken
   * running sandbox is not.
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
      const unreferenced = await unreferencedParameters(db, [...retired]);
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
  parameters: readonly string[]
): Promise<string[]> {
  if (parameters.length === 0) return [];
  const vars = cloud_agent_environment_vars;
  const runs = cloud_agent_environment_setup_runs;
  const varParameter = sql<string>`${vars.value}::jsonb -> 'aws' ->> 'parameter'`;
  const setupParameters =
    sql<string[] | null>`${runs.data} -> 'previous_configuration' -> 'awsSsmParameters'`;
  const previousConfiguration = sql`${runs.data} -> 'previous_configuration'`;
  const parameterArray = sql`ARRAY[${sql.join(
    parameters.map(parameter => sql`${parameter}`),
    sql`, `
  )}]::text[]`;
  const [variableRows, normalizedRows, legacyRows] = await Promise.all([
    db
      .select({ parameter: varParameter })
      .from(vars)
      .where(
        and(
          eq(vars.is_secret, true),
          sql`${vars.value} LIKE '{"aws":%'`,
          inArray(varParameter, [...parameters])
        )
      ),
    db
      .select({ parameters: setupParameters })
      .from(runs)
      .where(sql`(${setupParameters}) ?| ${parameterArray}`),
    db
      .select({ vars: sql<unknown>`${runs.data} -> 'previous_configuration' -> 'vars'` })
      .from(runs)
      .where(
        and(
          sql`${previousConfiguration} IS NOT NULL`,
          sql`jsonb_typeof(${previousConfiguration}) = 'object'`,
          sql`NOT (${previousConfiguration} ? 'awsSsmParameters')`
        )
      ),
  ]);
  const referenced = new Set<string>();
  for (const row of variableRows) {
    if (row.parameter) referenced.add(row.parameter);
  }
  for (const row of normalizedRows) {
    if (!Array.isArray(row.parameters)) continue;
    for (const parameter of row.parameters) {
      if (typeof parameter === 'string') referenced.add(parameter);
    }
  }
  for (const row of legacyRows) {
    if (!Array.isArray(row.vars)) continue;
    for (const variable of row.vars) {
      const value = (variable as { value?: unknown } | null)?.value;
      if (typeof value !== 'string') continue;
      const ref = storedAwsNetworkSecret(value);
      if (ref) referenced.add(ref.parameter);
    }
  }
  return parameters.filter(parameter => !referenced.has(parameter));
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

export function networkSecretColumns(publicKeyBase64: string, input: NetworkSecretInput) {
  if (!publicKeyBase64)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Agent environment encryption key not configured',
    });
  const policy = networkSecretPolicySchema.parse(input);
  return {
    key: input.key,
    value: JSON.stringify({
      network: encryptWithPublicKey(input.value, Buffer.from(publicKeyBase64, 'base64')),
    }),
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
  publicKeyBase64: string,
  input: NetworkSecretInput,
  previous: StoredNetworkValue | undefined,
  writes: NetworkSecretWrites | undefined
) {
  const previousRef = previous && 'aws' in previous ? previous.aws : undefined;
  if (store === 'envelope') {
    if (previousRef) writes?.retire(previousRef);
    return networkSecretColumns(publicKeyBase64, input);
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

export function storedNetworkSecret(variable: {
  value: string;
  allowedHosts: string[] | null;
  locations: string[] | null;
}): NetworkSecrets[string] {
  return {
    ...networkSecretStoredPolicySchema.parse({
      allowedHosts: variable.allowedHosts,
      locations: variable.locations,
    }),
    ...storeShape(parseStoredNetworkValue(variable.value)),
  };
}
