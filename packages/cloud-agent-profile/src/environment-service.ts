import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environments,
  cloud_agent_environment_vars,
  organizations,
  type CloudAgentEnvironment,
} from '@kilocode/db/schema';
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  mapWithKmsConcurrency,
} from '@kilocode/encryption';
import { sealSecret, sealsWithKms, type SecretEncryption } from './secret-sealing';
import {
  egressDomainSchema,
  egressPolicySchema,
  type EgressMode,
} from '@kilocode/worker-utils/egress-allowlist';
import {
  networkSecretStoredPolicySchema,
  type NetworkSecrets,
} from '@kilocode/worker-utils/network-secrets';
import {
  assertNetworkSecretKeySpace,
  networkSecretAllocationStore,
  networkSecretRow,
  parseStoredNetworkValue,
  storedAwsNetworkSecret,
  storedNetworkSecret,
  validateNetworkSecretChanges,
  type NetworkSecretWrites,
} from './network-secret-storage';
import {
  assertValidEnvironmentKey,
  validateEnvironmentCommands,
  validateEnvironmentName,
  validateEnvironmentPlainVars,
  validateEnvironmentSecretValue,
  validateEnvironmentSecrets,
  validateEnvironmentVarCount,
  type EnvironmentBuildInput,
  type EnvironmentCreateInput,
  type EnvironmentForSession,
  type EnvironmentOwner,
  type EnvironmentPlatform,
  type EnvironmentReference,
  type EnvironmentRepositoryIdentity,
  type EnvironmentResponse,
  type EnvironmentSecretChange,
  type EnvironmentSummary,
  type EnvironmentUpdateInput,
} from './environment-contracts';
import {
  allowedDraftRunCondition,
  buildEnvironmentOwnershipCondition,
  environmentContainsRepository,
  setupRunOwnershipCondition,
  type EnvironmentSelection,
} from './environment-lookup';
import {
  identityResponseOf,
  planRepositoriesUpdate,
  readRepositories,
  referenceOf as referenceWithOwner,
  referenceRepositoryOf,
  repositoryColumnsOfCreate,
  repositoryPathOf,
  sandboxRepositoriesOf,
  type EnvironmentReferenceSource,
  type EnvironmentSandboxRepository,
} from './environment-repositories';
import {
  ENVIRONMENT_SETUP_LIMITS,
  effectiveEgressAllowlist,
  isOpenSetupRunStatus,
  OPEN_SETUP_RUN_STATUSES,
} from './environment-setup-contracts';

/** A transaction executor, derived from the worker database connection. */
export type EnvironmentTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/**
 * Shared-lock an organization row and reject a missing or soft-deleted
 * organization. Callers own the surrounding transaction so the lock is held
 * through the environment write, closing the create/soft-delete race with
 * `markOrganizationAsDeleted` (which takes `FOR UPDATE`), without blocking
 * foreign-key `FOR KEY SHARE` checks or other environment writes.
 */
export async function lockActiveOrganization(
  tx: EnvironmentTransaction,
  organizationId: string
): Promise<void> {
  const [organization] = await tx
    .select({ id: organizations.id, deletedAt: organizations.deleted_at })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for('share')
    .limit(1);

  if (!organization || organization.deletedAt) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
}

/**
 * Lock the setup run that owns a draft environment, if any. Callers take this
 * lock after the organization lock and before the environment lock so updates
 * share the `updateDraftByAgent` ordering.
 */
async function lockDraftSetupRun(
  tx: EnvironmentTransaction,
  environmentId: string,
  owner: EnvironmentOwner
) {
  const [run] = await tx
    .select({
      id: cloud_agent_environment_setup_runs.id,
      status: cloud_agent_environment_setup_runs.status,
      data: cloud_agent_environment_setup_runs.data,
    })
    .from(cloud_agent_environment_setup_runs)
    .where(
      and(
        eq(cloud_agent_environment_setup_runs.draft_environment_id, environmentId),
        inArray(cloud_agent_environment_setup_runs.status, [...OPEN_SETUP_RUN_STATUSES]),
        setupRunOwnershipCondition(owner)
      )
    )
    .for('update')
    .limit(1);
  return run;
}

function assertNoPlainSecretCollision(
  plainVars: Record<string, string>,
  secretKeys: Iterable<string>
): void {
  const secretKeySet = new Set(secretKeys);
  for (const key of Object.keys(plainVars)) {
    if (secretKeySet.has(key)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Environment variable "${key}" cannot be both plaintext and a secret`,
      });
    }
  }
}

/**
 * Seals env secrets under their owner AAD, keyed by variable name, with bounded Cloud KMS
 * concurrency. Callers validate the count and seal before they take a row lock, so no lock is
 * held across a Cloud KMS round trip.
 */
async function sealEnvironmentSecrets(
  encryption: SecretEncryption,
  owner: EnvironmentOwner,
  secrets: readonly (readonly [key: string, value: string])[]
): Promise<Map<string, string>> {
  return new Map(
    await mapWithKmsConcurrency(
      secrets,
      async ([key, value]) =>
        [
          key,
          JSON.stringify(
            await sealSecret(encryption, value, () => buildAgentEnvVarAad(owner, key))
          ),
        ] as const
    )
  );
}

function sealedValueOf(sealed: ReadonlyMap<string, string>, key: string): string {
  const value = sealed.get(key);
  if (value === undefined) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Secret was not sealed' });
  }
  return value;
}

type EnvironmentEgressColumns = {
  egress_mode: EgressMode;
  egress_allowlist: string[] | null;
};

/**
 * Validates a supplied network policy with the shared egress contract and
 * converts it to the stored columns. Absent mode retains the stored policy.
 * Allowlist mode always stores a list, so the "None" choice is an empty one.
 */
function resolveEnvironmentEgressPolicy(input: {
  egressMode?: EgressMode;
  egressAllowlist?: string[];
}): EnvironmentEgressColumns | undefined {
  if (input.egressMode === undefined) {
    if (input.egressAllowlist !== undefined) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'egressAllowlist requires egressMode to be allowlist',
      });
    }
    return undefined;
  }

  const parsed = egressPolicySchema.safeParse({
    egressMode: input.egressMode,
    egressAllowlist: input.egressAllowlist,
  });
  if (!parsed.success) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid egress policy' });
  }

  return parsed.data.egressMode === 'allowlist'
    ? { egress_mode: 'allowlist', egress_allowlist: parsed.data.egressAllowlist ?? [] }
    : { egress_mode: 'unrestricted', egress_allowlist: null };
}

/**
 * Validates required hosts with the shared hostname contract and returns the
 * stored form: lowercased, in submitted order, without duplicates.
 */
function resolveEnvironmentRequiredHosts(
  requiredHosts: string[] | undefined
): string[] | undefined {
  if (requiredHosts === undefined) return undefined;

  const parsed: string[] = [];
  for (const host of requiredHosts) {
    const result = egressDomainSchema.safeParse(host);
    if (!result.success) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Invalid required network host: ${host}`,
      });
    }
    if (!parsed.includes(result.data)) parsed.push(result.data);
  }

  if (parsed.length > ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `At most ${ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS} required network hosts are allowed`,
    });
  }

  return parsed;
}

/**
 * The effective allowlist of a restricted policy is the user's allowed hosts
 * plus the required hosts, so the shared egress cap covers both.
 */
export function assertEffectiveAllowlistWithinLimit(
  allowedHosts: readonly string[],
  requiredHosts: readonly string[]
): void {
  if (
    new Set([...allowedHosts, ...requiredHosts]).size >
    ENVIRONMENT_SETUP_LIMITS.MAX_EFFECTIVE_ALLOWLIST
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Required hosts and allowed hosts together exceed 100 hostnames',
    });
  }
}

function toBaseResponseColumns(environment: CloudAgentEnvironment): {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  configurationRevision: number;
  sandboxAllocation: string | null;
} {
  return {
    id: environment.id,
    name: environment.name,
    createdAt: environment.created_at,
    updatedAt: environment.updated_at,
    configurationRevision: environment.configuration_revision,
    sandboxAllocation: environment.sandbox_allocation,
  };
}

type EnvironmentReferenceRow = EnvironmentReferenceSource &
  Pick<CloudAgentEnvironment, 'owned_by_organization_id' | 'owned_by_user_id'>;

function ownerOf(
  environment: Pick<CloudAgentEnvironment, 'owned_by_organization_id' | 'owned_by_user_id'>
): EnvironmentOwner {
  if (environment.owned_by_organization_id !== null) {
    return { type: 'organization', id: environment.owned_by_organization_id };
  }
  if (environment.owned_by_user_id !== null) {
    return { type: 'user', id: environment.owned_by_user_id };
  }
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Environment has no owner' });
}

function referenceOf(environment: EnvironmentReferenceRow): EnvironmentReference {
  return referenceWithOwner(environment, ownerOf(environment));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameRecord(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && right[key] === left[key])
  );
}

async function replacePlainVars(
  tx: EnvironmentTransaction,
  environmentId: string,
  plainVars: Record<string, string>
): Promise<void> {
  await tx
    .delete(cloud_agent_environment_vars)
    .where(
      and(
        eq(cloud_agent_environment_vars.environment_id, environmentId),
        eq(cloud_agent_environment_vars.delivery, 'env'),
        eq(cloud_agent_environment_vars.is_secret, false)
      )
    );

  const rows = Object.entries(plainVars).map(([key, value]) => ({
    environment_id: environmentId,
    key,
    value,
    is_secret: false,
  }));
  if (rows.length > 0) {
    await tx.insert(cloud_agent_environment_vars).values(rows);
  }
}

/**
 * The last entry for a key wins, so a change list may repeat a key and the
 * bulk statements never touch one key twice. A final delete removes a stored
 * secret of that key; it leaves a plaintext variable of the same name alone.
 */
function finalSecretChangeByKey(
  changes: readonly EnvironmentSecretChange[]
): Map<string, EnvironmentSecretChange> {
  const byKey = new Map<string, EnvironmentSecretChange>();
  for (const change of changes) {
    byKey.set(change.key, change);
  }
  return byKey;
}

/** Apply secret changes; returns whether any stored secret was replaced or removed. */
async function applySecretChanges(
  tx: EnvironmentTransaction,
  environmentId: string,
  sealed: ReadonlyMap<string, string>,
  changes: EnvironmentSecretChange[]
): Promise<boolean> {
  const finalChangeByKey = finalSecretChangeByKey(changes);

  const deleteKeys: string[] = [];
  const upserts: Array<{ key: string; value: string }> = [];
  for (const change of finalChangeByKey.values()) {
    if ('delete' in change) {
      deleteKeys.push(change.key);
    } else {
      upserts.push(change);
    }
  }

  let changed = false;
  if (deleteKeys.length > 0) {
    const deleted = await tx
      .delete(cloud_agent_environment_vars)
      .where(
        and(
          eq(cloud_agent_environment_vars.environment_id, environmentId),
          inArray(cloud_agent_environment_vars.key, deleteKeys),
          eq(cloud_agent_environment_vars.delivery, 'env'),
          eq(cloud_agent_environment_vars.is_secret, true)
        )
      )
      .returning({ id: cloud_agent_environment_vars.id });
    if (deleted.length > 0) changed = true;
  }

  if (upserts.length > 0) {
    changed = true;
    const updatedAt = new Date().toISOString();
    await tx
      .insert(cloud_agent_environment_vars)
      .values(
        upserts.map(change => ({
          environment_id: environmentId,
          key: change.key,
          value: sealedValueOf(sealed, change.key),
          is_secret: true,
        }))
      )
      .onConflictDoUpdate({
        target: [cloud_agent_environment_vars.environment_id, cloud_agent_environment_vars.key],
        set: {
          value: sql`excluded.value`,
          is_secret: true,
          updated_at: updatedAt,
        },
      });
  }

  return changed;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type LockedEnvironmentDraftInput = {
  forEnvironmentId: string | null;
  egressRequiredHosts: string[] | null;
  copiedSecrets: readonly { key: string; value: string }[];
  copiedNetworkSecrets?: readonly {
    key: string;
    value: string;
    allowedHosts: string[] | null;
    injectionLocations: string[] | null;
  }[];
};

export type LockedEnvironmentCreateInput = DistributiveOmit<
  EnvironmentCreateInput,
  'networkSecrets'
> & {
  draft?: LockedEnvironmentDraftInput;
};

/**
 * Create a repository environment. The caller supplies the transaction so an
 * organization row can be locked through the whole write. Network secrets are
 * passed separately so the locked caller cannot trigger SSM I/O from the input.
 */
async function createEnvironmentInternal(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: DistributiveOmit<EnvironmentCreateInput, 'networkSecrets'>,
  networkSecretsInput: EnvironmentCreateInput['networkSecrets'],
  writes: NetworkSecretWrites | undefined,
  ownerAlreadyLocked: boolean,
  draft: LockedEnvironmentDraftInput | undefined
): Promise<{ id: string }> {
  const name = validateEnvironmentName(input.name);
  const repositoryColumns = repositoryColumnsOfCreate(input);
  const plainVars = validateEnvironmentPlainVars(input.plainVars);
  const secrets = validateEnvironmentSecrets(input.secrets);
  const copiedSecrets = draft?.copiedSecrets ?? [];
  const copiedNetworkSecrets = draft?.copiedNetworkSecrets ?? [];
  const networkSecrets = networkSecretsInput ?? [];
  // Copied rows keep their stored form, so the destination allocation must be able to read them.
  const networkStore = networkSecretAllocationStore(
    networkSecrets.length + copiedNetworkSecrets.length,
    input.sandboxAllocation,
    copiedNetworkSecrets.map(secret => parseStoredNetworkValue(secret.value))
  );
  validateNetworkSecretChanges(networkSecrets);
  assertNetworkSecretKeySpace(
    [
      ...Object.keys(plainVars),
      ...Object.keys(secrets),
      ...copiedSecrets.map(secret => secret.key),
    ],
    [...networkSecrets.map(secret => secret.key), ...copiedNetworkSecrets.map(secret => secret.key)]
  );
  const commands = validateEnvironmentCommands(input.commands);
  const startCommands = validateEnvironmentCommands(input.startCommands, 'Start');
  assertNoPlainSecretCollision(plainVars, [
    ...Object.keys(secrets),
    ...copiedSecrets.map(secret => secret.key),
  ]);
  validateEnvironmentVarCount(
    Object.keys(plainVars).length +
      Object.keys(secrets).length +
      copiedSecrets.length +
      copiedNetworkSecrets.length +
      networkSecrets.length
  );
  const egress = resolveEnvironmentEgressPolicy(input);

  // External SSM writes and Cloud KMS seals finish before any row lock is
  // taken, so no lock is held across network I/O.
  const networkRows = await mapWithKmsConcurrency(networkSecrets, secret =>
    networkSecretRow(networkStore, encryption, secret, undefined, writes, () =>
      buildAgentNetworkSecretAad(input.owner, secret.key)
    )
  );
  const sealedSecrets = await sealEnvironmentSecrets(
    encryption,
    input.owner,
    Object.entries(secrets)
  );

  if (input.owner.type === 'organization' && !ownerAlreadyLocked) {
    await lockActiveOrganization(tx, input.owner.id);
  }

  const [environment] = await tx
    .insert(cloud_agent_environments)
    .values({
      ...(input.id === undefined ? {} : { id: input.id }),
      owned_by_user_id: input.owner.type === 'user' ? input.owner.id : null,
      owned_by_organization_id: input.owner.type === 'organization' ? input.owner.id : null,
      created_by_user_id: input.createdByUserId,
      name,
      ...repositoryColumns,
      commands,
      start_commands: startCommands,
      sandbox_allocation: input.sandboxAllocation ?? null,
      egress_mode: egress?.egress_mode ?? null,
      egress_allowlist: egress?.egress_allowlist ?? null,
      ...(draft === undefined
        ? {}
        : {
            is_draft: true,
            draft_for_environment_id: draft.forEnvironmentId,
            egress_required_hosts: draft.egressRequiredHosts,
          }),
    })
    .returning({ id: cloud_agent_environments.id });

  if (!environment) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Environment creation failed' });
  }

  const variableValues = [
    ...networkRows.map(row => ({ environment_id: environment.id, ...row })),
    ...copiedNetworkSecrets.map(secret => ({
      environment_id: environment.id,
      key: secret.key,
      value: secret.value,
      is_secret: true,
      delivery: 'network' as const,
      allowed_hosts: secret.allowedHosts,
      injection_locations: secret.injectionLocations,
    })),
    ...Object.entries(plainVars).map(([key, value]) => ({
      environment_id: environment.id,
      key,
      value,
      is_secret: false,
    })),
    ...Object.keys(secrets).map(key => ({
      environment_id: environment.id,
      key,
      value: sealedValueOf(sealedSecrets, key),
      is_secret: true,
    })),
    ...copiedSecrets.map(secret => ({
      environment_id: environment.id,
      key: secret.key,
      value: secret.value,
      is_secret: true,
    })),
  ];
  if (variableValues.length > 0) {
    await tx.insert(cloud_agent_environment_vars).values(variableValues);
  }

  return { id: environment.id };
}

/**
 * Create an environment inside the caller-owned transaction.
 *
 * For an AWS-allocated sandbox, `networkSecrets` are written to SSM before the
 * transaction's row locks are taken, so the caller must supply `writes` (a
 * `NetworkSecretWrites` instance) and invoke this function through
 * `writes.settle(db, () => ...)`. On rollback, settle removes SSM parameters
 * created by this attempt; on commit, any parameters retired by this call are
 * deleted only when no stored variable or setup run references them and no
 * live workspace pins them.
 */
export async function createEnvironment(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: EnvironmentCreateInput,
  writes?: NetworkSecretWrites
): Promise<{ id: string }> {
  return createEnvironmentInternal(
    tx,
    encryption,
    input,
    input.networkSecrets,
    writes,
    false,
    undefined
  );
}

/**
 * Package-private create for callers that already hold the organization
 * FOR SHARE lock. Not re-exported from the package root so external callers
 * cannot skip organization locking. Network secret writes are omitted so no
 * external SSM I/O runs while the locks are held; the caller passes an
 * encryption from `presealSecrets` so no Cloud KMS call runs under them either.
 */
export async function createEnvironmentWithLockedOwner(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: LockedEnvironmentCreateInput
): Promise<{ id: string }> {
  // Pass no network secrets, so a caller bypassing the type cannot trigger
  // SSM I/O while the surrounding locks are held.
  return createEnvironmentInternal(tx, encryption, input, undefined, undefined, true, input.draft);
}

type StoredUpdateVarRow = {
  key: string;
  plainValue: string | null;
  isSecret: boolean;
  delivery: string;
  networkValue: string | null;
};

async function readUpdateVariables(
  db: Pick<WorkerDb, 'select'>,
  environmentId: string
): Promise<StoredUpdateVarRow[]> {
  return db
    .select({
      key: cloud_agent_environment_vars.key,
      // Only plaintext values are compared, so secret envelopes stay out of
      // the row payload.
      plainValue: sql<
        string | null
      >`case when ${cloud_agent_environment_vars.is_secret} then null else ${cloud_agent_environment_vars.value} end`,
      isSecret: cloud_agent_environment_vars.is_secret,
      delivery: cloud_agent_environment_vars.delivery,
      // A network row holds a sealed envelope or an SSM reference, never a plaintext value.
      networkValue: sql<
        string | null
      >`case when ${cloud_agent_environment_vars.delivery} = 'network' then ${cloud_agent_environment_vars.value} else null end`,
    })
    .from(cloud_agent_environment_vars)
    .where(eq(cloud_agent_environment_vars.environment_id, environmentId));
}

function sameNullableStrings(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined
): boolean {
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || right === undefined) return false;
  return sameStrings(left, right);
}

/**
 * Update an environment. Plain vars and commands are replaced when supplied;
 * secrets are an explicit change list and absent keys are retained.
 */
async function updateEnvironmentInternal(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: EnvironmentUpdateInput,
  writes: NetworkSecretWrites | undefined,
  lockedEnvironment: CloudAgentEnvironment | undefined
): Promise<{ configurationRevision: number }> {
  const name = input.name === undefined ? undefined : validateEnvironmentName(input.name);
  const plainVars =
    input.plainVars === undefined ? undefined : validateEnvironmentPlainVars(input.plainVars);
  const commands =
    input.commands === undefined ? undefined : validateEnvironmentCommands(input.commands);
  const startCommands =
    input.startCommands === undefined
      ? undefined
      : validateEnvironmentCommands(input.startCommands, 'Start');
  const secretChanges = input.secrets;
  const networkChanges = input.networkSecrets ?? [];
  validateNetworkSecretChanges(networkChanges);
  const egress = resolveEnvironmentEgressPolicy(input);
  const requiredHosts = resolveEnvironmentRequiredHosts(input.requiredHosts);

  // Under unrestricted (or unset) egress the setup agent may record required
  // hosts without user approval. Switching to allowlist without an explicit
  // requiredHosts input treats those hosts as unapproved and clears them.
  const resolvedRequiredHosts = (environment: CloudAgentEnvironment): string[] => {
    if (requiredHosts !== undefined) return requiredHosts;
    if (egress?.egress_mode === 'allowlist' && environment.egress_mode !== 'allowlist') {
      return [];
    }
    return environment.egress_required_hosts ?? [];
  };

  if (secretChanges !== undefined) {
    for (const change of secretChanges) {
      assertValidEnvironmentKey(change.key);
      if (!('delete' in change)) validateEnvironmentSecretValue(change.value);
    }
  }

  const finalSecretChanges = finalSecretChangeByKey(secretChanges ?? []);
  const ownerSecretKeys =
    lockedEnvironment === undefined && finalSecretChanges.size > 0
      ? new Set(finalSecretChanges.keys())
      : undefined;
  const addedSecretKeys = [...finalSecretChanges.values()]
    .filter(change => !('delete' in change))
    .map(change => change.key);
  // Submitted additions can only raise the stored variable count, so this
  // bound rejects an oversized request before the transaction reaches the
  // database. The resulting count is checked once the stored rows are read.
  validateEnvironmentVarCount(Object.keys(plainVars ?? {}).length + addedSecretKeys.length);

  const changesVariables =
    plainVars !== undefined ||
    (secretChanges !== undefined && secretChanges.length > 0) ||
    networkChanges.length > 0;
  const hasNetworkUpserts = networkChanges.some(change => !('delete' in change));
  const secretUpserts = [...finalSecretChanges.values()].flatMap(change =>
    'delete' in change ? [] : [[change.key, change.value] as const]
  );
  // A caller that does not hold the environment is refused before any Cloud KMS call; the locked
  // read below still decides the write. A locked caller already holds the row.
  if (sealsWithKms(encryption) && lockedEnvironment === undefined && secretUpserts.length > 0) {
    if (input.owner.type === 'organization') {
      const [organization] = await tx
        .select({ id: organizations.id, deletedAt: organizations.deleted_at })
        .from(organizations)
        .where(and(eq(organizations.id, input.owner.id), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization || organization.deletedAt !== null) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
    }
    const [owned] = await tx
      .select({ id: cloud_agent_environments.id })
      .from(cloud_agent_environments)
      .where(
        and(
          eq(cloud_agent_environments.id, input.environmentId),
          buildEnvironmentOwnershipCondition(input.owner)
        )
      )
      .limit(1);
    if (!owned) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
  }
  // Sealed before any row lock is taken, so no lock is held across Cloud KMS.
  const sealedSecrets = await sealEnvironmentSecrets(encryption, input.owner, secretUpserts);

  const assertEnvironmentPolicy = (environment: CloudAgentEnvironment): void => {
    if (
      environment.is_draft &&
      environment.draft_for_environment_id !== null &&
      (input.egressMode !== undefined || input.egressAllowlist !== undefined)
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Change the network policy on the target environment',
      });
    }

    if (requiredHosts !== undefined || egress !== undefined) {
      const allowedHosts =
        egress === undefined
          ? (environment.egress_allowlist ?? [])
          : (egress.egress_allowlist ?? []);
      assertEffectiveAllowlistWithinLimit(allowedHosts, resolvedRequiredHosts(environment));
    }
  };

  const deriveUpdateState = (
    environment: CloudAgentEnvironment,
    storedVars: StoredUpdateVarRow[]
  ) => {
    const storedPlainVars: Record<string, string> = {};
    for (const row of storedVars) {
      if (row.delivery === 'env' && !row.isSecret && row.plainValue !== null) {
        storedPlainVars[row.key] = row.plainValue;
      }
    }
    const storedPlainKeys = new Set(Object.keys(storedPlainVars));
    const changedSecretKeys = new Set(finalSecretChanges.keys());
    const retainedSecretKeys = storedVars
      .filter(row => row.delivery === 'env' && row.isSecret && !changedSecretKeys.has(row.key))
      .map(row => row.key);
    const networkKeys = new Set(
      storedVars.filter(row => row.delivery === 'network').map(row => row.key)
    );
    for (const change of networkChanges) {
      if ('delete' in change) networkKeys.delete(change.key);
      else networkKeys.add(change.key);
    }
    assertNetworkSecretKeySpace(
      [...Object.keys(plainVars ?? storedPlainVars), ...retainedSecretKeys, ...addedSecretKeys],
      networkKeys
    );
    const storedNetwork = new Map(
      storedVars.flatMap(row =>
        row.delivery === 'network' && row.networkValue !== null
          ? [[row.key, parseStoredNetworkValue(row.networkValue)] as const]
          : []
      )
    );
    const changedNetworkKeys = new Set(networkChanges.map(change => change.key));
    const networkStore = networkSecretAllocationStore(
      networkKeys.size,
      input.sandboxAllocation === undefined
        ? environment.sandbox_allocation
        : input.sandboxAllocation,
      [...storedNetwork].flatMap(([key, value]) => (changedNetworkKeys.has(key) ? [] : [value]))
    );

    // The variable cap is decided from the resulting set, before the first
    // write, so one request cannot spend database work per submitted entry.
    if (changesVariables) {
      // An added secret under a stored plaintext key reuses that row instead of
      // adding one, and a plaintext replacement drops keys it does not carry.
      const reusedPlainKeys =
        plainVars === undefined
          ? addedSecretKeys.filter(key => storedPlainKeys.has(key)).length
          : 0;
      validateEnvironmentVarCount(
        (plainVars === undefined
          ? storedPlainKeys.size - reusedPlainKeys
          : Object.keys(plainVars).length) +
          retainedSecretKeys.length +
          addedSecretKeys.length +
          networkKeys.size
      );
    }
    const repositoriesUpdate =
      input.repositories === undefined
        ? undefined
        : planRepositoriesUpdate(environment, input.repositories);

    // Build inputs change when a repository update alters the plan, when the
    // submitted commands, plaintext variables, or required hosts differ from
    // the stored ones, when an environment secret is added, replaced, or
    // removed, or when a network secret is upserted or a stored network-secret
    // row is deleted. Submitted secret values are never compared: the stored
    // values are encrypted.
    const plainVarsChanged = plainVars !== undefined && !sameRecord(plainVars, storedPlainVars);
    let buildInputsChanged =
      repositoriesUpdate?.changed === true ||
      (commands !== undefined && !sameStrings(commands, environment.commands)) ||
      plainVarsChanged;
    if (!buildInputsChanged) {
      buildInputsChanged = !sameStrings(
        resolvedRequiredHosts(environment),
        environment.egress_required_hosts ?? []
      );
    }
    if (plainVars !== undefined) {
      assertNoPlainSecretCollision(plainVars, [...retainedSecretKeys, ...addedSecretKeys]);
    }

    return {
      retainedSecretKeys,
      storedNetwork,
      networkStore,
      repositoriesUpdate,
      plainVarsChanged,
      buildInputsChanged,
    };
  };

  let environment: CloudAgentEnvironment;
  let state: ReturnType<typeof deriveUpdateState>;
  let networkRows: Awaited<ReturnType<typeof networkSecretRow>>[] = [];
  let draftSetupRun: Awaited<ReturnType<typeof lockDraftSetupRun>> | undefined;

  if (lockedEnvironment !== undefined) {
    environment = lockedEnvironment;
    assertEnvironmentPolicy(environment);
    const storedVars =
      changesVariables || input.sandboxAllocation !== undefined
        ? await readUpdateVariables(tx, input.environmentId)
        : [];
    state = deriveUpdateState(environment, storedVars);
  } else if (hasNetworkUpserts) {
    // Read the configuration without a row lock, compute the SSM writes, and
    // run them before acquiring the canonical locks. A concurrent change is
    // rejected after locking, so the caller's `writes.settle` cleans up any
    // parameters this attempt created.
    const [preflight] = await tx
      .select()
      .from(cloud_agent_environments)
      .where(
        and(
          eq(cloud_agent_environments.id, input.environmentId),
          buildEnvironmentOwnershipCondition(input.owner)
        )
      )
      .limit(1);
    if (!preflight) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    assertEnvironmentPolicy(preflight);
    const preflightVars =
      changesVariables || input.sandboxAllocation !== undefined
        ? await readUpdateVariables(tx, input.environmentId)
        : [];
    state = deriveUpdateState(preflight, preflightVars);
    networkRows = await mapWithKmsConcurrency(
      networkChanges.flatMap(change => ('delete' in change ? [] : [change])),
      change =>
        networkSecretRow(
          state.networkStore,
          encryption,
          change,
          state.storedNetwork.get(change.key),
          writes,
          () => buildAgentNetworkSecretAad(input.owner, change.key)
        )
    );

    if (input.owner.type === 'organization') {
      await lockActiveOrganization(tx, input.owner.id);
    }
    if (ownerSecretKeys !== undefined) {
      draftSetupRun = await lockDraftSetupRun(tx, input.environmentId, input.owner);
    }
    const [locked] = await tx
      .select()
      .from(cloud_agent_environments)
      .where(
        and(
          eq(cloud_agent_environments.id, input.environmentId),
          buildEnvironmentOwnershipCondition(input.owner)
        )
      )
      .for('update')
      .limit(1);
    if (!locked) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    if (
      locked.configuration_revision !== preflight.configuration_revision ||
      locked.sandbox_allocation !== preflight.sandbox_allocation ||
      locked.updated_at !== preflight.updated_at
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Environment changed while updating network secrets. Retry the update.',
      });
    }
    environment = locked;
  } else {
    if (input.owner.type === 'organization') {
      await lockActiveOrganization(tx, input.owner.id);
    }
    if (ownerSecretKeys !== undefined) {
      draftSetupRun = await lockDraftSetupRun(tx, input.environmentId, input.owner);
    }
    const [locked] = await tx
      .select()
      .from(cloud_agent_environments)
      .where(
        and(
          eq(cloud_agent_environments.id, input.environmentId),
          buildEnvironmentOwnershipCondition(input.owner)
        )
      )
      .for('update')
      .limit(1);
    if (!locked) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    environment = locked;
    assertEnvironmentPolicy(environment);
    const storedVars =
      changesVariables || input.sandboxAllocation !== undefined
        ? await readUpdateVariables(tx, input.environmentId)
        : [];
    state = deriveUpdateState(environment, storedVars);
  }

  const networkDeleteKeys = networkChanges.flatMap(change =>
    'delete' in change ? [change.key] : []
  );
  if (networkDeleteKeys.length > 0) {
    const deleted = await tx
      .delete(cloud_agent_environment_vars)
      .where(
        and(
          eq(cloud_agent_environment_vars.environment_id, input.environmentId),
          inArray(cloud_agent_environment_vars.key, networkDeleteKeys),
          eq(cloud_agent_environment_vars.delivery, 'network')
        )
      )
      .returning({ key: cloud_agent_environment_vars.key });
    if (deleted.length > 0) {
      state.buildInputsChanged = true;
      for (const { key } of deleted) {
        const previous = state.storedNetwork.get(key);
        if (previous && 'aws' in previous) writes?.retire(previous.aws);
      }
    }
  }
  if (networkRows.length > 0) {
    const updatedAt = new Date().toISOString();
    await tx
      .insert(cloud_agent_environment_vars)
      .values(networkRows.map(columns => ({ environment_id: input.environmentId, ...columns })))
      .onConflictDoUpdate({
        target: [cloud_agent_environment_vars.environment_id, cloud_agent_environment_vars.key],
        set: {
          value: sql`excluded.value`,
          is_secret: sql`excluded.is_secret`,
          delivery: sql`excluded.delivery`,
          allowed_hosts: sql`excluded.allowed_hosts`,
          injection_locations: sql`excluded.injection_locations`,
          updated_at: updatedAt,
        },
      });
    state.buildInputsChanged = true;
  }

  if (secretChanges !== undefined && secretChanges.length > 0) {
    if (await applySecretChanges(tx, input.environmentId, sealedSecrets, secretChanges)) {
      state.buildInputsChanged = true;
    }
  }

  if (
    draftSetupRun &&
    isOpenSetupRunStatus(draftSetupRun.status) &&
    environment.is_draft &&
    ownerSecretKeys !== undefined
  ) {
    const currentKeys = draftSetupRun.data.generated_secret_keys ?? [];
    const nextKeys = currentKeys.filter(key => !ownerSecretKeys.has(key));
    if (nextKeys.length !== currentKeys.length) {
      await tx
        .update(cloud_agent_environment_setup_runs)
        .set({
          data: sql`${cloud_agent_environment_setup_runs.data} || ${JSON.stringify({ generated_secret_keys: nextKeys })}::jsonb`,
        })
        .where(eq(cloud_agent_environment_setup_runs.id, draftSetupRun.id));
    }
  }

  if (plainVars !== undefined && state.plainVarsChanged) {
    await replacePlainVars(tx, input.environmentId, plainVars);
  }

  // Name, allocation and network-policy columns are not build inputs; the derived
  // egress_required_hosts set is, so a change to it advances configuration_revision.
  // All column changes go into one UPDATE (none for a no-op edit).
  const updateValues = {
    ...(name !== undefined && name !== environment.name ? { name } : {}),
    ...(input.sandboxAllocation !== undefined &&
    input.sandboxAllocation !== environment.sandbox_allocation
      ? { sandbox_allocation: input.sandboxAllocation }
      : {}),
    ...(egress !== undefined &&
    (egress.egress_mode !== environment.egress_mode ||
      !sameNullableStrings(egress.egress_allowlist, environment.egress_allowlist))
      ? { egress_mode: egress.egress_mode, egress_allowlist: egress.egress_allowlist }
      : {}),
    ...(commands !== undefined && !sameStrings(commands, environment.commands) ? { commands } : {}),
    ...(startCommands !== undefined && !sameStrings(startCommands, environment.start_commands)
      ? { start_commands: startCommands }
      : {}),
    ...(!sameStrings(resolvedRequiredHosts(environment), environment.egress_required_hosts ?? [])
      ? { egress_required_hosts: resolvedRequiredHosts(environment) }
      : {}),
    ...(state.repositoriesUpdate?.changed
      ? {
          repositories: state.repositoriesUpdate.repositories,
          platform: null,
          repo_full_name: null,
          gitlab_clone_url: null,
          bitbucket_workspace_uuid: null,
          bitbucket_repository_uuid: null,
        }
      : {}),
    // The row is locked FOR UPDATE above, so the increment is serialized with
    // every other edit of this environment.
    ...(state.buildInputsChanged
      ? {
          configuration_revision: sql`${cloud_agent_environments.configuration_revision} + 1`,
        }
      : {}),
  };

  if (Object.keys(updateValues).length === 0) {
    return { configurationRevision: environment.configuration_revision };
  }
  const [updated] = await tx
    .update(cloud_agent_environments)
    .set(updateValues)
    .where(eq(cloud_agent_environments.id, input.environmentId))
    .returning({ configurationRevision: cloud_agent_environments.configuration_revision });
  if (!updated) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
  return { configurationRevision: updated.configurationRevision };
}

/**
 * Update an environment inside the caller-owned transaction.
 *
 * For an AWS-allocated sandbox, network-secret upserts write to SSM before the
 * environment row is locked, so a concurrent-change conflict or rolled-back
 * transaction relies on `writes.settle(db, () => ...)` to remove parameters
 * created by the attempt. Retired parameters (replaced or deleted secrets) are
 * marked with `writes.retire()` inside the transaction and deleted by settle
 * after a successful commit, only when unreferenced and unpinned. Callers
 * serving AWS-allocated environments must supply `writes` and invoke this
 * function through `writes.settle`.
 */
export async function updateEnvironment(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: EnvironmentUpdateInput,
  writes?: NetworkSecretWrites
): Promise<{ configurationRevision: number }> {
  return updateEnvironmentInternal(tx, encryption, input, writes, undefined);
}

export type LockedEnvironmentUpdateInput = Omit<
  EnvironmentUpdateInput,
  'environmentId' | 'networkSecrets'
>;

/**
 * Package-private update for callers that already hold the organization
 * FOR SHARE lock and the environment FOR UPDATE lock. The environment id is
 * derived from the locked row, and network secret writes are omitted so no
 * external SSM I/O runs while the locks are held; the caller passes an
 * encryption from `presealSecrets` so no Cloud KMS call runs under them either.
 */
export async function updateLockedEnvironment(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: LockedEnvironmentUpdateInput,
  lockedEnvironment: CloudAgentEnvironment
): Promise<{ configurationRevision: number }> {
  return updateEnvironmentInternal(
    tx,
    encryption,
    { ...input, environmentId: lockedEnvironment.id },
    undefined,
    lockedEnvironment
  );
}

/**
 * Delete an environment inside a transaction.
 *
 * Network secret refs are only marked for retirement inside the transaction via
 * `writes.retire()`; SSM deletion happens only when the caller awaits
 * `writes.settle(db, () => ...)` after this function returns. Settle deletes a
 * retired parameter only when no stored variable or setup run references it
 * and no live workspace pins it, so callers deleting AWS-allocated environments
 * should supply `writes` and wrap the call in `writes.settle`.
 */
export async function deleteEnvironment(
  db: WorkerDb,
  environmentId: string,
  owner: EnvironmentOwner,
  writes?: NetworkSecretWrites
): Promise<void> {
  await db.transaction(async tx => {
    if (owner.type === 'organization') {
      await lockActiveOrganization(tx, owner.id);
    }
    const networkValues = await tx
      .select({ value: cloud_agent_environment_vars.value })
      .from(cloud_agent_environment_vars)
      .where(
        and(
          eq(cloud_agent_environment_vars.environment_id, environmentId),
          eq(cloud_agent_environment_vars.delivery, 'network')
        )
      );

    const runs = cloud_agent_environment_setup_runs;
    const openRuns = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.status, [...OPEN_SETUP_RUN_STATUSES]),
          or(
            eq(runs.draft_environment_id, environmentId),
            eq(runs.target_environment_id, environmentId)
          )
        )
      )
      .for('update');

    const rows = await tx
      .delete(cloud_agent_environments)
      .where(
        and(
          eq(cloud_agent_environments.id, environmentId),
          buildEnvironmentOwnershipCondition(owner)
        )
      )
      .returning({ id: cloud_agent_environments.id });

    // A setup run cannot continue without its draft or its target. Cancel after the
    // delete: cancelling first made deleting a target fail with a draft foreign-key
    // violation during the cascade (see the target deletion test).
    if (openRuns.length > 0) {
      await tx
        .update(runs)
        .set({
          status: 'cancelled',
          data: sql`${runs.data} || '{"status_reason":"draft_deleted"}'::jsonb`,
          completed_at: new Date().toISOString(),
        })
        .where(
          inArray(
            runs.id,
            openRuns.map(run => run.id)
          )
        );
    }

    if (rows.length === 0) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    // The caller deletes the SSM parameters after commit, once nothing else names them.
    for (const { value } of networkValues) {
      const ref = storedAwsNetworkSecret(value);
      if (ref) writes?.retire(ref);
    }
  });
}

/** Read only the saved sandbox allocation of an environment under its owner. */
export async function getEnvironmentAllocation(
  db: WorkerDb,
  environmentId: string,
  owner: EnvironmentOwner
): Promise<string | null> {
  const [environment] = await db
    .select({ sandboxAllocation: cloud_agent_environments.sandbox_allocation })
    .from(cloud_agent_environments)
    .where(
      and(eq(cloud_agent_environments.id, environmentId), buildEnvironmentOwnershipCondition(owner))
    )
    .limit(1);

  if (!environment) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }

  return environment.sandboxAllocation;
}

type EnvironmentVarRow = {
  key: string;
  value: string | null;
  isSecret: boolean;
  delivery: 'env' | 'network';
  allowedHosts: string[] | null;
  locations: string[] | null;
  createdAt: string;
  updatedAt: string;
};

function buildEnvironmentResponse(
  environment: CloudAgentEnvironment,
  vars: readonly EnvironmentVarRow[]
): EnvironmentResponse {
  const plainVars: EnvironmentResponse['plainVars'] = [];
  const secretKeys: string[] = [];
  const networkSecrets: NonNullable<EnvironmentResponse['networkSecrets']> = [];
  for (const row of vars) {
    if (row.delivery === 'network') {
      networkSecrets.push({
        key: row.key,
        ...networkSecretStoredPolicySchema.parse(row),
      });
    } else if (row.isSecret) {
      secretKeys.push(row.key);
    } else if (row.value !== null) {
      plainVars.push({
        key: row.key,
        value: row.value,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }
  }

  return {
    ...toBaseResponseColumns(environment),
    ...identityResponseOf(environment),
    plainVars,
    commands: environment.commands,
    startCommands: environment.start_commands,
    egressMode: environment.egress_mode,
    egressAllowlist: environment.egress_allowlist,
    egressRequiredHosts: environment.egress_required_hosts ?? [],
    isDraft: environment.is_draft,
    secretKeys,
    networkSecrets,
  };
}

const environmentVarSelection = {
  key: cloud_agent_environment_vars.key,
  // Secret envelopes and SSM references never leave Postgres.
  value: sql<
    string | null
  >`case when ${cloud_agent_environment_vars.is_secret} then null else ${cloud_agent_environment_vars.value} end`,
  isSecret: cloud_agent_environment_vars.is_secret,
  delivery: cloud_agent_environment_vars.delivery,
  allowedHosts: cloud_agent_environment_vars.allowed_hosts,
  locations: cloud_agent_environment_vars.injection_locations,
  createdAt: cloud_agent_environment_vars.created_at,
  updatedAt: cloud_agent_environment_vars.updated_at,
};

export async function getEnvironment(
  db: WorkerDb,
  environmentId: string,
  owner: EnvironmentOwner
): Promise<EnvironmentResponse> {
  const [environment] = await db
    .select()
    .from(cloud_agent_environments)
    .where(
      and(eq(cloud_agent_environments.id, environmentId), buildEnvironmentOwnershipCondition(owner))
    )
    .limit(1);

  if (!environment) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }

  const vars = await db
    .select(environmentVarSelection)
    .from(cloud_agent_environment_vars)
    .where(eq(cloud_agent_environment_vars.environment_id, environmentId))
    .orderBy(cloud_agent_environment_vars.key);

  return buildEnvironmentResponse(environment, vars);
}

/** Fetch multiple owned environments and their variables in at most two batched queries. */
export async function getEnvironments(
  db: WorkerDb,
  environmentIds: readonly string[],
  owner: EnvironmentOwner
): Promise<Map<string, EnvironmentResponse>> {
  const uniqueIds = [...new Set(environmentIds)];
  if (uniqueIds.length === 0) return new Map();

  const environments = await db
    .select()
    .from(cloud_agent_environments)
    .where(
      and(
        inArray(cloud_agent_environments.id, uniqueIds),
        buildEnvironmentOwnershipCondition(owner)
      )
    );

  if (environments.length === 0) return new Map();

  const vars = await db
    .select({
      environmentId: cloud_agent_environment_vars.environment_id,
      ...environmentVarSelection,
    })
    .from(cloud_agent_environment_vars)
    .where(
      inArray(
        cloud_agent_environment_vars.environment_id,
        environments.map(environment => environment.id)
      )
    )
    .orderBy(
      asc(cloud_agent_environment_vars.environment_id),
      asc(cloud_agent_environment_vars.key)
    );

  const varsByEnvironment = new Map<string, EnvironmentVarRow[]>();
  for (const row of vars) {
    const rows = varsByEnvironment.get(row.environmentId);
    if (rows) {
      rows.push(row);
    } else {
      varsByEnvironment.set(row.environmentId, [row]);
    }
  }

  const responses = new Map<string, EnvironmentResponse>();
  for (const environment of environments) {
    responses.set(
      environment.id,
      buildEnvironmentResponse(environment, varsByEnvironment.get(environment.id) ?? [])
    );
  }
  return responses;
}

/**
 * Fetch only the names of multiple owned environments in one batched query.
 * Returns a map keyed by environment id; ids that are not owned are omitted.
 */
export async function getEnvironmentNames(
  db: WorkerDb,
  environmentIds: readonly string[],
  owner: EnvironmentOwner
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(environmentIds)];
  if (uniqueIds.length === 0) return new Map();

  const environments = await db
    .select({ id: cloud_agent_environments.id, name: cloud_agent_environments.name })
    .from(cloud_agent_environments)
    .where(
      and(
        inArray(cloud_agent_environments.id, uniqueIds),
        buildEnvironmentOwnershipCondition(owner)
      )
    );

  return new Map(environments.map(environment => [environment.id, environment.name]));
}

type EnvironmentSummaryRow = {
  environment: CloudAgentEnvironment;
  plainVarCount: number | string | null;
  secretCount: number | string | null;
};

/**
 * Per-environment variable counts joined in the same statement as the listing,
 * so rows and counts share one MVCC snapshot. The aggregate is correlated to the
 * outer environment and uses the environment_id index.
 */
function environmentVariableCountsLateral(db: Pick<WorkerDb, 'select'>) {
  return db
    .select({
      plainVarCount:
        sql<number>`(count(*) filter (where not ${cloud_agent_environment_vars.is_secret}))::int`.as(
          'plain_var_count'
        ),
      secretCount:
        sql<number>`(count(*) filter (where ${cloud_agent_environment_vars.is_secret}))::int`.as(
          'secret_count'
        ),
    })
    .from(cloud_agent_environment_vars)
    .where(eq(cloud_agent_environment_vars.environment_id, cloud_agent_environments.id))
    .as('environment_variable_counts');
}

function summaryOfRow(row: EnvironmentSummaryRow): EnvironmentSummary {
  return {
    ...toBaseResponseColumns(row.environment),
    ...identityResponseOf(row.environment),
    plainVarCount: Number(row.plainVarCount ?? 0),
    secretCount: Number(row.secretCount ?? 0),
    commandCount: row.environment.commands.length,
  };
}

export async function listEnvironments(
  db: WorkerDb,
  owner: EnvironmentOwner,
  repository: EnvironmentRepositoryIdentity
): Promise<EnvironmentSummary[]> {
  const variableCounts = environmentVariableCountsLateral(db);
  const rows = await db
    .select({
      environment: cloud_agent_environments,
      plainVarCount: variableCounts.plainVarCount,
      secretCount: variableCounts.secretCount,
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .leftJoinLateral(variableCounts, sql`true`)
    .where(
      and(
        buildEnvironmentOwnershipCondition(owner),
        environmentContainsRepository(repository),
        eq(cloud_agent_environments.is_draft, false),
        isNull(organizations.deleted_at)
      )
    )
    .orderBy(asc(cloud_agent_environments.name), asc(cloud_agent_environments.id));

  return rows.map(summaryOfRow);
}

/** List every environment an owner has, across all repositories. */
export async function listEnvironmentsForOwner(
  db: WorkerDb,
  owner: EnvironmentOwner
): Promise<EnvironmentSummary[]> {
  const variableCounts = environmentVariableCountsLateral(db);
  const rows = await db
    .select({
      environment: cloud_agent_environments,
      plainVarCount: variableCounts.plainVarCount,
      secretCount: variableCounts.secretCount,
    })
    .from(cloud_agent_environments)
    .leftJoinLateral(variableCounts, sql`true`)
    .where(
      and(buildEnvironmentOwnershipCondition(owner), eq(cloud_agent_environments.is_draft, false))
    )
    .orderBy(asc(cloud_agent_environments.name), asc(cloud_agent_environments.id));

  return rows.map(summaryOfRow);
}

export type HostedEnvironmentRepositorySummary = {
  platform: EnvironmentPlatform;
  repoFullName: string;
};

export type HostedEnvironmentSummary = {
  id: string;
  name: string;
  description: string | null;
  configurationRevision: number;
  repositories: HostedEnvironmentRepositorySummary[];
};

export type HostedEnvironmentCatalogPage = {
  environments: HostedEnvironmentSummary[];
  hasMore: boolean;
};

/**
 * Passive, display-safe environment choices for a hosted workspace catalog.
 * Reads only the owner's published environments containing the repository and
 * never loads variables, secrets, commands, egress, allocation or credentials.
 */
export async function listHostedEnvironmentSummaries(
  db: Pick<WorkerDb, 'select'>,
  input: {
    owner: EnvironmentOwner;
    repository: EnvironmentRepositoryIdentity;
    limit: number;
    offset: number;
  }
): Promise<HostedEnvironmentCatalogPage> {
  const rows = await db
    .select({
      id: cloud_agent_environments.id,
      name: cloud_agent_environments.name,
      configurationRevision: cloud_agent_environments.configuration_revision,
      repositories: cloud_agent_environments.repositories,
      platform: cloud_agent_environments.platform,
      repo_full_name: cloud_agent_environments.repo_full_name,
      gitlab_clone_url: cloud_agent_environments.gitlab_clone_url,
      bitbucket_workspace_uuid: cloud_agent_environments.bitbucket_workspace_uuid,
      bitbucket_repository_uuid: cloud_agent_environments.bitbucket_repository_uuid,
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        buildEnvironmentOwnershipCondition(input.owner),
        environmentContainsRepository(input.repository),
        eq(cloud_agent_environments.is_draft, false),
        isNull(organizations.deleted_at)
      )
    )
    .orderBy(asc(cloud_agent_environments.name), asc(cloud_agent_environments.id))
    .limit(input.limit + 1)
    .offset(input.offset);

  return {
    environments: rows.slice(0, input.limit).map(row => ({
      id: row.id,
      name: row.name,
      description: null,
      configurationRevision: row.configurationRevision,
      repositories: sandboxRepositoriesOf(row).map(repository => ({
        platform: repository.identity.platform,
        repoFullName: repository.repoFullName,
      })),
    })),
    hasMore: rows.length > input.limit,
  };
}

/**
 * Split variable rows into plaintext values and parsed secret envelopes. A KMS envelope carries
 * its row AAD, derived from the environment owner and key, so the Worker can open it later. The
 * owner, not the environment id, survives a setup run's draft fork, publish and revert copies.
 */
function splitVariables(
  owner: EnvironmentOwner,
  vars: ReadonlyArray<{
    key: string;
    value: string;
    isSecret: boolean;
    delivery: string;
    allowedHosts: string[] | null;
    locations: string[] | null;
  }>
): {
  plainVars: Record<string, string>;
  encryptedSecrets: EnvironmentBuildInput['encryptedSecrets'];
  networkSecrets: NetworkSecrets;
} {
  const plainVars: Record<string, string> = {};
  const encryptedSecrets: EnvironmentBuildInput['encryptedSecrets'] = {};
  const networkSecrets: NetworkSecrets = {};
  for (const variable of vars) {
    if (variable.delivery === 'network') {
      networkSecrets[variable.key] = storedNetworkSecret(variable, () =>
        buildAgentNetworkSecretAad(owner, variable.key)
      );
    } else if (variable.isSecret) {
      encryptedSecrets[variable.key] = bindEnvelopeAad(
        anyEncryptedEnvelopeSchema.parse(JSON.parse(variable.value)),
        () => buildAgentEnvVarAad(owner, variable.key)
      );
    } else {
      plainVars[variable.key] = variable.value;
    }
  }
  return { plainVars, encryptedSecrets, networkSecrets };
}

type StoredEnvironmentVariableRow = {
  key: string;
  value: string;
  isSecret: boolean;
  delivery: string;
  allowedHosts: string[] | null;
  locations: string[] | null;
};

/**
 * The variable rows for the environment in the outer query, aggregated in one
 * statement so the environment and its variables share one MVCC snapshot.
 */
function environmentVariablesSql(options?: {
  skipDraft?: boolean;
}): SQL<StoredEnvironmentVariableRow[]> {
  const aggregated = sql<StoredEnvironmentVariableRow[]>`coalesce((
    select json_agg(json_build_object(
      'key', ${cloud_agent_environment_vars.key},
      'value', ${cloud_agent_environment_vars.value},
      'isSecret', ${cloud_agent_environment_vars.is_secret},
      'delivery', ${cloud_agent_environment_vars.delivery},
      'allowedHosts', ${cloud_agent_environment_vars.allowed_hosts},
      'locations', ${cloud_agent_environment_vars.injection_locations}
    ) order by ${cloud_agent_environment_vars.key})
    from ${cloud_agent_environment_vars}
    where ${cloud_agent_environment_vars.environment_id} = ${cloud_agent_environments.id}
  ), '[]'::json)`;
  return options?.skipDraft
    ? sql<
        StoredEnvironmentVariableRow[]
      >`case when ${cloud_agent_environments.is_draft} then '[]'::json else ${aggregated} end`
    : aggregated;
}

/**
 * Variables for an implicit repository lookup. Aggregation only runs when the
 * statement matched exactly one environment; a conflict needs names and ids
 * only, so it must not read or serialize variable rows.
 */
function singleEnvironmentVariablesSql(): SQL<StoredEnvironmentVariableRow[]> {
  return sql<
    StoredEnvironmentVariableRow[]
  >`case when count(*) over () = 1 then ${environmentVariablesSql()} else '[]'::json end`;
}

function sessionEnvironmentOf(
  environment: CloudAgentEnvironment,
  vars: readonly StoredEnvironmentVariableRow[]
): EnvironmentForSession {
  const { plainVars, encryptedSecrets, networkSecrets } = splitVariables(
    ownerOf(environment),
    vars
  );
  const repositories = readRepositories(environment);
  return {
    layer: {
      envVars: plainVars,
      encryptedSecrets,
      networkSecrets,
      setupCommands: environment.commands,
      startCommands: environment.start_commands,
      ...(repositories ? { repositories: repositories.map(referenceRepositoryOf) } : {}),
    },
    reference: referenceOf(environment),
    sandboxAllocation: environment.sandbox_allocation,
    egressMode: environment.egress_mode,
    egressAllowlist: environment.egress_allowlist,
    egressRequiredHosts: environment.egress_required_hosts ?? [],
  };
}

/**
 * The outcome of resolving a session's environment. `none`, `conflict` and the
 * two `requested-*` statuses carry no environment: the caller decides whether
 * each fails the session or runs it with no environment.
 */
export type EnvironmentSessionResolution =
  | { status: 'match'; environment: EnvironmentForSession }
  | Exclude<EnvironmentSelection, { status: 'match' }>;

/**
 * Load the environment of a session's launch repository: the primitives the
 * session merges, the authorized reference that travels beside them, and the saved
 * allocation. A V1 environment matches by its identity columns and a V2
 * environment by containment of the repository.
 *
 * With `environmentId`, only that environment is considered. Without one, several
 * matches are a `conflict` and no environment is chosen. Drafts stay invisible
 * unless `allowDraft` names the setup run that owns the requested draft.
 */
export async function loadEnvironmentForSession(
  db: WorkerDb,
  input: {
    owner: EnvironmentOwner;
    repository: EnvironmentRepositoryIdentity;
    environmentId?: string;
    allowDraft?: { setupRunId: string };
  }
): Promise<EnvironmentSessionResolution> {
  if (input.environmentId !== undefined) {
    const draftVisibility =
      input.allowDraft === undefined
        ? eq(cloud_agent_environments.is_draft, false)
        : or(
            eq(cloud_agent_environments.is_draft, false),
            allowedDraftRunCondition({
              owner: input.owner,
              environmentId: input.environmentId,
              setupRunId: input.allowDraft.setupRunId,
            })
          );
    const [row] = await db
      .select({
        environment: cloud_agent_environments,
        vars: environmentVariablesSql(),
        containsRepository: sql<boolean>`coalesce(${environmentContainsRepository(input.repository)}, false)`,
      })
      .from(cloud_agent_environments)
      .leftJoin(
        organizations,
        eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
      )
      .where(
        and(
          eq(cloud_agent_environments.id, input.environmentId),
          buildEnvironmentOwnershipCondition(input.owner),
          draftVisibility,
          isNull(organizations.deleted_at)
        )
      )
      .limit(1);
    if (!row) return { status: 'requested-not-found' };
    if (!row.containsRepository) return { status: 'requested-without-repository' };
    return { status: 'match', environment: sessionEnvironmentOf(row.environment, row.vars) };
  }

  const rows = await db
    .select({
      environment: cloud_agent_environments,
      vars: singleEnvironmentVariablesSql(),
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        buildEnvironmentOwnershipCondition(input.owner),
        environmentContainsRepository(input.repository),
        eq(cloud_agent_environments.is_draft, false),
        isNull(organizations.deleted_at)
      )
    )
    .orderBy(asc(cloud_agent_environments.name), asc(cloud_agent_environments.id));

  if (rows.length === 0) return { status: 'none' };
  if (rows.length > 1) {
    return {
      status: 'conflict',
      environments: rows.map(({ environment }) => ({ id: environment.id, name: environment.name })),
    };
  }
  const [{ environment, vars }] = rows;
  return { status: 'match', environment: sessionEnvironmentOf(environment, vars) };
}

/**
 * The current owner, revision and repositories of an environment, or null when
 * it no longer exists, is a draft, or its owning organization is deleted. Build
 * admission and publication recheck this before acting.
 */
export async function readEnvironmentReference(
  db: Pick<WorkerDb, 'select'>,
  environmentId: string
): Promise<EnvironmentReference | null> {
  const [environment] = await db
    .select({
      id: cloud_agent_environments.id,
      owned_by_organization_id: cloud_agent_environments.owned_by_organization_id,
      owned_by_user_id: cloud_agent_environments.owned_by_user_id,
      configuration_revision: cloud_agent_environments.configuration_revision,
      repositories: cloud_agent_environments.repositories,
      platform: cloud_agent_environments.platform,
      repo_full_name: cloud_agent_environments.repo_full_name,
      gitlab_clone_url: cloud_agent_environments.gitlab_clone_url,
      bitbucket_workspace_uuid: cloud_agent_environments.bitbucket_workspace_uuid,
      bitbucket_repository_uuid: cloud_agent_environments.bitbucket_repository_uuid,
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        eq(cloud_agent_environments.id, environmentId),
        eq(cloud_agent_environments.is_draft, false),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  return environment === undefined ? null : referenceOf(environment);
}

/**
 * One environment loaded by its exact owner and id, for a caller that creates a
 * sandbox from an environment rather than from a launch repository. The values
 * come from one statement snapshot, so an edit cannot mix two revisions.
 * A draft is reported separately: it is not launchable, but the caller decides
 * the refusal.
 */
export type EnvironmentForSandboxResolution =
  | {
      status: 'match';
      environment: EnvironmentForSession;
      repositories: EnvironmentSandboxRepository[];
    }
  | { status: 'not-found' }
  | { status: 'draft' };

export async function loadEnvironmentForSandbox(
  db: WorkerDb,
  input: { owner: EnvironmentOwner; environmentId: string }
): Promise<EnvironmentForSandboxResolution> {
  const [row] = await db
    .select({
      environment: cloud_agent_environments,
      vars: environmentVariablesSql({ skipDraft: true }),
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        eq(cloud_agent_environments.id, input.environmentId),
        buildEnvironmentOwnershipCondition(input.owner),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  if (!row) return { status: 'not-found' as const };
  if (row.environment.is_draft) return { status: 'draft' as const };
  return {
    status: 'match' as const,
    environment: sessionEnvironmentOf(row.environment, row.vars),
    repositories: sandboxRepositoriesOf(row.environment),
  };
}

export type HostedEnvironmentResolution =
  | { status: 'match'; environment: EnvironmentForSession }
  | { status: 'draft' }
  | { status: 'foreign' }
  | { status: 'revoked' }
  | { status: 'incompatible' };

/**
 * An explicit environment selected for a hosted workspace, resolved against the
 * active owner and primary repository. Distinguishes draft, foreign ownership,
 * revoked/deleted availability and incompatible repository membership.
 */
export async function loadHostedEnvironmentForSession(
  db: WorkerDb,
  input: {
    owner: EnvironmentOwner;
    repository: EnvironmentRepositoryIdentity;
    environmentId: string;
  }
): Promise<HostedEnvironmentResolution> {
  const [row] = await db
    .select({
      environment: cloud_agent_environments,
      vars: environmentVariablesSql({ skipDraft: true }),
      containsRepository: sql<boolean>`coalesce(${environmentContainsRepository(input.repository)}, false)`,
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        eq(cloud_agent_environments.id, input.environmentId),
        buildEnvironmentOwnershipCondition(input.owner),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  if (row) {
    if (row.environment.is_draft) return { status: 'draft' };
    if (!row.containsRepository) return { status: 'incompatible' };
    return { status: 'match', environment: sessionEnvironmentOf(row.environment, row.vars) };
  }

  const [existing] = await db
    .select({
      ownedByUserId: cloud_agent_environments.owned_by_user_id,
      ownedByOrganizationId: cloud_agent_environments.owned_by_organization_id,
    })
    .from(cloud_agent_environments)
    .where(eq(cloud_agent_environments.id, input.environmentId))
    .limit(1);
  if (!existing) return { status: 'revoked' };
  const sameOwner =
    input.owner.type === 'user'
      ? existing.ownedByUserId === input.owner.id
      : existing.ownedByOrganizationId === input.owner.id;
  return { status: sameOwner ? 'revoked' : 'foreign' };
}

/**
 * Read one build's inputs consistently: the environment row and its variable
 * rows come from one statement snapshot, so a concurrent edit cannot mix two
 * revisions. Secrets stay encrypted envelopes. Null when the environment no
 * longer exists; drafts and soft-deleted organizations are excluded. A V2
 * build lists every repository and has no launch one.
 */
export async function loadEnvironmentBuildInput(
  db: WorkerDb,
  environmentId: string
): Promise<EnvironmentBuildInput | null> {
  const [row] = await db
    .select({
      environment: cloud_agent_environments,
      vars: environmentVariablesSql(),
    })
    .from(cloud_agent_environments)
    .leftJoin(
      organizations,
      eq(cloud_agent_environments.owned_by_organization_id, organizations.id)
    )
    .where(
      and(
        eq(cloud_agent_environments.id, environmentId),
        eq(cloud_agent_environments.is_draft, false),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  if (!row) return null;
  const environment = row.environment;
  const { plainVars, encryptedSecrets, networkSecrets } = splitVariables(
    ownerOf(environment),
    row.vars
  );
  const reference = referenceOf(environment);
  const common = {
    reference,
    commands: environment.commands,
    plainVars,
    encryptedSecrets,
    networkSecrets,
    sandboxAllocation: environment.sandbox_allocation,
    egressMode: environment.egress_mode,
    egressAllowlist: effectiveEgressAllowlist(
      environment.egress_mode,
      environment.egress_allowlist,
      environment.egress_required_hosts
    ),
  };
  return reference.repositories
    ? { ...common, repositories: reference.repositories }
    : { ...common, repoFullName: repositoryPathOf(environment) };
}
