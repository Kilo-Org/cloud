import type { WorkerDb } from '@kilocode/db';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
  environmentSetupRunDataSchema,
  organizations,
  setupRunStatusInSql,
  type EnvironmentSetupRunData,
  type CloudAgentEnvironment,
  type CloudAgentEnvironmentSetupRun,
  type EnvironmentSetupCheck,
  type EnvironmentSetupNetworkRequest,
  type EnvironmentSetupPreviousConfiguration,
  type EnvironmentSetupRunStatus,
  type EnvironmentSetupSecretRequest,
  type EnvironmentSetupTargetSettings,
  type EnvironmentSetupVerification,
} from '@kilocode/db/schema';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { egressDomainSchema, type EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import { randomUUID } from 'node:crypto';
import {
  ENVIRONMENT_SETUP_LIMITS,
  ABANDONABLE_SETUP_RUN_STATUSES,
  OPEN_SETUP_RUN_STATUSES,
  AGENT_WRITABLE_SETUP_RUN_STATUSES,
  STALE_DRAFT_SETUP_RUN_STATUSES,
  effectiveEgressAllowlist,
  evaluateCompletionGate,
  hasDuplicateCheckNames,
  isHighPrivilegeSecretKey,
  isOpenSetupRunStatus,
  isResumableSetupRunStatus,
  isStaleDraftSetupRunStatus,
  pendingRequestCount,
} from './environment-setup-contracts';
import type { ENVIRONMENT_SETUP_STATUS_REASONS } from './environment-setup-contracts';
import {
  assertValidEnvironmentKey,
  repositoryLeaf,
  validateEnvironmentSecrets,
  validateEnvironmentSecretValue,
  validateEnvironmentVarCount,
  type EnvironmentOwner,
  type EnvironmentRepositoryEntry,
  type EnvironmentSecretChange,
} from './environment-contracts';
import {
  assertEffectiveAllowlistWithinLimit,
  createEnvironmentWithLockedOwner,
  lockActiveOrganization,
  updateLockedEnvironment,
  type EnvironmentTransaction,
} from './environment-service';
import {
  buildEnvironmentOwnershipCondition,
  setupRunOwnershipCondition,
} from './environment-lookup';
import { environmentRepositoriesSchema } from './environment-repository-entry';
import { readRepositories } from './environment-repositories';
import { buildAgentEnvVarAad } from '@kilocode/encryption';
import { storedAwsNetworkSecret, type NetworkSecretWrites } from './network-secret-storage';
import { presealSecrets, sealsWithKms, type SecretEncryption } from './secret-sealing';

export type EnvironmentSetupStatusReason = (typeof ENVIRONMENT_SETUP_STATUS_REASONS)[number];

const VERIFICATION_LOCK_MS = 30 * 60 * 1000;
const ABANDONED_RUN_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_DRAFT_MS = 14 * 24 * 60 * 60 * 1000;
const PREVIOUS_CONFIGURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_STATUS_DETAIL_LENGTH = 2000;

export const CLEANUP_STALE_DRAFT_LIMIT = 500;
export const CLEANUP_STALE_DRAFT_BATCH_SIZE = 50;

const runs = cloud_agent_environment_setup_runs;
const environments = cloud_agent_environments;
const variables = cloud_agent_environment_vars;

// Merge in PostgreSQL so bulk cleanup also preserves concurrent payload changes.
function patchRunData(patch: Partial<EnvironmentSetupRunData>) {
  return sql`${runs.data} || ${JSON.stringify(patch)}::jsonb`;
}

function parseSetupRun(run: CloudAgentEnvironmentSetupRun): CloudAgentEnvironmentSetupRun {
  return { ...run, data: environmentSetupRunDataSchema.parse(run.data) };
}

const RESOLVABLE_STATUSES: readonly EnvironmentSetupRunStatus[] = OPEN_SETUP_RUN_STATUSES.filter(
  status => status !== 'failed' && status !== 'publish_conflict'
);

function conflict(message: string): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message });
}

function badRequest(message: string): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message });
}

function corruptEnvironment(): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Environment repository identity is incomplete',
  });
}

function assertStatus(
  run: Pick<CloudAgentEnvironmentSetupRun, 'status'>,
  allowed: readonly EnvironmentSetupRunStatus[]
): void {
  if (!allowed.includes(run.status)) {
    throw conflict(`Setup run is ${run.status}`);
  }
}

function assertAgentWritable(run: Pick<CloudAgentEnvironmentSetupRun, 'status'>): void {
  assertStatus(run, AGENT_WRITABLE_SETUP_RUN_STATUSES);
}

/**
 * PostgreSQL SQLSTATE 23505, with the cause chain drizzle and postgres-js wrap
 * it in. Only the five-character SQLSTATE shape counts, so unrelated `code`
 * fields such as `ENOTFOUND` are ignored.
 */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return candidate.code === '23505';
    }
    current = candidate.cause;
  }
  return false;
}

async function lockOwnerOrganization(
  tx: EnvironmentTransaction,
  owner: EnvironmentOwner
): Promise<void> {
  if (owner.type === 'organization') {
    await lockActiveOrganization(tx, owner.id);
  }
}

async function lockSetupRun(
  tx: EnvironmentTransaction,
  runId: string,
  owner: EnvironmentOwner,
  expectedDraftEnvironmentId?: string
): Promise<CloudAgentEnvironmentSetupRun> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), setupRunOwnershipCondition(owner)))
    .for('update');
  if (!run) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Setup run not found' });
  }
  assertDraftAuthority(run, expectedDraftEnvironmentId);
  return parseSetupRun(run);
}

function assertDraftAuthority(
  run: Pick<CloudAgentEnvironmentSetupRun, 'status' | 'draft_environment_id'>,
  expectedDraftEnvironmentId: string | undefined
): void {
  if (
    expectedDraftEnvironmentId !== undefined &&
    run.draft_environment_id !== expectedDraftEnvironmentId
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Environment setup draft does not match authority',
    });
  }
  if (isOpenSetupRunStatus(run.status) && run.draft_environment_id === null) {
    throw conflict('Setup run is cancelled');
  }
}

async function markRunFailed(
  tx: EnvironmentTransaction,
  runId: string,
  reason: EnvironmentSetupStatusReason,
  detail: string | null
): Promise<void> {
  await tx
    .update(runs)
    .set({
      status: 'failed',
      data: patchRunData({
        status_reason: reason,
        status_detail: detail === null ? null : detail.slice(0, MAX_STATUS_DETAIL_LENGTH),
      }),
    })
    .where(eq(runs.id, runId));
}

async function readDraftEnvironment(
  tx: EnvironmentTransaction,
  draftEnvironmentId: string | null,
  owner: EnvironmentOwner
): Promise<CloudAgentEnvironment | null> {
  if (draftEnvironmentId === null) return null;
  const [draft] = await tx
    .select()
    .from(environments)
    .where(
      and(
        eq(environments.id, draftEnvironmentId),
        eq(environments.is_draft, true),
        buildEnvironmentOwnershipCondition(owner)
      )
    )
    .for('update');
  return draft ?? null;
}

async function lockTargetEnvironment(
  tx: EnvironmentTransaction,
  environmentId: string,
  owner: EnvironmentOwner
): Promise<CloudAgentEnvironment> {
  const [target] = await tx
    .select()
    .from(environments)
    .where(
      and(
        eq(environments.id, environmentId),
        eq(environments.is_draft, false),
        buildEnvironmentOwnershipCondition(owner)
      )
    )
    .for('update');
  if (!target) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
  return target;
}

type StoredVariable = {
  key: string;
  value: string;
  isSecret: boolean;
  delivery: 'env' | 'network';
  allowedHosts: string[] | null;
  injectionLocations: string[] | null;
};

async function readStoredVariables(
  tx: EnvironmentTransaction,
  environmentId: string
): Promise<StoredVariable[]> {
  return tx
    .select({
      key: variables.key,
      value: variables.value,
      isSecret: variables.is_secret,
      delivery: variables.delivery,
      allowedHosts: variables.allowed_hosts,
      injectionLocations: variables.injection_locations,
    })
    .from(variables)
    .where(eq(variables.environment_id, environmentId))
    .orderBy(variables.key);
}

function settingsOf(environment: CloudAgentEnvironment): EnvironmentSetupTargetSettings {
  return {
    sandboxAllocation: environment.sandbox_allocation,
    egressMode: environment.egress_mode,
    egressAllowlist: environment.egress_allowlist,
    egressRequiredHosts: environment.egress_required_hosts,
  };
}

function sameHosts(left: readonly string[] | null, right: readonly string[] | null): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.length === right.length &&
      left.every((host, index) => host === right[index]))
  );
}

function sameSettings(
  left: EnvironmentSetupTargetSettings,
  right: EnvironmentSetupTargetSettings
): boolean {
  return (
    left.sandboxAllocation === right.sandboxAllocation &&
    left.egressMode === right.egressMode &&
    sameHosts(left.egressAllowlist, right.egressAllowlist) &&
    sameHosts(left.egressRequiredHosts, right.egressRequiredHosts)
  );
}

function singleRepositoryEntry(environment: CloudAgentEnvironment): EnvironmentRepositoryEntry {
  const repoFullName = environment.repo_full_name;
  if (repoFullName === null) throw corruptEnvironment();

  switch (environment.platform) {
    case 'github':
      return { platform: 'github', repoFullName };
    case 'gitlab': {
      const cloneUrl = environment.gitlab_clone_url;
      if (cloneUrl === null) throw corruptEnvironment();
      return { platform: 'gitlab', repoFullName, gitlabCloneUrl: cloneUrl };
    }
    case 'bitbucket': {
      const workspaceUuid = environment.bitbucket_workspace_uuid;
      const repositoryUuid = environment.bitbucket_repository_uuid;
      if (workspaceUuid === null || repositoryUuid === null) throw corruptEnvironment();
      return {
        platform: 'bitbucket',
        repoFullName,
        bitbucketWorkspaceUuid: workspaceUuid,
        bitbucketRepositoryUuid: repositoryUuid,
      };
    }
    default:
      throw corruptEnvironment();
  }
}

function repositoriesOf(environment: CloudAgentEnvironment): EnvironmentRepositoryEntry[] {
  return readRepositories(environment) ?? [singleRepositoryEntry(environment)];
}

function parsePreviousRepositories(value: unknown): EnvironmentRepositoryEntry[] {
  const parsed = environmentRepositoriesSchema.safeParse(value);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Previous environment repositories are invalid',
    });
  }
  return parsed.data;
}

function normalizeHosts(hosts: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const host of hosts) {
    const lowered = host.toLowerCase();
    if (!normalized.includes(lowered)) normalized.push(lowered);
  }
  return normalized;
}

function approvedHosts(run: CloudAgentEnvironmentSetupRun): string[] {
  return normalizeHosts(
    run.data.network_requests
      .filter(request => request.state === 'approved')
      .map(request => request.host)
  );
}

function resolvedStatus(run: CloudAgentEnvironmentSetupRun): EnvironmentSetupRunStatus {
  return pendingRequestCount(run.data) > 0 ? 'needs_input' : 'running';
}

async function replaceVariables(
  tx: EnvironmentTransaction,
  environmentId: string,
  vars: readonly StoredVariable[]
): Promise<void> {
  await tx.delete(variables).where(eq(variables.environment_id, environmentId));
  if (vars.length === 0) return;
  await tx.insert(variables).values(
    vars.map(variable => ({
      environment_id: environmentId,
      key: variable.key,
      value: variable.value,
      is_secret: variable.isSecret,
      delivery: variable.delivery,
      allowed_hosts: variable.allowedHosts,
      injection_locations: variable.injectionLocations,
    }))
  );
}

type EnvironmentConfiguration = {
  commands: string[];
  repositories: EnvironmentRepositoryEntry[];
  sandboxAllocation: string | null;
  egressMode: 'unrestricted' | 'allowlist' | null;
  egressAllowlist: string[] | null;
  egressRequiredHosts: string[] | null;
};

async function writeEnvironmentConfiguration(
  tx: EnvironmentTransaction,
  environmentId: string,
  configuration: EnvironmentConfiguration
): Promise<number> {
  const [updated] = await tx
    .update(environments)
    .set({
      commands: configuration.commands,
      repositories: configuration.repositories,
      platform: null,
      repo_full_name: null,
      gitlab_clone_url: null,
      bitbucket_workspace_uuid: null,
      bitbucket_repository_uuid: null,
      sandbox_allocation: configuration.sandboxAllocation,
      egress_mode: configuration.egressMode,
      egress_allowlist: configuration.egressAllowlist,
      egress_required_hosts: configuration.egressRequiredHosts,
      configuration_revision: sql`${environments.configuration_revision} + 1`,
    })
    .where(eq(environments.id, environmentId))
    .returning({ configurationRevision: environments.configuration_revision });
  if (!updated) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
  return updated.configurationRevision;
}

function previousConfigurationOf(
  target: CloudAgentEnvironment,
  storedVars: readonly StoredVariable[]
): EnvironmentSetupPreviousConfiguration {
  return {
    environmentId: target.id,
    revision: target.configuration_revision,
    commands: target.commands,
    repositories: repositoriesOf(target),
    sandboxAllocation: target.sandbox_allocation,
    egressMode: target.egress_mode,
    egressAllowlist: target.egress_allowlist,
    egressRequiredHosts: target.egress_required_hosts,
    vars: storedVars.map(variable => ({
      key: variable.key,
      value: variable.value,
      isSecret: variable.isSecret,
      delivery: variable.delivery,
      allowedHosts: variable.allowedHosts,
      injectionLocations: variable.injectionLocations,
    })),
  };
}

/**
 * A network secret row stores a wrapped `{ network: ... }` or `{ aws: ... }` value. Legacy
 * previous-configuration snapshots did not record `delivery`, so their wrapped network values
 * would otherwise be mistaken for env secret envelopes.
 */
function isWrappedNetworkSecretValue(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed);
    return keys.length === 1 && (keys[0] === 'network' || keys[0] === 'aws');
  } catch {
    return false;
  }
}

export type CreateSetupRunWithDraftInput = {
  owner: EnvironmentOwner;
  createdByUserId: string;
  repositories: EnvironmentRepositoryEntry[];
  name?: string;
  targetEnvironmentId?: string;
  egressMode?: EgressMode;
  initialSecrets?: Record<string, string>;
  requirements?: string;
  model: string;
  variant?: string | null;
  launchRepoFullName: string;
  sandboxOptions: string[];
  initialSandboxAllocation?: string;
};

export type CreateSetupRunWithDraftResult = {
  runId: string;
  draftEnvironmentId: string;
};

/**
 * Create the draft environment and its setup run in one transaction. A target
 * environment is locked before it is read, and the organization row is locked
 * first so organization soft-delete serializes with every mutation.
 */
export async function createSetupRunWithDraft(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: CreateSetupRunWithDraftInput
): Promise<CreateSetupRunWithDraftResult> {
  const requirements = input.requirements?.trim() ?? '';
  if (requirements.length > ENVIRONMENT_SETUP_LIMITS.MAX_REQUIREMENTS_LENGTH) {
    throw badRequest(
      `Guidance must not exceed ${ENVIRONMENT_SETUP_LIMITS.MAX_REQUIREMENTS_LENGTH} characters`
    );
  }
  if (input.repositories.length === 0 || input.repositories[0].platform !== 'github') {
    throw badRequest('The first repository must be a GitHub repository.');
  }

  // Bounded and validated before the first Cloud KMS call; the resulting variable count is
  // checked again once the target's stored variables are read.
  const initialSecretEntries = Object.entries(validateEnvironmentSecrets(input.initialSecrets));
  validateEnvironmentVarCount(initialSecretEntries.length);
  // Sealed before the owner lock, so no lock is held across Cloud KMS.
  const sealing = await presealSecrets(
    encryption,
    initialSecretEntries.map(([key, plaintext]) => ({
      plaintext,
      aad: () => buildAgentEnvVarAad(input.owner, key),
    }))
  );

  await lockOwnerOrganization(tx, input.owner);

  const target =
    input.targetEnvironmentId === undefined
      ? null
      : await lockTargetEnvironment(tx, input.targetEnvironmentId, input.owner);

  const targetVars = target === null ? [] : await readStoredVariables(tx, target.id);
  const plainVars: Record<string, string> = {};
  for (const variable of targetVars) {
    if (variable.delivery === 'env' && !variable.isSecret) {
      plainVars[variable.key] = variable.value;
    }
  }

  const initialSecrets = input.initialSecrets ?? {};
  const egressMode = input.egressMode ?? target?.egress_mode ?? 'unrestricted';
  const initialSecretKeys = new Set(Object.keys(initialSecrets));
  const copiedSecrets = targetVars.filter(
    variable =>
      variable.delivery === 'env' && variable.isSecret && !initialSecretKeys.has(variable.key)
  );
  const copiedNetworkSecrets = targetVars.filter(
    variable => variable.delivery === 'network' && !initialSecretKeys.has(variable.key)
  );
  const { id: draftEnvironmentId } = await createEnvironmentWithLockedOwner(tx, sealing, {
    owner: input.owner,
    createdByUserId: input.createdByUserId,
    name: input.name ?? target?.name ?? repositoryLeaf(input.repositories[0].repoFullName),
    repositories: input.repositories,
    commands: target?.commands ?? [],
    startCommands: target?.start_commands ?? [],
    plainVars,
    secrets: initialSecrets,
    sandboxAllocation: input.initialSandboxAllocation ?? target?.sandbox_allocation ?? null,
    egressMode,
    ...(egressMode === 'allowlist'
      ? {
          egressAllowlist:
            target?.egress_mode === 'allowlist' ? (target.egress_allowlist ?? []) : [],
        }
      : {}),
    draft: {
      forEnvironmentId: target?.id ?? null,
      egressRequiredHosts:
        egressMode === 'allowlist' && target?.egress_mode !== 'allowlist'
          ? null
          : (target?.egress_required_hosts ?? null),
      copiedSecrets: copiedSecrets.map(variable => ({
        key: variable.key,
        value: variable.value,
      })),
      copiedNetworkSecrets: copiedNetworkSecrets.map(variable => ({
        key: variable.key,
        value: variable.value,
        allowedHosts: variable.allowedHosts,
        injectionLocations: variable.injectionLocations,
      })),
    },
  });

  try {
    const [run] = await tx
      .insert(runs)
      .values({
        owned_by_user_id: input.owner.type === 'user' ? input.owner.id : null,
        owned_by_organization_id: input.owner.type === 'organization' ? input.owner.id : null,
        created_by_user_id: input.createdByUserId,
        draft_environment_id: draftEnvironmentId,
        target_environment_id: target?.id ?? null,
        status: 'starting',
        verification_limit: ENVIRONMENT_SETUP_LIMITS.DEFAULT_VERIFICATION_LIMIT,
        data: environmentSetupRunDataSchema.parse({
          target_revision_at_fork: target?.configuration_revision ?? null,
          target_settings_at_fork: target === null ? null : settingsOf(target),
          requirements,
          model: input.model,
          variant: input.variant ?? null,
          launch_repo_full_name: input.launchRepoFullName,
          sandbox_options: input.sandboxOptions,
        }),
      })
      .returning({ id: runs.id });
    if (!run) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Setup run creation failed',
      });
    }
    return { runId: run.id, draftEnvironmentId };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('This environment already has a setup run in progress');
    }
    throw error;
  }
}

export type AttachSetupSessionInput = {
  runId: string;
  owner: EnvironmentOwner;
  cloudAgentSessionId: string;
  kiloSessionId: string | null;
};

export async function attachSetupSession(
  tx: EnvironmentTransaction,
  input: AttachSetupSessionInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, ['starting']);

  try {
    await tx
      .update(runs)
      .set({
        status: 'running',
        cloud_agent_session_id: input.cloudAgentSessionId,
        data: patchRunData({
          kilo_session_id: input.kiloSessionId,
        }),
      })
      .where(eq(runs.id, run.id));
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('This session is already attached to a setup run');
    }
    throw error;
  }
}

export type FailSetupRunInput = {
  runId: string;
  owner: EnvironmentOwner;
  reason: EnvironmentSetupStatusReason;
  detail?: string | null;
  expectedDraftEnvironmentId?: string;
};

/**
 * Ends a run whose setup session never started. Nothing can resume it, so it is
 * cancelled and no longer blocks a new run for the same target.
 */
export async function cancelUnstartedSetupRun(
  tx: EnvironmentTransaction,
  input: { runId: string; owner: EnvironmentOwner; detail: string }
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, ['starting']);
  await tx
    .update(runs)
    .set({
      status: 'cancelled',
      completed_at: new Date().toISOString(),
      data: patchRunData({
        status_reason: 'session_start_failed',
        status_detail: input.detail.slice(0, MAX_STATUS_DETAIL_LENGTH),
      }),
    })
    .where(eq(runs.id, run.id));
}

export async function failSetupRunByAgent(
  tx: EnvironmentTransaction,
  input: FailSetupRunInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner, input.expectedDraftEnvironmentId);
  assertAgentWritable(run);
  await markRunFailed(tx, run.id, input.reason, input.detail ?? null);
}

export async function getSetupRun(
  db: Pick<WorkerDb, 'select'>,
  runId: string,
  owner: EnvironmentOwner
): Promise<CloudAgentEnvironmentSetupRun> {
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), setupRunOwnershipCondition(owner)));
  if (!run) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Setup run not found' });
  }
  return parseSetupRun(run);
}

export async function getSetupRunBySession(
  db: WorkerDb,
  cloudAgentSessionId: string,
  owner: EnvironmentOwner
): Promise<CloudAgentEnvironmentSetupRun | null> {
  const [run] = await db
    .select()
    .from(runs)
    .where(
      and(eq(runs.cloud_agent_session_id, cloudAgentSessionId), setupRunOwnershipCondition(owner))
    );
  return run ? parseSetupRun(run) : null;
}

export async function listSetupRunsForEnvironment(
  db: WorkerDb,
  environmentId: string,
  owner: EnvironmentOwner
): Promise<CloudAgentEnvironmentSetupRun[]> {
  const rows = await db
    .select()
    .from(runs)
    .where(
      and(
        setupRunOwnershipCondition(owner),
        or(
          eq(runs.target_environment_id, environmentId),
          eq(runs.draft_environment_id, environmentId),
          eq(runs.published_environment_id, environmentId)
        )
      )
    )
    .orderBy(desc(runs.created_at))
    .limit(20);
  return rows.map(parseSetupRun);
}

export type OpenSetupRunSummary = {
  id: string;
  status: EnvironmentSetupRunStatus;
  draftEnvironmentId: string | null;
  targetEnvironmentId: string | null;
  publishedEnvironmentId: string | null;
};

/**
 * Lightweight open setup runs for an owner, used to show setup-in-progress badges
 * without loading JSONB run data or environment names.
 */
export async function listOpenSetupRunsForOwner(
  db: Pick<WorkerDb, 'select'>,
  owner: EnvironmentOwner
): Promise<OpenSetupRunSummary[]> {
  const rows = await db
    .select({
      id: runs.id,
      status: runs.status,
      draftEnvironmentId: runs.draft_environment_id,
      targetEnvironmentId: runs.target_environment_id,
      publishedEnvironmentId: runs.published_environment_id,
    })
    .from(runs)
    .where(
      and(
        setupRunOwnershipCondition(owner),
        setupRunStatusInSql(runs.status, OPEN_SETUP_RUN_STATUSES)
      )
    )
    .orderBy(desc(runs.created_at));
  return rows;
}

export type UpdateDraftByAgentInput = {
  runId: string;
  owner: EnvironmentOwner;
  expectedDraftEnvironmentId?: string;
  expectedRevision: number;
  script?: string;
  plainVars?: Record<string, string>;
  secrets?: EnvironmentSecretChange[];
  sandboxAllocation?: string | null;
};

/** Refuses an agent update that the run, its draft, or its secret requests do not allow. */
function assertAgentDraftUpdate(
  input: UpdateDraftByAgentInput,
  run: CloudAgentEnvironmentSetupRun,
  draft: Pick<CloudAgentEnvironment, 'configuration_revision'>,
  storedVariables: readonly Pick<StoredVariable, 'key' | 'isSecret'>[]
): void {
  if (draft.configuration_revision !== input.expectedRevision) {
    throw conflict(
      `The draft changed (revision ${draft.configuration_revision}). Call get_environment_draft and retry.`
    );
  }

  if (
    input.sandboxAllocation !== undefined &&
    input.sandboxAllocation !== null &&
    !run.data.sandbox_options.includes(input.sandboxAllocation)
  ) {
    throw badRequest(
      `Sandbox allocation ${input.sandboxAllocation} is not offered. Offered: ${run.data.sandbox_options.join(', ')}`
    );
  }

  const pendingSecretKeys = new Set(
    run.data.secret_requests
      .filter(request => request.state === 'pending')
      .map(request => request.key)
  );
  for (const key of Object.keys(input.plainVars ?? {})) {
    if (pendingSecretKeys.has(key)) {
      throw badRequest(`The user was asked for ${key}. Wait for the follow-up message.`);
    }
  }
  const generatedKeys = new Set(run.data.generated_secret_keys);
  const storedSecretKeys = new Set(
    storedVariables.filter(variable => variable.isSecret).map(variable => variable.key)
  );
  for (const change of input.secrets ?? []) {
    if (pendingSecretKeys.has(change.key)) {
      throw badRequest(`The user was asked for ${change.key}. Wait for the follow-up message.`);
    }
    if (
      !generatedKeys.has(change.key) &&
      ('delete' in change || storedSecretKeys.has(change.key))
    ) {
      throw badRequest(`The agent can only change secrets it generated: ${change.key}.`);
    }
  }
}

/** Reads the update's authority without locks. The locked reads still decide the write. */
async function precheckAgentDraftUpdate(
  tx: EnvironmentTransaction,
  input: UpdateDraftByAgentInput
): Promise<void> {
  const run = await getSetupRun(tx, input.runId, input.owner);
  assertDraftAuthority(run, input.expectedDraftEnvironmentId);
  assertAgentWritable(run);
  const [draft] =
    run.draft_environment_id === null
      ? []
      : await tx
          .select({ configuration_revision: environments.configuration_revision })
          .from(environments)
          .where(
            and(
              eq(environments.id, run.draft_environment_id),
              eq(environments.is_draft, true),
              buildEnvironmentOwnershipCondition(input.owner)
            )
          );
  if (run.draft_environment_id === null || !draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }
  assertAgentDraftUpdate(
    input,
    run,
    draft,
    await readStoredVariables(tx, run.draft_environment_id)
  );
}

export async function updateDraftByAgent(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: UpdateDraftByAgentInput
): Promise<{ configurationRevision: number }> {
  // Bounded and validated before the first Cloud KMS call; the resulting variable count is
  // checked again under the locks.
  const upserts = (input.secrets ?? []).flatMap(change => {
    assertValidEnvironmentKey(change.key);
    return 'delete' in change
      ? []
      : [{ key: change.key, value: validateEnvironmentSecretValue(change.value) }];
  });
  validateEnvironmentVarCount(new Set(upserts.map(change => change.key)).size);
  // A refused request costs no Cloud KMS call.
  if (sealsWithKms(encryption) && upserts.length > 0) await precheckAgentDraftUpdate(tx, input);
  // Sealed before the owner lock, so no lock is held across Cloud KMS.
  const sealing = await presealSecrets(
    encryption,
    upserts.map(change => ({
      plaintext: change.value,
      aad: () => buildAgentEnvVarAad(input.owner, change.key),
    }))
  );
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner, input.expectedDraftEnvironmentId);
  assertAgentWritable(run);

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }

  assertAgentDraftUpdate(
    input,
    run,
    draft,
    input.secrets?.length ? await readStoredVariables(tx, draft.id) : []
  );
  const generatedKeys = new Set(run.data.generated_secret_keys);

  const { configurationRevision } = await updateLockedEnvironment(
    tx,
    sealing,
    {
      owner: input.owner,
      ...(input.script === undefined
        ? {}
        : { commands: input.script.trim() ? [input.script] : [] }),
      ...(input.plainVars === undefined ? {} : { plainVars: input.plainVars }),
      ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
      ...(input.sandboxAllocation === undefined
        ? {}
        : { sandboxAllocation: input.sandboxAllocation }),
    },
    draft
  );

  const revisionChanged = configurationRevision !== draft.configuration_revision;
  for (const change of input.secrets ?? []) {
    if ('delete' in change) {
      generatedKeys.delete(change.key);
    } else {
      generatedKeys.add(change.key);
    }
  }
  const nextGeneratedKeys = [...generatedKeys];
  const generatedKeysChanged =
    JSON.stringify(nextGeneratedKeys) !== JSON.stringify(run.data.generated_secret_keys);

  const nextStatus =
    revisionChanged && run.status === 'verifying' ? resolvedStatus(run) : run.status;
  if (revisionChanged || generatedKeysChanged || nextStatus !== run.status) {
    await tx
      .update(runs)
      .set({
        ...(nextStatus !== run.status ? { status: nextStatus } : {}),
        data: patchRunData({
          ...(revisionChanged ? { pending_verification: null } : {}),
          ...(generatedKeysChanged ? { generated_secret_keys: nextGeneratedKeys } : {}),
        }),
      })
      .where(eq(runs.id, run.id));
  }

  return { configurationRevision };
}

export type SetupSecretRequestInput = {
  key: string;
  reason: string;
  references: { repoFullName: string; path: string; line: number; verified?: boolean }[];
};

export type AddSecretRequestsInput = {
  runId: string;
  owner: EnvironmentOwner;
  requests: SetupSecretRequestInput[];
};

export async function addSecretRequests(
  tx: EnvironmentTransaction,
  input: AddSecretRequestsInput
): Promise<{ requested: string[] }> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, ['running', 'verifying']);

  if (input.requests.length > ENVIRONMENT_SETUP_LIMITS.MAX_SECRET_KEYS_PER_REQUEST) {
    throw badRequest(
      `At most ${ENVIRONMENT_SETUP_LIMITS.MAX_SECRET_KEYS_PER_REQUEST} secret keys can be requested at once`
    );
  }
  if (
    run.data.secret_requests.length + input.requests.length >
    ENVIRONMENT_SETUP_LIMITS.MAX_SECRET_REQUESTS_PER_RUN
  ) {
    throw badRequest(
      `At most ${ENVIRONMENT_SETUP_LIMITS.MAX_SECRET_REQUESTS_PER_RUN} secret requests are allowed per setup run`
    );
  }

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }
  const storedKeys = new Set(
    (await readStoredVariables(tx, draft.id)).map(variable => variable.key)
  );
  const pendingKeys = new Set(
    run.data.secret_requests
      .filter(request => request.state === 'pending')
      .map(request => request.key)
  );

  for (const request of input.requests) {
    assertValidEnvironmentKey(request.key);
    if (storedKeys.has(request.key)) {
      throw badRequest(`${request.key} already has a value. Ask the user in chat to replace it.`);
    }
    if (pendingKeys.has(request.key)) {
      throw badRequest(`${request.key} was already requested. Wait for the user.`);
    }
    pendingKeys.add(request.key);
  }

  const requestedAt = new Date().toISOString();
  const added: EnvironmentSetupSecretRequest[] = input.requests.map(request => ({
    key: request.key,
    reason: request.reason,
    references: request.references,
    highPrivilege: isHighPrivilegeSecretKey(request.key),
    state: 'pending',
    requestedAt,
  }));

  await tx
    .update(runs)
    .set({
      status: 'needs_input',
      data: patchRunData({
        secret_requests: [...run.data.secret_requests, ...added],
      }),
    })
    .where(eq(runs.id, run.id));

  return { requested: added.map(request => request.key) };
}

export type ResolveSecretRequestsInput = {
  runId: string;
  owner: EnvironmentOwner;
  skipped: string[];
};

export type ResolveSecretRequestsResult = {
  provided: string[];
  skipped: string[];
  stillPending: string[];
  resumed: boolean;
};

export async function resolveSecretRequests(
  tx: EnvironmentTransaction,
  input: ResolveSecretRequestsInput
): Promise<ResolveSecretRequestsResult> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, RESOLVABLE_STATUSES);

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }
  const keysWithValues = new Set(
    (await readStoredVariables(tx, draft.id))
      .filter(variable => variable.isSecret)
      .map(variable => variable.key)
  );
  const skippedKeys = new Set(input.skipped);

  const provided: string[] = [];
  const skipped: string[] = [];
  const secretRequests: EnvironmentSetupSecretRequest[] = run.data.secret_requests.map(request => {
    if (request.state !== 'pending') return request;
    if (keysWithValues.has(request.key)) {
      provided.push(request.key);
      return { ...request, state: 'provided' };
    }
    if (skippedKeys.has(request.key)) {
      skipped.push(request.key);
      return { ...request, state: 'skipped' };
    }
    return request;
  });

  const stillPending = secretRequests
    .filter(request => request.state === 'pending')
    .map(request => request.key);
  const resumedStatus: EnvironmentSetupRunStatus | null =
    run.status === 'needs_input' &&
    pendingRequestCount({
      secret_requests: secretRequests,
      network_requests: run.data.network_requests,
    }) === 0
      ? run.data.pending_verification === null
        ? 'running'
        : 'verifying'
      : null;
  const resumed = resumedStatus !== null;

  await tx
    .update(runs)
    .set({
      ...(resumedStatus === null ? {} : { status: resumedStatus }),
      data: patchRunData({
        secret_requests: secretRequests,
      }),
    })
    .where(eq(runs.id, run.id));

  return { provided, skipped, stillPending, resumed };
}

export type SetupNetworkRequestInput = {
  host: string;
  reason: string;
  evidence: EnvironmentSetupNetworkRequest['evidence'];
};

export type AddNetworkRequestsInput = {
  runId: string;
  owner: EnvironmentOwner;
  requests: SetupNetworkRequestInput[];
};

export async function addNetworkRequests(
  tx: EnvironmentTransaction,
  input: AddNetworkRequestsInput
): Promise<{ requested: string[] }> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, ['running', 'verifying']);

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }
  if (draft.egress_mode !== 'allowlist') {
    throw badRequest(
      'Network policy is not restricted. Use update_environment_draft requiredHosts.'
    );
  }
  if (input.requests.length > ENVIRONMENT_SETUP_LIMITS.MAX_NETWORK_HOSTS_PER_REQUEST) {
    throw badRequest(
      `At most ${ENVIRONMENT_SETUP_LIMITS.MAX_NETWORK_HOSTS_PER_REQUEST} hosts can be requested at once`
    );
  }
  if (
    run.data.network_requests.length + input.requests.length >
    ENVIRONMENT_SETUP_LIMITS.MAX_NETWORK_REQUESTS_PER_RUN
  ) {
    throw badRequest(
      `At most ${ENVIRONMENT_SETUP_LIMITS.MAX_NETWORK_REQUESTS_PER_RUN} network requests are allowed per setup run`
    );
  }

  const knownHosts = new Set(draft.egress_required_hosts ?? []);
  for (const request of run.data.network_requests) {
    if (request.state === 'pending') knownHosts.add(request.host);
  }

  const requestedAt = new Date().toISOString();
  const added: EnvironmentSetupNetworkRequest[] = [];
  for (const request of input.requests) {
    const parsedHost = egressDomainSchema.safeParse(request.host);
    if (!parsedHost.success) {
      throw badRequest(`Invalid network host: ${request.host}`);
    }
    if (knownHosts.has(parsedHost.data)) continue;
    knownHosts.add(parsedHost.data);
    added.push({
      host: parsedHost.data,
      reason: request.reason,
      evidence: request.evidence,
      state: 'pending',
      requestedAt,
    });
  }

  if (added.length === 0) return { requested: [] };

  await tx
    .update(runs)
    .set({
      status: 'needs_input',
      data: patchRunData({
        network_requests: [...run.data.network_requests, ...added],
      }),
    })
    .where(eq(runs.id, run.id));

  return { requested: added.map(request => request.host) };
}

export type ResolveNetworkRequestsInput = {
  runId: string;
  owner: EnvironmentOwner;
  approved: string[];
  declined: string[];
};

export async function resolveNetworkRequests(
  tx: EnvironmentTransaction,
  encryption: SecretEncryption,
  input: ResolveNetworkRequestsInput
): Promise<{ resumed: boolean }> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, RESOLVABLE_STATUSES);

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }

  const approvedHosts = new Set(normalizeHosts(input.approved));
  const declinedHosts = new Set(normalizeHosts(input.declined));
  const resolvedHosts: string[] = [];
  const networkRequests: EnvironmentSetupNetworkRequest[] = run.data.network_requests.map(
    request => {
      if (request.state !== 'pending') return request;
      if (approvedHosts.has(request.host)) {
        resolvedHosts.push(request.host);
        return { ...request, state: 'approved' };
      }
      if (declinedHosts.has(request.host)) {
        return { ...request, state: 'declined' };
      }
      return request;
    }
  );

  let revisionChanged = false;
  if (resolvedHosts.length > 0) {
    const requiredHosts = normalizeHosts([
      ...(draft.egress_required_hosts ?? []),
      ...resolvedHosts,
    ]);
    const { configurationRevision } = await updateLockedEnvironment(
      tx,
      encryption,
      { owner: input.owner, requiredHosts },
      draft
    );
    revisionChanged = configurationRevision !== draft.configuration_revision;
  }

  const resumedStatus: EnvironmentSetupRunStatus | null =
    run.status === 'needs_input' &&
    pendingRequestCount({
      secret_requests: run.data.secret_requests,
      network_requests: networkRequests,
    }) === 0
      ? run.data.pending_verification === null || revisionChanged
        ? 'running'
        : 'verifying'
      : null;
  const resumed = resumedStatus !== null;

  await tx
    .update(runs)
    .set({
      ...(resumedStatus === null ? {} : { status: resumedStatus }),
      data: patchRunData({
        network_requests: networkRequests,
        ...(revisionChanged ? { pending_verification: null } : {}),
      }),
    })
    .where(eq(runs.id, run.id));

  return { resumed };
}

export type ReserveVerificationInput = {
  runId: string;
  owner: EnvironmentOwner;
  checks: EnvironmentSetupCheck[];
};

export type ReserveVerificationResult =
  | { status: 'reserved'; operationKey: string; configurationRevision: number }
  | { status: 'limit_reached' };

/**
 * Reserves one verification slot for a setup run and records the pending
 * verification payload with a fresh `operationKey`.
 *
 * Runs entirely inside the caller-supplied transaction and never commits,
 * rolls back, or ends it. It locks the owner organization and the setup run
 * first and holds those locks until the caller commits or rolls back.
 * Callers must commit every non-throwing result, including `limit_reached`
 * (which marks the run failed in the same transaction), and roll back after
 * any thrown error.
 *
 * Throws on non-agent-writable runs, pending network requests, invalid or
 * duplicate checks, a still-fresh pending verification, or a missing draft.
 */
export async function reserveVerification(
  tx: EnvironmentTransaction,
  input: ReserveVerificationInput
): Promise<ReserveVerificationResult> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertAgentWritable(run);

  if (run.data.network_requests.some(request => request.state === 'pending')) {
    throw conflict('Wait for the user to review the discovered network hosts before verification.');
  }

  if (input.checks.length > ENVIRONMENT_SETUP_LIMITS.MAX_CHECKS) {
    throw badRequest(`At most ${ENVIRONMENT_SETUP_LIMITS.MAX_CHECKS} checks are allowed`);
  }

  if (hasDuplicateCheckNames(input.checks)) {
    throw badRequest('Verification check names must be unique.');
  }

  const pending = run.data.pending_verification;
  if (pending !== null && Date.now() - Date.parse(pending.startedAt) < VERIFICATION_LOCK_MS) {
    throw conflict('A verification is already running. Wait for its result message.');
  }

  if (run.verification_count >= run.verification_limit) {
    await markRunFailed(tx, run.id, 'verification_limit_reached', null);
    return { status: 'limit_reached' };
  }

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft environment not found' });
  }

  const operationKey = randomUUID();
  const startedAt = new Date().toISOString();
  await tx
    .update(runs)
    .set({
      verification_count: sql`${runs.verification_count} + 1`,
      status: run.status === 'needs_input' ? run.status : 'verifying',
      data: patchRunData({
        pending_verification: {
          operationKey,
          childSessionId: null,
          childKiloSessionId: null,
          configurationRevision: draft.configuration_revision,
          checks: input.checks,
          startedAt,
          sandboxAllocation: draft.sandbox_allocation,
          egressAllowlist: effectiveEgressAllowlist(
            draft.egress_mode,
            draft.egress_allowlist,
            draft.egress_required_hosts
          ),
        },
      }),
    })
    .where(eq(runs.id, run.id));

  return { status: 'reserved', operationKey, configurationRevision: draft.configuration_revision };
}

export type AttachVerificationChildInput = {
  runId: string;
  owner: EnvironmentOwner;
  operationKey: string;
  childSessionId: string;
  childKiloSessionId: string | null;
};

export async function attachVerificationChild(
  tx: EnvironmentTransaction,
  input: AttachVerificationChildInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  if (!isOpenSetupRunStatus(run.status)) {
    throw conflict(`Setup run is ${run.status}`);
  }
  const pending = run.data.pending_verification;
  if (pending === null || pending.operationKey !== input.operationKey) {
    throw conflict('The verification is no longer pending. Start a new verification.');
  }

  await tx
    .update(runs)
    .set({
      data: patchRunData({
        pending_verification: {
          ...pending,
          childSessionId: input.childSessionId,
          childKiloSessionId: input.childKiloSessionId,
        },
      }),
    })
    .where(eq(runs.id, run.id));
}

export type ReleaseVerificationInput = {
  runId: string;
  owner: EnvironmentOwner;
  operationKey: string;
};

/**
 * Releases a verification reservation created by {@link reserveVerification}.
 *
 * Runs entirely inside the caller-supplied transaction and never commits,
 * rolls back, or ends it. This is a no-op when the run is no longer open or
 * when `operationKey` does not match the current `pending_verification`.
 * Otherwise it decrements `verification_count` with a floor of zero, clears
 * `pending_verification`, and restores the resolved status (`running` or
 * `needs_input`).
 *
 * Release only when no verification child has started; once a verification
 * child has started, its verification slot remains counted even if attaching
 * the child fails.
 */
export async function releaseVerification(
  tx: EnvironmentTransaction,
  input: ReleaseVerificationInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  if (!isOpenSetupRunStatus(run.status)) return;
  if (run.data.pending_verification?.operationKey !== input.operationKey) return;

  await tx
    .update(runs)
    .set({
      verification_count: sql`greatest(${runs.verification_count} - 1, 0)`,
      status: resolvedStatus(run),
      data: patchRunData({
        pending_verification: null,
      }),
    })
    .where(eq(runs.id, run.id));
}

export type RecordVerificationInput = {
  runId: string;
  owner: EnvironmentOwner;
  childSessionId: string;
  verification: EnvironmentSetupVerification;
};

export async function recordVerification(
  tx: EnvironmentTransaction,
  input: RecordVerificationInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertAgentWritable(run);

  if (
    run.data.pending_verification?.childSessionId !== input.childSessionId &&
    run.data.last_verification?.childSessionId !== input.childSessionId
  ) {
    throw badRequest(
      'Unknown verification session. A draft change may have superseded it; start a new verification.'
    );
  }

  if (
    run.data.pending_verification !== null &&
    run.data.pending_verification.childSessionId !== input.childSessionId
  ) {
    throw conflict(
      'A newer verification is pending. Record its results before updating an earlier verification.'
    );
  }

  if (hasDuplicateCheckNames(input.verification.results)) {
    throw badRequest('Verification result names must be unique.');
  }

  const verification: EnvironmentSetupVerification = {
    ...input.verification,
    childSessionId: input.childSessionId,
    sandboxAllocation:
      input.verification.sandboxAllocation ??
      run.data.pending_verification?.sandboxAllocation ??
      null,
    egressAllowlist:
      input.verification.egressAllowlist ?? run.data.pending_verification?.egressAllowlist ?? null,
  };
  await tx
    .update(runs)
    .set({
      status: resolvedStatus(run),
      data: patchRunData({
        last_verification: verification,
        pending_verification: null,
      }),
    })
    .where(eq(runs.id, run.id));
}

export async function getAgentWritableSetupRun(
  db: WorkerDb,
  input: { runId: string; owner: EnvironmentOwner }
): Promise<CloudAgentEnvironmentSetupRun> {
  const run = await getSetupRun(db, input.runId, input.owner);
  assertAgentWritable(run);
  return run;
}

export type PublishSetupRunMode = 'gate' | 'owner' | 'force';

export type PublishSetupRunInput = {
  runId: string;
  owner: EnvironmentOwner;
  mode: PublishSetupRunMode;
};

export type PublishSetupRunResult =
  | { status: 'published'; environmentId: string; configurationRevision: number }
  | { status: 'publish_conflict' }
  | { status: 'draft_missing' };

const PUBLISH_STATUSES: Record<PublishSetupRunMode, readonly EnvironmentSetupRunStatus[]> = {
  gate: ['running', 'verifying'],
  owner: ['running', 'verifying'],
  force: ['running', 'verifying', 'publish_conflict', 'failed'],
};

/**
 * The hosts a publish writes onto an existing target. When the target's network
 * policy changed to restricted after the fork, only hosts the user approved may
 * join its allowlist; hosts the agent merely recorded do not.
 */
function publishedRequiredHosts(
  target: CloudAgentEnvironment,
  forkSettings: EnvironmentSetupTargetSettings | null,
  draft: CloudAgentEnvironment,
  run: CloudAgentEnvironmentSetupRun
): string[] | null {
  const becameRestricted =
    target.egress_mode === 'allowlist' && forkSettings?.egressMode !== 'allowlist';
  if (becameRestricted) {
    return normalizeHosts([...(target.egress_required_hosts ?? []), ...approvedHosts(run)]);
  }
  return draft.egress_required_hosts ?? null;
}

async function publishAsNewEnvironment(
  tx: EnvironmentTransaction,
  runId: string,
  draft: CloudAgentEnvironment,
  summary: string | undefined
): Promise<PublishSetupRunResult> {
  await tx
    .update(environments)
    .set({ is_draft: false, draft_for_environment_id: null })
    .where(eq(environments.id, draft.id));
  await tx
    .update(runs)
    .set({
      status: 'published',
      published_environment_id: draft.id,
      completed_at: new Date().toISOString(),
      data: patchRunData({
        ...(summary === undefined ? {} : { summary }),
        pending_verification: null,
        published_revision: draft.configuration_revision,
        previous_configuration: null,
        published_settings: settingsOf(draft),
      }),
    })
    .where(eq(runs.id, runId));
  return {
    status: 'published',
    environmentId: draft.id,
    configurationRevision: draft.configuration_revision,
  };
}

/**
 * Completes an agent-writable setup run by persisting its summary and
 * publishing it in `gate` mode.
 *
 * Runs entirely inside the caller-supplied transaction and never commits, rolls
 * back, or ends it. The organization, run, draft, and target row locks stay held
 * until the caller commits or rolls back. The summary is written atomically
 * with the terminal outcome in the same run update, so it shares that path's
 * rollback semantics: commit every non-throwing result (including
 * `publish_conflict` and `draft_missing`) and roll back after any thrown error.
 *
 * Throws `CONFLICT` when the run is not in an agent-writable status (for
 * example, an already `cancelled` run, including one with
 * `data.status_reason = 'draft_deleted'`), before any mutation. Publishing in
 * `gate` mode can throw `PRECONDITION_FAILED` when the completion gate fails,
 * without any durable mutation. A missing draft (deleted, no
 * longer `is_draft`, or no longer owned) persists the run as `cancelled` with
 * `completed_at` and `data.status_reason = 'draft_deleted'` and returns
 * `{ status: 'draft_missing' }`. Target settings or revision
 * drift from the values captured at fork persists `status: 'publish_conflict'`
 * and returns `{ status: 'publish_conflict' }`. When `target_environment_id` is
 * null, or the locked target is absent, no longer non-draft, or not owned,
 * publishing falls back to publishing the draft itself as a new environment.
 */
export async function completeSetupRun(
  tx: EnvironmentTransaction,
  input: { runId: string; owner: EnvironmentOwner; summary: string }
): Promise<PublishSetupRunResult> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertAgentWritable(run);
  return publishLockedSetupRun(
    tx,
    { runId: run.id, owner: input.owner, mode: 'gate' },
    run,
    input.summary
  );
}

/**
 * Publishes a setup run in `gate` or `force` mode and returns its outcome.
 *
 * Runs entirely inside the caller-supplied transaction and never commits, rolls
 * back, or ends it; the organization, run, draft, and target row locks remain
 * held until the caller commits or rolls back. Every non-throwing result other
 * than the idempotent already `cancelled` `draft_missing` case corresponds to
 * run state already updated in the transaction and becomes durable only when
 * the caller commits. Callers must commit non-throwing outcomes and roll back
 * after thrown errors.
 *
 * An already `cancelled` run with `data.status_reason = 'draft_deleted'` returns
 * `{ status: 'draft_missing' }` without writing. Otherwise, `gate` and `owner`
 * modes accept only `running` and `verifying` runs, and `force` mode accepts
 * `running`, `verifying`, `publish_conflict`, and `failed` runs; any other
 * status throws `CONFLICT` before mutation. In `gate` mode, a completion-gate
 * failure throws `PRECONDITION_FAILED`; `owner` and `force` modes skip the
 * gate because the owner is publishing explicitly.
 *
 * A missing draft (deleted, no longer `is_draft`, or no longer owned) persists
 * the run as `cancelled` with `completed_at` and
 * `data.status_reason = 'draft_deleted'` and returns `{ status: 'draft_missing' }`.
 * In `gate` and `owner` modes, target settings or revision drift from the
 * values captured at fork persists `status: 'publish_conflict'` and returns
 * `{ status: 'publish_conflict' }`; `force` mode proceeds despite drift and
 * preserves a user's policy edit when the target policy changed. When
 * `target_environment_id` is null, or the locked target is absent, no longer
 * non-draft, or not owned, publishing falls back to publishing the draft as a
 * new environment (`is_draft = false`) instead of returning a conflict or
 * not-found error.
 */
export async function publishSetupRun(
  tx: EnvironmentTransaction,
  input: PublishSetupRunInput
): Promise<PublishSetupRunResult> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  return publishLockedSetupRun(tx, input, run, undefined);
}

async function publishLockedSetupRun(
  tx: EnvironmentTransaction,
  input: PublishSetupRunInput,
  run: CloudAgentEnvironmentSetupRun,
  summary: string | undefined
): Promise<PublishSetupRunResult> {
  if (run.status === 'cancelled' && run.data.status_reason === 'draft_deleted') {
    return { status: 'draft_missing' };
  }
  assertStatus(run, PUBLISH_STATUSES[input.mode]);

  const draft = await readDraftEnvironment(tx, run.draft_environment_id, input.owner);
  if (!draft) {
    await tx
      .update(runs)
      .set({
        status: 'cancelled',
        completed_at: new Date().toISOString(),
        data: patchRunData({
          ...(summary === undefined ? {} : { summary }),
          pending_verification: null,
          status_reason: 'draft_deleted',
        }),
      })
      .where(eq(runs.id, run.id));
    return { status: 'draft_missing' };
  }

  if (input.mode === 'gate') {
    const gate = evaluateCompletionGate({
      draftRevision: draft.configuration_revision,
      draftSandboxAllocation: draft.sandbox_allocation,
      draftEgressMode: draft.egress_mode,
      draftEgressAllowlist: draft.egress_allowlist,
      draftEgressRequiredHosts: draft.egress_required_hosts,
      run: run.data,
    });
    if (!gate.ok) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: gate.reason });
  }

  const completedAt = new Date().toISOString();
  if (run.target_environment_id === null) {
    return publishAsNewEnvironment(tx, run.id, draft, summary);
  }

  const [target] = await tx
    .select()
    .from(environments)
    .where(
      and(
        eq(environments.id, run.target_environment_id),
        eq(environments.is_draft, false),
        buildEnvironmentOwnershipCondition(input.owner)
      )
    )
    .for('update');

  if (!target) {
    return publishAsNewEnvironment(tx, run.id, draft, summary);
  }

  const targetSettings = settingsOf(target);
  const settingsDrift =
    run.data.target_settings_at_fork !== null &&
    !sameSettings(run.data.target_settings_at_fork, targetSettings);
  const revisionDrift = target.configuration_revision !== run.data.target_revision_at_fork;
  if ((settingsDrift || revisionDrift) && input.mode !== 'force') {
    await tx
      .update(runs)
      .set({
        status: 'publish_conflict',
        data: patchRunData({
          ...(summary === undefined ? {} : { summary }),
          pending_verification: null,
        }),
      })
      .where(eq(runs.id, run.id));
    return { status: 'publish_conflict' };
  }

  const targetVars = await readStoredVariables(tx, target.id);
  const previousConfiguration = previousConfigurationOf(target, targetVars);
  const requiredHosts = publishedRequiredHosts(
    target,
    run.data.target_settings_at_fork,
    draft,
    run
  );
  // Preserve a user's policy edit when they force a conflicting publication.
  // Otherwise publish the same policy that the verification tested.
  const fork = run.data.target_settings_at_fork;
  const policyChanged =
    fork !== null &&
    (fork.egressMode !== target.egress_mode ||
      !sameHosts(fork.egressAllowlist, target.egress_allowlist));
  const egress = settingsOf(policyChanged ? target : draft);
  if (egress.egressMode === 'allowlist') {
    assertEffectiveAllowlistWithinLimit(egress.egressAllowlist ?? [], requiredHosts ?? []);
  }

  await replaceVariables(tx, target.id, await readStoredVariables(tx, draft.id));
  const configurationRevision = await writeEnvironmentConfiguration(tx, target.id, {
    commands: draft.commands,
    repositories: repositoriesOf(draft),
    sandboxAllocation: draft.sandbox_allocation,
    egressMode: egress.egressMode,
    egressAllowlist: egress.egressAllowlist,
    egressRequiredHosts: requiredHosts,
  });

  await tx
    .update(runs)
    .set({
      status: 'published',
      published_environment_id: target.id,
      completed_at: completedAt,
      data: patchRunData({
        ...(summary === undefined ? {} : { summary }),
        pending_verification: null,
        published_revision: configurationRevision,
        previous_configuration: previousConfiguration,
        published_settings: {
          sandboxAllocation: draft.sandbox_allocation,
          egressMode: egress.egressMode,
          egressAllowlist: egress.egressAllowlist,
          egressRequiredHosts: requiredHosts,
        },
      }),
    })
    .where(eq(runs.id, run.id));

  await tx.delete(environments).where(eq(environments.id, draft.id));

  return { status: 'published', environmentId: target.id, configurationRevision };
}

export type RevertSetupRunInput = {
  runId: string;
  owner: EnvironmentOwner;
  force?: boolean;
};

export async function revertSetupRun(
  tx: EnvironmentTransaction,
  input: RevertSetupRunInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  assertStatus(run, ['published']);

  const environmentId = run.published_environment_id;
  if (environmentId === null) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Published environment not found' });
  }

  if (run.data.previous_configuration === null && run.target_environment_id === environmentId) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The previous environment configuration expired. This setup run cannot be reverted.',
    });
  }

  const [environment] = await tx
    .select()
    .from(environments)
    .where(and(eq(environments.id, environmentId), buildEnvironmentOwnershipCondition(input.owner)))
    .for('update');
  if (!environment) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Published environment not found' });
  }

  if (!input.force) {
    const revisionChanged = environment.configuration_revision !== run.data.published_revision;
    const settingsChanged =
      run.data.published_settings !== null &&
      !sameSettings(settingsOf(environment), run.data.published_settings);
    if (revisionChanged || settingsChanged) {
      throw conflict(
        'The environment changed after publication. Revert anyway to overwrite those changes.'
      );
    }
  }

  const previous = run.data.previous_configuration;
  if (previous === null) {
    await tx
      .update(runs)
      .set({
        status: 'reverted',
        completed_at: new Date().toISOString(),
        data: patchRunData({
          previous_configuration: null,
        }),
      })
      .where(eq(runs.id, run.id));
    await tx.delete(environments).where(eq(environments.id, environment.id));
    return;
  }

  const previousVars: StoredVariable[] = [];
  for (const variable of previous.vars) {
    if (
      variable.delivery !== 'network' &&
      variable.isSecret &&
      isWrappedNetworkSecretValue(variable.value)
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'The previous environment configuration contains a network secret from an older snapshot without its policy. This setup run cannot be reverted safely.',
      });
    }
    previousVars.push({
      key: variable.key,
      value: variable.value,
      isSecret: variable.isSecret,
      delivery: variable.delivery,
      allowedHosts: variable.allowedHosts,
      injectionLocations: variable.injectionLocations,
    });
  }
  await replaceVariables(tx, environment.id, previousVars);
  await writeEnvironmentConfiguration(tx, environment.id, {
    commands: previous.commands,
    repositories: parsePreviousRepositories(previous.repositories),
    sandboxAllocation: previous.sandboxAllocation,
    egressMode:
      previous.egressMode === 'allowlist'
        ? 'allowlist'
        : previous.egressMode === 'unrestricted'
          ? 'unrestricted'
          : null,
    egressAllowlist: previous.egressAllowlist,
    egressRequiredHosts: previous.egressRequiredHosts,
  });

  await tx
    .update(runs)
    .set({
      status: 'reverted',
      completed_at: new Date().toISOString(),
      data: patchRunData({
        previous_configuration: null,
      }),
    })
    .where(eq(runs.id, run.id));
}

export type CancelSetupRunInput = {
  runId: string;
  owner: EnvironmentOwner;
};

export async function cancelSetupRun(
  tx: EnvironmentTransaction,
  input: CancelSetupRunInput
): Promise<void> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);
  if (run.status === 'cancelled' && run.data.status_reason === 'draft_deleted') return;
  assertStatus(run, OPEN_SETUP_RUN_STATUSES);

  await tx
    .update(runs)
    .set({ status: 'cancelled', completed_at: new Date().toISOString() })
    .where(eq(runs.id, run.id));
}

export type ResumeSetupRunInput = {
  runId: string;
  owner: EnvironmentOwner;
  raiseVerificationLimit?: boolean;
};

export async function resumeSetupRun(
  tx: EnvironmentTransaction,
  input: ResumeSetupRunInput
): Promise<{ status: EnvironmentSetupRunStatus }> {
  await lockOwnerOrganization(tx, input.owner);
  const run = await lockSetupRun(tx, input.runId, input.owner);

  const resumable = isResumableSetupRunStatus(run.status) && run.draft_environment_id !== null;
  if (!resumable) {
    throw conflict(`Setup run is ${run.status}`);
  }

  const status = resolvedStatus(run);
  const verificationLimit = input.raiseVerificationLimit
    ? run.verification_limit + ENVIRONMENT_SETUP_LIMITS.DEFAULT_VERIFICATION_LIMIT
    : run.verification_limit;

  await tx
    .update(runs)
    .set({
      status,
      verification_limit: verificationLimit,
      data: patchRunData({
        status_reason: null,
        status_detail: null,
      }),
    })
    .where(eq(runs.id, run.id));

  return { status };
}

export type LoadSetupRunForSessionInput = {
  runId: string;
  owner: EnvironmentOwner;
};

export async function loadSetupRunForSession(
  db: WorkerDb,
  input: LoadSetupRunForSessionInput
): Promise<{ draftEnvironmentId: string | null; status: EnvironmentSetupRunStatus } | null> {
  const [run] = await db
    .select({
      draftEnvironmentId: runs.draft_environment_id,
      status: runs.status,
    })
    .from(runs)
    .where(and(eq(runs.id, input.runId), setupRunOwnershipCondition(input.owner)))
    .limit(1);
  return run ?? null;
}

export type CleanupSetupRunsResult = {
  abandoned: number;
  draftsDeleted: number;
  previousConfigurationsCleared: number;
};

export type CleanupSetupRunsOptions = {
  staleDraftLimit?: number;
  staleDraftBatchSize?: number;
  /**
   * Creates the SSM writer that retires deleted draft network-secret references. Drafts can
   * carry copied `{ aws: ... }` references, so deleting a draft must settle them through
   * `unreferencedParameters` before the last row naming a parameter disappears. The writer must
   * supply `pinnedParameters` covering the live-workspace pins, or keep every candidate when
   * that verification is unavailable.
   */
  networkSecretWritesFor?: (owner: EnvironmentOwner) => NetworkSecretWrites;
};

type StaleDraftCandidate = {
  runId: string;
  owner: EnvironmentOwner;
};

function staleDraftOwner(
  organizationId: string | null,
  userId: string | null
): EnvironmentOwner | null {
  if (organizationId) return { type: 'organization', id: organizationId };
  if (userId) return { type: 'user', id: userId };
  return null;
}

function sameOwner(left: EnvironmentOwner, right: EnvironmentOwner): boolean {
  return left.type === right.type && left.id === right.id;
}

function runOwner(run: CloudAgentEnvironmentSetupRun): EnvironmentOwner | null {
  return staleDraftOwner(run.owned_by_organization_id, run.owned_by_user_id);
}

function environmentOwnedBy(environment: CloudAgentEnvironment, owner: EnvironmentOwner): boolean {
  if (owner.type === 'organization') return environment.owned_by_organization_id === owner.id;
  return environment.owned_by_organization_id === null && environment.owned_by_user_id === owner.id;
}

async function deleteStaleDraftBatch(
  db: WorkerDb,
  batch: readonly StaleDraftCandidate[],
  staleDraftBefore: string,
  now: Date,
  networkSecretWritesFor?: (owner: EnvironmentOwner) => NetworkSecretWrites
): Promise<number> {
  const writersByOwner = new Map<string, NetworkSecretWrites>();
  const ownerKey = (owner: EnvironmentOwner) => `${owner.type}:${owner.id}`;
  const organizationIds = Array.from(
    new Set(
      batch.flatMap(candidate =>
        candidate.owner.type === 'organization' ? [candidate.owner.id] : []
      )
    )
  ).sort();

  const deleted = await db.transaction(async tx => {
    const activeOrganizationIds = new Set<string>();
    if (organizationIds.length > 0) {
      const lockedOrganizations = await tx
        .select({ id: organizations.id, deletedAt: organizations.deleted_at })
        .from(organizations)
        .where(inArray(organizations.id, organizationIds))
        .orderBy(asc(organizations.id))
        .for('share');
      for (const organization of lockedOrganizations) {
        if (!organization.deletedAt) activeOrganizationIds.add(organization.id);
      }
    }

    const runnable = batch.filter(
      candidate =>
        candidate.owner.type !== 'organization' || activeOrganizationIds.has(candidate.owner.id)
    );
    if (runnable.length === 0) return 0;

    const candidatesByRunId = new Map<string, StaleDraftCandidate>(
      runnable.map(candidate => [candidate.runId, candidate] as const)
    );
    const runIds = Array.from(candidatesByRunId.keys()).sort();
    const lockedRuns = await tx
      .select()
      .from(runs)
      .where(inArray(runs.id, runIds))
      .orderBy(asc(runs.id))
      .for('update');
    const staleDraftCutoff = new Date(staleDraftBefore).getTime();
    const eligibleRuns: Array<{ run: CloudAgentEnvironmentSetupRun; owner: EnvironmentOwner }> = [];
    for (const run of lockedRuns) {
      const candidate = candidatesByRunId.get(run.id);
      if (!candidate) continue;
      const owner = runOwner(run);
      if (!owner || !sameOwner(owner, candidate.owner)) continue;
      if (!isStaleDraftSetupRunStatus(run.status)) continue;
      if (new Date(run.updated_at).getTime() >= staleDraftCutoff) continue;
      if (!run.draft_environment_id) continue;
      eligibleRuns.push({ run, owner });
    }
    if (eligibleRuns.length === 0) return 0;

    const draftIds = Array.from(
      new Set(eligibleRuns.map(({ run }) => run.draft_environment_id as string))
    ).sort();
    const lockedDrafts = await tx
      .select()
      .from(environments)
      .where(inArray(environments.id, draftIds))
      .orderBy(asc(environments.id))
      .for('update');
    const draftsById = new Map(lockedDrafts.map(draft => [draft.id, draft] as const));
    const deletableDraftIds: string[] = [];
    const deletableDraftOwners = new Map<string, EnvironmentOwner>();
    const failedRunIds: string[] = [];
    for (const { run, owner } of eligibleRuns) {
      const draft = draftsById.get(run.draft_environment_id as string);
      if (!draft || !draft.is_draft || !environmentOwnedBy(draft, owner)) continue;
      deletableDraftIds.push(draft.id);
      deletableDraftOwners.set(draft.id, owner);
      if (run.status === 'failed') failedRunIds.push(run.id);
    }
    if (deletableDraftIds.length === 0) return 0;

    if (networkSecretWritesFor) {
      const networkValues = await tx
        .select({
          environmentId: variables.environment_id,
          value: variables.value,
        })
        .from(variables)
        .where(
          and(
            inArray(variables.environment_id, deletableDraftIds),
            eq(variables.delivery, 'network')
          )
        );
      for (const { environmentId, value } of networkValues) {
        const ref = storedAwsNetworkSecret(value);
        if (!ref) continue;
        const owner = deletableDraftOwners.get(environmentId);
        if (!owner) continue;
        const key = ownerKey(owner);
        let writes = writersByOwner.get(key);
        if (!writes) {
          writes = networkSecretWritesFor(owner);
          writersByOwner.set(key, writes);
        }
        writes.retire(ref);
      }
    }

    if (failedRunIds.length > 0) {
      await tx
        .update(runs)
        .set({
          status: 'cancelled',
          completed_at: now.toISOString(),
          data: patchRunData({
            status_reason: 'draft_deleted',
          }),
        })
        .where(and(inArray(runs.id, failedRunIds), sql`${runs.status} = 'failed'`));
    }

    const deleted = await tx
      .delete(environments)
      .where(inArray(environments.id, deletableDraftIds))
      .returning({ id: environments.id });
    return deleted.length;
  });
  for (const writes of writersByOwner.values()) {
    await writes.settle(db, async () => undefined);
  }
  return deleted;
}

export async function cleanupSetupRuns(
  db: WorkerDb,
  now: Date,
  options: CleanupSetupRunsOptions = {}
): Promise<CleanupSetupRunsResult> {
  const abandonedBefore = new Date(now.getTime() - ABANDONED_RUN_MS).toISOString();
  const staleDraftBefore = new Date(now.getTime() - STALE_DRAFT_MS).toISOString();
  const previousBefore = new Date(now.getTime() - PREVIOUS_CONFIGURATION_MS).toISOString();

  const abandoned = await db
    .update(runs)
    .set({
      status: 'cancelled',
      completed_at: now.toISOString(),
      data: patchRunData({
        status_reason: 'abandoned',
      }),
    })
    .where(
      and(
        // Keep status predicates literal so PostgreSQL can match the partial indexes.
        setupRunStatusInSql(runs.status, ABANDONABLE_SETUP_RUN_STATUSES),
        lt(runs.updated_at, abandonedBefore)
      )
    )
    .returning({ id: runs.id });

  await db
    .update(runs)
    .set({
      status: 'cancelled',
      completed_at: now.toISOString(),
      data: patchRunData({
        status_reason: 'draft_deleted',
      }),
    })
    .where(
      and(
        setupRunStatusInSql(runs.status, OPEN_SETUP_RUN_STATUSES),
        isNull(runs.draft_environment_id)
      )
    );

  const staleDraftLimit = Math.max(
    0,
    Math.floor(options.staleDraftLimit ?? CLEANUP_STALE_DRAFT_LIMIT)
  );
  const staleDraftBatchSize = Math.max(
    1,
    Math.floor(options.staleDraftBatchSize ?? CLEANUP_STALE_DRAFT_BATCH_SIZE)
  );
  const staleDraftRows = await db
    .select({
      runId: runs.id,
      userId: runs.owned_by_user_id,
      organizationId: runs.owned_by_organization_id,
    })
    .from(runs)
    .innerJoin(environments, eq(environments.id, runs.draft_environment_id))
    .leftJoin(organizations, eq(organizations.id, runs.owned_by_organization_id))
    .where(
      and(
        setupRunStatusInSql(runs.status, STALE_DRAFT_SETUP_RUN_STATUSES),
        lt(runs.updated_at, staleDraftBefore),
        isNotNull(runs.draft_environment_id),
        eq(environments.is_draft, true),
        or(isNull(runs.owned_by_organization_id), isNull(organizations.deleted_at))
      )
    )
    .orderBy(asc(runs.updated_at))
    .limit(staleDraftLimit);

  const staleDraftCandidates: StaleDraftCandidate[] = [];
  for (const row of staleDraftRows) {
    const owner = staleDraftOwner(row.organizationId, row.userId);
    if (!owner) continue;
    staleDraftCandidates.push({ runId: row.runId, owner });
  }

  let draftsDeleted = 0;
  for (let start = 0; start < staleDraftCandidates.length; start += staleDraftBatchSize) {
    const batch = staleDraftCandidates.slice(start, start + staleDraftBatchSize);
    draftsDeleted += await deleteStaleDraftBatch(
      db,
      batch,
      staleDraftBefore,
      now,
      options.networkSecretWritesFor
    );
  }

  const previousConfigurationsCleared = await db
    .update(runs)
    .set({
      data: patchRunData({
        previous_configuration: null,
      }),
    })
    .where(
      and(
        sql`${runs.status} = 'published'`,
        isNotNull(sql`${runs.data}->>'previous_configuration'`),
        lt(runs.completed_at, previousBefore)
      )
    )
    .returning({ id: runs.id });

  return {
    abandoned: abandoned.length,
    draftsDeleted,
    previousConfigurationsCleared: previousConfigurationsCleared.length,
  };
}
