import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { agent_configs } from '@kilocode/db/schema';
import { eq, and, getTableColumns, sql, type SQLWrapper } from 'drizzle-orm';
import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import type { BranchExclusionConfig } from '@/lib/code-reviews/core/branch-exclusions';
import { parseLegacyGitLabProjectId } from '@/lib/code-reviews/core/repository-selection';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { captureException } from '@sentry/nextjs';
import { assertGitHubAutomationCanBeEnabled } from '@/lib/integrations/github/sharing-compatibility';
import {
  repositoryModeForPlatform,
  withPlatformRepositoryMode,
} from '@/lib/code-reviews/core/repository-mode';
import type {
  PreparedReviewWorkGrantConsent,
  ReviewWorkGrantConsent,
} from '@/lib/code-reviews/work-grant-consent';
import {
  committedPreEnrolledTargets,
  MissingPreEnrolledWorkGrantsError,
  publishWorkGrantRetirements,
  reconcileWorkGrants,
  RetryableWorkGrantEnrollmentError,
  retireUnusedWorkGrants,
  unusedPreEnrolledWorkGrants,
  type PreEnrolledWorkGrants,
  type WorkGrantTarget,
} from './unattended-work-grants';
import {
  insertWorkGrantRetirements,
  workGrantRuntimeKeys,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
import {
  clearCodeReviewActionRequiredRuntimeState,
  lockAgentConfigForOwner,
  type AgentConfigOwner,
} from './agent-config-lock';

export { agentConfigLockKey, lockAgentConfigForOwner } from './agent-config-lock';
export type { AgentConfigOwner } from './agent-config-lock';

/** One stored agent configuration row, as the reader below returns it. */
export type AgentConfigRow = typeof agent_configs.$inferSelect;

/**
 * The result of running a deferred reviewer work-grant settlement. `staged` means the new
 * grants are enrolled, `runtime_state` is swapped and the old grants' retirements sit in the
 * outbox inside the caller's transaction. `superseded` means a later save replaced the row, so
 * this write settled nothing. `none` means nothing was deferred.
 */
export type DeferredWorkGrantSettlement =
  | { outcome: 'staged'; retirements: WorkGrantRetirement[]; row: AgentConfigRow }
  | { outcome: 'superseded'; retirements: [] }
  | { outcome: 'none'; retirements: [] };

/** Returns the owner column values, where exactly one of the two columns is set. */
export function agentConfigOwnerValues(
  owner: AgentConfigOwner
): Pick<typeof agent_configs.$inferInsert, 'owned_by_organization_id' | 'owned_by_user_id'> {
  return owner.type === 'org'
    ? { owned_by_organization_id: owner.id, owned_by_user_id: null }
    : { owned_by_organization_id: null, owned_by_user_id: owner.id };
}

/**
 * Returns the per-owner unique key: one row per owner, agent type and platform.
 * Every insert that can conflict must use this target.
 */
export function agentConfigConflictTarget(owner: AgentConfigOwner) {
  return owner.type === 'org'
    ? [agent_configs.owned_by_organization_id, agent_configs.agent_type, agent_configs.platform]
    : [agent_configs.owned_by_user_id, agent_configs.agent_type, agent_configs.platform];
}

function agentConfigOwnerConditions(owner: AgentConfigOwner, agentType: string, platform: string) {
  return [
    eq(agent_configs.agent_type, agentType),
    eq(agent_configs.platform, platform),
    owner.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, owner.id)
      : eq(agent_configs.owned_by_user_id, owner.id),
  ];
}

/**
 * Checks the GitHub automation sharing guard. It applies when `is_enabled` is true
 * or when a feature flag turns the Code Reviewer on, because both make it post to
 * repositories.
 */
export async function assertAgentConfigCanBeEnabled(input: {
  owner: AgentConfigOwner;
  platform: string;
  agentType: string;
  enabled: boolean;
  executor?: typeof db | DrizzleTransaction;
}): Promise<void> {
  if (input.platform === 'github' && input.enabled) {
    await assertGitHubAutomationCanBeEnabled(input.owner, input.executor ?? db, input.agentType);
  }
}

type AgentConfigUpsertOptions = {
  preserveCodeReviewFeatureSettings?: boolean;
  preserveCodeReviewRepositorySelection?: boolean;
  workGrantConsent?: ReviewWorkGrantConsent;
  /**
   * Hold the work-grant retirements this write produced. A GitLab settings/enable caller publishes
   * them only after grant enrolment succeeds, so a failed enrolment never strands live grants.
   */
  deferRetirements?: boolean;
};

/**
 * The `config` a conflict update writes.
 *
 * When requested, repository-selection keys are preserved from the stored config, and the
 * review-memory and review-analytics booleans are preserved when stored as booleans (otherwise
 * defaulting to `false`).
 *
 * For a Code Reviewer row, omitted keys are copied from the stored row while the calling write
 * holds the agent-config lock: `sandbox_allocation` when the stored config has the key,
 * `excluded_base_branches` and `repository_excluded_base_branches` when stored as arrays, and
 * `auto_resolve_fixed_threads` when stored as a boolean. An explicit key — including `[]` or
 * `false` — replaces the stored value. This lets a settings save that read the row before a
 * concurrent writer committed avoid overwriting that writer's values.
 */
function configForAtomicUpdate(
  config: CodeReviewAgentConfig | Record<string, unknown>,
  options: AgentConfigUpsertOptions & { platform: string; agentType: string }
) {
  const serializedConfig = JSON.stringify(config);
  if (serializedConfig === undefined) {
    throw new Error('Agent config must be JSON serializable');
  }

  let newConfig = sql<CodeReviewAgentConfig | Record<string, unknown>>`${serializedConfig}::jsonb`;
  if (options.preserveCodeReviewRepositorySelection) {
    const fixedMode = options.platform === 'gitlab' || options.platform === 'bitbucket';
    const preserved = fixedMode
      ? sql`ARRAY['selected_repository_ids', 'manually_added_repositories']`
      : sql`ARRAY['repository_selection_mode', 'selected_repository_ids', 'manually_added_repositories']`;
    newConfig = sql<
      CodeReviewAgentConfig | Record<string, unknown>
    >`coalesce(${agent_configs.config}, '{}'::jsonb) || (${newConfig} - ${preserved})`;
  }

  const withFeatureSettings = options.preserveCodeReviewFeatureSettings
    ? sql<CodeReviewAgentConfig | Record<string, unknown>>`jsonb_set(
        jsonb_set(
          ${newConfig},
          '{review_memory_enabled}',
          CASE
            WHEN jsonb_typeof(${agent_configs.config}->'review_memory_enabled') = 'boolean'
              THEN ${agent_configs.config}->'review_memory_enabled'
            ELSE 'false'::jsonb
          END,
          true
        ),
        '{review_analytics_enabled}',
        CASE
          WHEN jsonb_typeof(${agent_configs.config}->'review_analytics_enabled') = 'boolean'
            THEN ${agent_configs.config}->'review_analytics_enabled'
          ELSE 'false'::jsonb
        END,
        true
      )`
    : newConfig;

  if (options.agentType !== 'code_review') {
    return withFeatureSettings;
  }

  // Compose a key only when the new config omits it, so an explicit key, including `[]`, replaces
  // the stored value. Each fragment copies the stored array verbatim: it must not be projected
  // through a JSON function that rewrites nested members. When both keys are explicit there is no
  // extra SQL.
  const configRecord = config as Record<string, unknown>;
  const preservedKeyFragments = [
    ...(configRecord.sandbox_allocation === undefined
      ? [
          sql<CodeReviewAgentConfig | Record<string, unknown>>`CASE
            WHEN ${agent_configs.config} ? 'sandbox_allocation'
              THEN jsonb_build_object('sandbox_allocation', ${agent_configs.config}->'sandbox_allocation')
            ELSE '{}'::jsonb
          END`,
        ]
      : []),
    ...(configRecord.excluded_base_branches === undefined
      ? [
          sql<CodeReviewAgentConfig | Record<string, unknown>>`CASE
            WHEN jsonb_typeof(${agent_configs.config}->'excluded_base_branches') = 'array'
              THEN jsonb_build_object('excluded_base_branches', ${agent_configs.config}->'excluded_base_branches')
            ELSE '{}'::jsonb
          END`,
        ]
      : []),
    ...(configRecord.repository_excluded_base_branches === undefined
      ? [
          sql<CodeReviewAgentConfig | Record<string, unknown>>`CASE
            WHEN jsonb_typeof(${agent_configs.config}->'repository_excluded_base_branches') = 'array'
              THEN jsonb_build_object('repository_excluded_base_branches', ${agent_configs.config}->'repository_excluded_base_branches')
            ELSE '{}'::jsonb
          END`,
        ]
      : []),
    ...(configRecord.auto_resolve_fixed_threads === undefined
      ? [
          sql<CodeReviewAgentConfig | Record<string, unknown>>`CASE
            WHEN jsonb_typeof(${agent_configs.config}->'auto_resolve_fixed_threads') = 'boolean'
              THEN jsonb_build_object('auto_resolve_fixed_threads', ${agent_configs.config}->'auto_resolve_fixed_threads')
            ELSE '{}'::jsonb
          END`,
        ]
      : []),
  ];

  let merged = withFeatureSettings;
  for (const fragment of preservedKeyFragments) {
    merged = sql<CodeReviewAgentConfig | Record<string, unknown>>`${merged} || ${fragment}`;
  }
  return merged;
}

type AgentConfigPatch = Record<string, unknown>;

/**
 * Returns the stored config with `patch` merged over it, for an `onConflictDoUpdate`
 * or `update` set clause. The caller owns only the keys in `patch`, so every other key
 * keeps the value stored at write time, including one another writer saved concurrently.
 */
export function configForAtomicMerge(patch: AgentConfigPatch) {
  const serializedPatch = JSON.stringify(patch);
  if (serializedPatch === undefined) {
    throw new Error('Agent config patch must be JSON serializable');
  }
  return sql<CodeReviewAgentConfig | Record<string, unknown>>`(
    CASE
      WHEN jsonb_typeof(${agent_configs.config}) = 'object' THEN ${agent_configs.config}
      ELSE '{}'::jsonb
    END
  ) || ${serializedPatch}::jsonb`;
}

/**
 * Gets agent configuration for an organization
 */
export async function getAgentConfig(organizationId: string, agentType: string, platform: string) {
  return getAgentConfigForOwner({ type: 'org', id: organizationId }, agentType, platform);
}

/**
 * Creates or updates agent configuration
 */
export async function upsertAgentConfig(
  data: {
    organizationId: string;
    agentType: string;
    platform: string;
    config: CodeReviewAgentConfig | Record<string, unknown>;
    isEnabled?: boolean;
    createdBy: string;
  } & AgentConfigUpsertOptions
) {
  const { organizationId, ...rest } = data;
  return upsertAgentConfigForOwner({
    owner: { type: 'org', id: organizationId },
    ...rest,
  });
}

/**
 * Enables or disables an agent
 */
export async function setAgentEnabled(
  organizationId: string,
  agentType: string,
  platform: string,
  isEnabled: boolean,
  workGrantConsent?: ReviewWorkGrantConsent,
  options: { deferRetirements?: boolean } = {}
) {
  return setAgentEnabledForOwner(
    { type: 'org', id: organizationId },
    agentType,
    platform,
    isEnabled,
    workGrantConsent,
    options
  );
}

/**
 * Gets agent configuration for an owner (organization or personal user)
 * Supports both organization and personal user ownership
 */
export async function getAgentConfigForOwner(
  owner: AgentConfigOwner,
  agentType: string,
  platform: string
) {
  const [config] = await db
    .select()
    .from(agent_configs)
    .where(and(...agentConfigOwnerConditions(owner, agentType, platform)))
    .limit(1);

  return config || null;
}

async function completeReviewConfigWrite(
  tx: DrizzleTransaction,
  row: AgentConfigRow | undefined,
  apply?: (row: AgentConfigRow, previous?: AgentConfigRow) => Promise<WorkGrantRetirement[]>,
  previous?: AgentConfigRow
): Promise<WorkGrantRetirement[]> {
  if (!row || row.agent_type !== 'code_review') return [];
  if (apply) return apply(row, previous);
  return row.runtime_state?.[workGrantRuntimeKeys.active]
    ? reconcileWorkGrants(tx, row.id, 'review-installation:', [])
    : [];
}

async function prepareReviewWorkGrantConsent(
  consent: ReviewWorkGrantConsent | undefined,
  input: { config?: unknown; isEnabled?: boolean }
): Promise<PreparedReviewWorkGrantConsent | undefined> {
  return consent?.prepare?.(input);
}

async function withPreparedConsent<T>(
  prepared: PreparedReviewWorkGrantConsent | undefined,
  run: (preEnrolled: PreEnrolledWorkGrants | undefined) => Promise<T>
): Promise<T> {
  if (!prepared) return run(undefined);
  try {
    return await run(prepared.preEnrolled);
  } catch (error) {
    if (!(error instanceof MissingPreEnrolledWorkGrantsError)) throw error;
    await prepared.enroll(error.targets);
    return run(prepared.preEnrolled);
  }
}

async function retireAllPreEnrolled(
  prepared: PreparedReviewWorkGrantConsent | undefined
): Promise<void> {
  if (prepared) await retireUnusedWorkGrants(prepared.preEnrolled, new Set());
}

async function recordDeferredPreEnrolledRetirements(
  tx: DrizzleTransaction,
  preEnrolled: PreEnrolledWorkGrants | undefined,
  configId: string,
  retirements: WorkGrantRetirement[]
): Promise<void> {
  if (!preEnrolled || preEnrolled.size === 0) return;
  const used = await committedPreEnrolledTargets(tx, configId, preEnrolled);
  const unused = unusedPreEnrolledWorkGrants(preEnrolled, used);
  if (!unused.length) return;
  await insertWorkGrantRetirements(tx, unused);
  retirements.push(...unused);
}

async function retireUncommittedPreEnrolled(
  preEnrolled: PreEnrolledWorkGrants | undefined,
  configId: string | undefined
): Promise<void> {
  if (!preEnrolled || preEnrolled.size === 0) return;
  let used: Set<WorkGrantTarget> | undefined;
  if (configId) {
    try {
      used = await committedPreEnrolledTargets(db, configId, preEnrolled);
    } catch (error) {
      warnExceptInTest(
        '[agent-configs] Could not inspect committed pre-enrolled work grants:',
        error
      );
    }
  }
  await retireUnusedWorkGrants(preEnrolled, used ?? new Set());
}

async function retireUnusedAfterWrite(
  prepared: PreparedReviewWorkGrantConsent | undefined,
  used: ReadonlySet<WorkGrantTarget> | undefined
): Promise<void> {
  if (prepared && used) await retireUnusedWorkGrants(prepared.preEnrolled, used);
}

type ConsentApply = (
  row: AgentConfigRow,
  previous?: AgentConfigRow
) => Promise<WorkGrantRetirement[]>;

type AgentConfigWriteContext = {
  tx: DrizzleTransaction;
  prepared: PreparedReviewWorkGrantConsent | undefined;
  preEnrolled: PreEnrolledWorkGrants | undefined;
  predecessor: AgentConfigRow | undefined;
  apply: ConsentApply | undefined;
};

type AgentConfigWriteOutcome = {
  retirements: WorkGrantRetirement[] | undefined;
  used: ReadonlySet<WorkGrantTarget> | undefined;
};

async function runAgentConfigWrite<T extends AgentConfigWriteOutcome>(input: {
  owner: AgentConfigOwner;
  agentType: string;
  platform: string;
  enabled: boolean;
  workGrantConsent?: ReviewWorkGrantConsent;
  consentInput: { config?: unknown; isEnabled?: boolean };
  readPredecessor: boolean;
  write: (context: AgentConfigWriteContext) => Promise<T>;
}): Promise<T> {
  const prepared = await prepareReviewWorkGrantConsent(input.workGrantConsent, input.consentInput);
  let outcome: T;
  try {
    outcome = await withPreparedConsent(prepared, preEnrolled =>
      db.transaction(async tx => {
        await lockAgentConfigForOwner(tx, input.owner, input.agentType, input.platform);
        let predecessor: AgentConfigRow | undefined;
        if (input.readPredecessor) {
          [predecessor] = await tx
            .select()
            .from(agent_configs)
            .where(and(...agentConfigOwnerConditions(input.owner, input.agentType, input.platform)))
            .for('update');
        }
        await assertAgentConfigCanBeEnabled({
          owner: input.owner,
          platform: input.platform,
          agentType: input.agentType,
          enabled: input.enabled,
          executor: tx,
        });
        const apply = await input.workGrantConsent?.(tx, preEnrolled);
        return input.write({ tx, prepared, preEnrolled, predecessor, apply });
      })
    );
  } catch (error) {
    await retireAllPreEnrolled(prepared);
    throw error;
  }
  if (outcome.retirements !== undefined) await publishWorkGrantRetirements(outcome.retirements);
  await retireUnusedAfterWrite(prepared, outcome.used);
  return outcome;
}

type DeferredSettlementOptions = { removeGitLabProjectIds?: readonly number[] };

type DeferredSettlementController = {
  runDeferredSettlement: (
    tx?: DrizzleTransaction,
    settlementOptions?: DeferredSettlementOptions
  ) => Promise<DeferredWorkGrantSettlement>;
  discardPreEnrolledWorkGrants: () => Promise<void>;
  publishStagedRetirements: (retirements: readonly WorkGrantRetirement[]) => Promise<void>;
};

type DeferredSettlementSpec = {
  owner: AgentConfigOwner;
  agentType: string;
  platform: string;
  row: AgentConfigRow;
  previous?: AgentConfigRow;
  workGrantConsent: ReviewWorkGrantConsent | undefined;
  prepareSettlementRow?: (
    tx: DrizzleTransaction,
    current: AgentConfigRow,
    options: DeferredSettlementOptions | undefined
  ) => Promise<AgentConfigRow | null>;
};

const idleDeferredSettlement: DeferredSettlementController = {
  runDeferredSettlement: async () => ({ outcome: 'none', retirements: [] }),
  discardPreEnrolledWorkGrants: async () => {},
  publishStagedRetirements: async retirements => {
    await publishWorkGrantRetirements(retirements);
  },
};

function createDeferredSettlementController(
  prepared: PreparedReviewWorkGrantConsent | undefined,
  input: DeferredSettlementSpec,
  preEnrolled: PreEnrolledWorkGrants | undefined
): DeferredSettlementController {
  let deferredPending = true;
  const settle = async (
    heldTx: DrizzleTransaction,
    settlementOptions?: DeferredSettlementOptions
  ): Promise<DeferredWorkGrantSettlement> => {
    await lockAgentConfigForOwner(heldTx, input.owner, input.agentType, input.platform);
    const [current] = await heldTx
      .select()
      .from(agent_configs)
      .where(and(...agentConfigOwnerConditions(input.owner, input.agentType, input.platform)))
      .for('update');
    // The held settlement only applies to the exact row this write produced; a later save
    // replaced it, so its settlement stands and this write is superseded.
    if (
      !current ||
      current.id !== input.row.id ||
      current.config_revision !== input.row.config_revision ||
      new Date(current.updated_at).getTime() !== new Date(input.row.updated_at).getTime()
    ) {
      return { outcome: 'superseded', retirements: [] };
    }
    let rowForSettlement = input.row;
    if (input.prepareSettlementRow) {
      const preparedRow = await input.prepareSettlementRow(heldTx, current, settlementOptions);
      if (!preparedRow) return { outcome: 'superseded', retirements: [] };
      rowForSettlement = preparedRow;
    }
    const freshApply = await input.workGrantConsent?.(heldTx, preEnrolled);
    const retirements = await completeReviewConfigWrite(
      heldTx,
      rowForSettlement,
      freshApply,
      input.previous
    );
    await recordDeferredPreEnrolledRetirements(
      heldTx,
      preEnrolled,
      rowForSettlement.id,
      retirements
    );
    return { outcome: 'staged', retirements, row: rowForSettlement };
  };
  const discardPreEnrolledWorkGrants = async () => {
    if (!deferredPending) return;
    deferredPending = false;
    await retireUncommittedPreEnrolled(prepared?.preEnrolled, input.row.id);
  };
  return {
    /**
     * Run the held settlement — enrol the new reviewer grants, swap `runtime_state` and insert
     * the outbox retirements — without revoking the previous grants yet. Pass the caller's
     * transaction to commit the swap atomically with a companion binding write, or omit it to
     * run in its own transaction. Publish the returned retirements only after commit. A
     * caller-owned transaction that finds un-enrolled grants rolls back with a
     * `RetryableWorkGrantEnrollmentError`; enroll its missing targets outside the transaction and
     * retry once.
     */
    runDeferredSettlement: async (tx, settlementOptions) => {
      if (tx) {
        try {
          return await settle(tx, settlementOptions);
        } catch (error) {
          if (error instanceof MissingPreEnrolledWorkGrantsError && prepared) {
            throw new RetryableWorkGrantEnrollmentError(error.targets, () =>
              prepared.enroll(error.targets)
            );
          }
          throw error;
        }
      }
      const settlement = await withPreparedConsent(prepared, () =>
        db.transaction(activeTx => settle(activeTx, settlementOptions))
      );
      if (settlement.outcome === 'superseded') await discardPreEnrolledWorkGrants();
      return settlement;
    },
    /**
     * Retire any pre-enrolled grants the deferred settlement did not commit. Call when the
     * caller's transaction rolled back, superseded this write, or never reached settlement.
     */
    discardPreEnrolledWorkGrants,
    /**
     * Revoke the previous reviewer grants staged by `runDeferredSettlement`. Call only after
     * every binding for the new config commits; failures stay in the outbox for the drain.
     */
    publishStagedRetirements: async retirements => {
      await publishWorkGrantRetirements(retirements);
    },
  };
}

export function gitLabReviewProjectSelected(projectId: number | SQLWrapper) {
  return sql<boolean>`COALESCE(
    (${agent_configs.config} -> 'selected_repository_ids') @> jsonb_build_array(${projectId}::numeric)
    OR (${agent_configs.config} -> 'manually_added_repositories') @>
      jsonb_build_array(jsonb_build_object('id', ${projectId}::numeric)),
    false
  )`;
}

export async function getGitLabReviewProjectConfig(owner: AgentConfigOwner, projectId: number) {
  const [config] = await db
    .select({
      is_enabled: agent_configs.is_enabled,
      projectSelected: gitLabReviewProjectSelected(projectId),
      branchExclusions: sql<BranchExclusionConfig | null>`NULLIF(jsonb_strip_nulls(jsonb_build_object(
        'excluded_base_branches', ${agent_configs.config} -> 'excluded_base_branches',
        'repository_excluded_base_branches', ${agent_configs.config} -> 'repository_excluded_base_branches'
      )), '{}'::jsonb)`,
    })
    .from(agent_configs)
    .where(and(...agentConfigOwnerConditions(owner, 'code_review', 'gitlab')))
    .limit(1);
  return config ?? null;
}

/**
 * Creates or updates agent configuration for an owner (organization or personal user)
 * Supports both organization and personal user ownership
 */
export async function upsertAgentConfigForOwner(
  data: {
    owner: AgentConfigOwner;
    agentType: string;
    platform: string;
    config: CodeReviewAgentConfig | Record<string, unknown>;
    isEnabled?: boolean;
    createdBy: string;
  } & AgentConfigUpsertOptions
) {
  const config =
    data.agentType === 'code_review'
      ? withPlatformRepositoryMode(data.platform, data.config)
      : data.config;
  // The revision must follow the config that is actually persisted. `EXCLUDED.config` holds the
  // request config, which still carries the selection of the caller's earlier read when the write
  // preserves the stored selection; comparing against it bumps the revision without re-enrolling
  // and strands the enrollment that the newer selector already committed.
  const nextConfig = configForAtomicUpdate(config, data);
  const updateSet = {
    config: nextConfig,
    updated_at: new Date().toISOString(),
    ...(data.isEnabled !== undefined
      ? {
          is_enabled: data.isEnabled,
          ...(data.agentType === 'code_review' && !data.deferRetirements
            ? { runtime_state: clearCodeReviewActionRequiredRuntimeState() }
            : {}),
        }
      : {}),
    ...(data.platform === 'gitlab' && data.agentType === 'code_review'
      ? {
          config_revision: sql`${agent_configs.config_revision} + CASE WHEN
            (${agent_configs.config}->'selected_repository_ids') IS DISTINCT FROM
              (${nextConfig}->'selected_repository_ids')
            OR (${agent_configs.config}->'repository_selection_mode') IS DISTINCT FROM
              (${nextConfig}->'repository_selection_mode')
            OR (${agent_configs.config}->'manually_added_repositories') IS DISTINCT FROM
              (${nextConfig}->'manually_added_repositories')
            ${data.isEnabled === undefined ? sql`` : sql`OR ${agent_configs.is_enabled} IS DISTINCT FROM EXCLUDED.is_enabled`}
            THEN 1 ELSE 0 END`,
        }
      : {}),
  };

  const values = {
    ...agentConfigOwnerValues(data.owner),
    agent_type: data.agentType,
    platform: data.platform,
    config,
    is_enabled: data.isEnabled ?? false,
    created_by: data.createdBy,
  };

  const written = await runAgentConfigWrite({
    owner: data.owner,
    agentType: data.agentType,
    platform: data.platform,
    enabled: data.isEnabled === true,
    workGrantConsent: data.workGrantConsent,
    consentInput: { config, isEnabled: data.isEnabled },
    readPredecessor: true,
    write: async ({ tx, prepared, preEnrolled, predecessor, apply }) => {
      // PostgreSQL keeps the inserting/updating transaction id in the row's `xmax`: zero means this
      // statement inserted it. It is returned from the upsert itself, so a concurrent writer cannot
      // change the answer.
      const [row] = await tx
        .insert(agent_configs)
        .values(values)
        .onConflictDoUpdate({
          target: agentConfigConflictTarget(data.owner),
          set: updateSet,
        })
        .returning({
          ...getTableColumns(agent_configs),
          inserted: sql<boolean>`(${agent_configs}.xmax = 0)`,
        });
      // A combined enable on an existing disabled (or new) row must still run the
      // deferred GitLab settlement so partial enrollment can prune skipped
      // repositories; the preserve-selection shortcut only covers writes that do
      // not transition into the enabled state.
      const enablingFromDisabled = data.isEnabled === true && predecessor?.is_enabled !== true;
      if (row?.is_enabled && data.preserveCodeReviewRepositorySelection && !enablingFromDisabled) {
        const used = preEnrolled
          ? await committedPreEnrolledTargets(tx, row.id, preEnrolled)
          : undefined;
        return { retirements: [], row, predecessor, used, deferred: undefined };
      }
      // A deferred write holds the settlement so the caller can run it inside its forge-binding
      // transaction, committing the `runtime_state` swap and outbox retirements atomically with
      // the binding; the retirements are published only after that transaction commits.
      if (data.deferRetirements && row) {
        const deferred = createDeferredSettlementController(
          prepared,
          {
            owner: data.owner,
            agentType: data.agentType,
            platform: data.platform,
            row,
            previous: predecessor,
            workGrantConsent: data.workGrantConsent,
            prepareSettlementRow: async (heldTx, current, settlementOptions) => {
              const removedProjectIds = settlementOptions?.removeGitLabProjectIds ?? [];
              const shouldPruneConfig =
                data.platform === 'gitlab' &&
                data.agentType === 'code_review' &&
                removedProjectIds.length > 0;
              const shouldClearActionRequired =
                data.agentType === 'code_review' && data.isEnabled !== undefined;
              if (!shouldPruneConfig && !shouldClearActionRequired) return current;
              const [updated] = await heldTx
                .update(agent_configs)
                .set({
                  ...(shouldPruneConfig
                    ? {
                        config: removeGitLabProjectsFromConfig(current.config, removedProjectIds),
                      }
                    : {}),
                  ...(shouldClearActionRequired
                    ? { runtime_state: clearCodeReviewActionRequiredRuntimeState() }
                    : {}),
                  updated_at: new Date().toISOString(),
                })
                .where(eq(agent_configs.id, current.id))
                .returning();
              return updated ?? null;
            },
          },
          preEnrolled
        );
        return { retirements: undefined, row, predecessor, used: undefined, deferred };
      }
      const retirements = await completeReviewConfigWrite(tx, row, apply, predecessor);
      const used = preEnrolled
        ? row
          ? await committedPreEnrolledTargets(tx, row.id, preEnrolled)
          : new Set<WorkGrantTarget>()
        : undefined;
      return { retirements, row, predecessor, used, deferred: undefined };
    },
  });
  await ensureCodeReviewBotUser(data.owner, data.agentType);
  return {
    ...written.row,
    predecessor: written.predecessor,
    ...(written.deferred ?? idleDeferredSettlement),
  };
}

/**
 * Creates an enabled configuration for an owner that has none, or enables an
 * existing row.
 *
 * The conflict branch writes only the enabled flag, so a first enable never
 * replaces a configuration saved concurrently with the default configuration.
 */
export async function createOrEnableAgentConfigForOwner(data: {
  owner: AgentConfigOwner;
  agentType: string;
  platform: string;
  config: CodeReviewAgentConfig | Record<string, unknown>;
  createdBy: string;
  workGrantConsent?: ReviewWorkGrantConsent;
}) {
  const config =
    data.agentType === 'code_review'
      ? withPlatformRepositoryMode(data.platform, data.config)
      : data.config;

  const written = await runAgentConfigWrite({
    owner: data.owner,
    agentType: data.agentType,
    platform: data.platform,
    enabled: true,
    workGrantConsent: data.workGrantConsent,
    consentInput: { config, isEnabled: true },
    readPredecessor: false,
    write: async ({ tx, preEnrolled, apply }) => {
      const [row] = await tx
        .insert(agent_configs)
        .values({
          ...agentConfigOwnerValues(data.owner),
          agent_type: data.agentType,
          platform: data.platform,
          config,
          is_enabled: true,
          created_by: data.createdBy,
        })
        .onConflictDoUpdate({
          target: agentConfigConflictTarget(data.owner),
          set: {
            is_enabled: true,
            ...(data.agentType === 'code_review'
              ? { runtime_state: clearCodeReviewActionRequiredRuntimeState() }
              : {}),
            ...(data.platform === 'gitlab' && data.agentType === 'code_review'
              ? {
                  config_revision: sql`${agent_configs.config_revision} + CASE WHEN ${agent_configs.is_enabled} THEN 0 ELSE 1 END`,
                }
              : {}),
            updated_at: new Date().toISOString(),
          },
        })
        .returning();
      const retirements = await completeReviewConfigWrite(tx, row, apply);
      const used = preEnrolled
        ? row
          ? await committedPreEnrolledTargets(tx, row.id, preEnrolled)
          : new Set<WorkGrantTarget>()
        : undefined;
      return { retirements, used, row };
    },
  });
  await ensureCodeReviewBotUser(data.owner, data.agentType);
  return written.row;
}

async function ensureCodeReviewBotUser(owner: AgentConfigOwner, agentType: string) {
  if (agentType !== 'code_review' || owner.type !== 'org') return;

  try {
    await ensureBotUserForOrg(owner.id, 'code-review');
  } catch (error) {
    // Log warning but don't fail the config save
    warnExceptInTest('[upsertAgentConfig] Failed to create bot user:', error);
    captureException(error, {
      tags: { operation: 'upsert-agent-config', step: 'ensure-bot-user' },
      extra: {
        ownerType: owner.type,
        ownerId: owner.id,
        agentType,
      },
    });
  }
}

/**
 * Enables or disables an agent for an owner (organization or personal user)
 * Supports both organization and personal user ownership
 */
export async function setAgentEnabledForOwner(
  owner: AgentConfigOwner,
  agentType: string,
  platform: string,
  isEnabled: boolean,
  workGrantConsent?: ReviewWorkGrantConsent,
  options: { deferRetirements?: boolean } = {}
) {
  const written = await runAgentConfigWrite({
    owner,
    agentType,
    platform,
    enabled: isEnabled,
    workGrantConsent,
    consentInput: { isEnabled },
    readPredecessor: true,
    write: async ({ tx, prepared, preEnrolled, predecessor, apply }) => {
      const clearActionRequiredAtomically =
        agentType === 'code_review' && !options.deferRetirements;
      const [row] = await tx
        .update(agent_configs)
        .set({
          is_enabled: isEnabled,
          ...(clearActionRequiredAtomically
            ? { runtime_state: clearCodeReviewActionRequiredRuntimeState() }
            : {}),
          ...(platform === 'gitlab' && agentType === 'code_review'
            ? {
                config_revision: sql`${agent_configs.config_revision} + CASE WHEN ${agent_configs.is_enabled} = ${isEnabled} THEN 0 ELSE 1 END`,
              }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .where(and(...agentConfigOwnerConditions(owner, agentType, platform)))
        .returning();
      if (options.deferRetirements && row) {
        const heldRow = row;
        const deferred = createDeferredSettlementController(
          prepared,
          {
            owner,
            agentType,
            platform,
            row: heldRow,
            workGrantConsent,
            prepareSettlementRow: async (heldTx, current, settlementOptions) => {
              const removedProjectIds = settlementOptions?.removeGitLabProjectIds ?? [];
              const shouldPruneConfig =
                platform === 'gitlab' &&
                agentType === 'code_review' &&
                removedProjectIds.length > 0;
              // A deferred GitLab enable clears the action-required marker here,
              // inside the settlement transaction, so a failed enrolment leaves the
              // previous disabled/action-required row intact while a successful
              // settlement commits the enabled flag and cleared marker atomically.
              if (!shouldPruneConfig && agentType !== 'code_review') {
                return heldRow;
              }
              const [updated] = await heldTx
                .update(agent_configs)
                .set({
                  ...(shouldPruneConfig
                    ? {
                        config: removeGitLabProjectsFromConfig(current.config, removedProjectIds),
                      }
                    : {}),
                  ...(agentType === 'code_review'
                    ? { runtime_state: clearCodeReviewActionRequiredRuntimeState() }
                    : {}),
                  updated_at: new Date().toISOString(),
                })
                .where(eq(agent_configs.id, current.id))
                .returning();
              return updated ?? null;
            },
          },
          preEnrolled
        );
        return { retirements: undefined, row, predecessor, used: undefined, deferred };
      }
      const retirements = await completeReviewConfigWrite(tx, row, apply);
      const used = preEnrolled
        ? row
          ? await committedPreEnrolledTargets(tx, row.id, preEnrolled)
          : new Set<WorkGrantTarget>()
        : undefined;
      return { retirements, row, predecessor, used, deferred: undefined };
    },
  });
  return {
    ...written.row,
    predecessor: written.predecessor,
    ...(written.deferred ?? idleDeferredSettlement),
  };
}

function removeGitLabProjectsFromConfig(
  config: unknown,
  removedProjectIds: readonly number[]
): CodeReviewAgentConfig | Record<string, unknown> {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return {};
  }
  const removed = new Set(removedProjectIds);
  const record = { ...(config as Record<string, unknown>) };
  if (Array.isArray(record.selected_repository_ids)) {
    record.selected_repository_ids = record.selected_repository_ids.filter(entry => {
      const id = parseLegacyGitLabProjectId(entry);
      return id === null || !removed.has(id);
    });
  }
  if (Array.isArray(record.manually_added_repositories)) {
    record.manually_added_repositories = record.manually_added_repositories.filter(entry => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return true;
      const id = parseLegacyGitLabProjectId((entry as Record<string, unknown>).id);
      return id === null || !removed.has(id);
    });
  }
  return record;
}

/**
 * Resets code review agent config for an owner.
 * Called when the GitLab instance URL changes on reconnection,
 * to clear stale repository selections from the previous instance.
 *
 * The update writes only the repository-selection keys and the enabled flag, so it
 * cannot replace a config another writer saved concurrently, and it never creates a
 * row: it returns false when the owner has none.
 */
export async function resetCodeReviewConfigForOwner(
  owner: AgentConfigOwner,
  platform: string
): Promise<boolean> {
  const updated = await db.transaction(async tx => {
    const [row] = await tx
      .update(agent_configs)
      .set({
        config: configForAtomicMerge({
          selected_repository_ids: [],
          manually_added_repositories: [],
          // repositoryModeForPlatform owns the GitLab-only mode rule.
          repository_selection_mode: repositoryModeForPlatform(platform, 'all'),
        }),
        is_enabled: false,
        ...(platform === 'gitlab'
          ? { config_revision: sql`${agent_configs.config_revision} + 1` }
          : {}),
        updated_at: new Date().toISOString(),
      })
      .where(and(...agentConfigOwnerConditions(owner, 'code_review', platform)))
      .returning();
    return row ? completeReviewConfigWrite(tx, row) : null;
  });

  if (!updated) {
    return false;
  }
  await publishWorkGrantRetirements(updated);

  await ensureCodeReviewBotUser(owner, 'code_review');

  logExceptInTest('[resetCodeReviewConfigForOwner] Reset config due to instance URL change', {
    ownerType: owner.type,
    ownerId: owner.id,
    platform,
  });

  return true;
}
