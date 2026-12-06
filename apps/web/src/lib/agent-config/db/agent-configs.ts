import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { agent_configs } from '@kilocode/db/schema';
import { eq, and, sql, type SQLWrapper } from 'drizzle-orm';
import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import type { BranchExclusionConfig } from '@/lib/code-reviews/core/branch-exclusions';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { captureException } from '@sentry/nextjs';
import { assertGitHubAutomationCanBeEnabled } from '@/lib/integrations/github/sharing-compatibility';
import {
  repositoryModeForPlatform,
  withPlatformRepositoryMode,
} from '@/lib/code-reviews/core/repository-mode';
import type { ReviewWorkGrantConsent } from '@/lib/code-reviews/work-grant-consent';
import { publishWorkGrantRetirements, reconcileWorkGrants } from './unattended-work-grants';
import type { WorkGrantRetirement } from '@kilocode/db/unattended-work-grants';

export type AgentConfigOwner = { type: 'org'; id: string } | { type: 'user'; id: string };

/** One stored agent configuration row, as the reader below returns it. */
export type AgentConfigRow = typeof agent_configs.$inferSelect;

/**
 * The result of staging a deferred reviewer work-grant settlement. `staged` carries the row
 * identity after staging — the swap bumps `updated_at` — so a caller rolling the write back
 * fences on it instead of the pre-staging timestamp. `dropped` means a later save replaced
 * the row (or nothing was deferred) and this write staged nothing.
 */
export type StagedWorkGrantSettlement =
  | {
      outcome: 'staged';
      retirements: WorkGrantRetirement[];
      configRevision: number;
      updatedAt: string;
    }
  | { outcome: 'dropped'; retirements: [] };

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
  enabled: boolean;
  executor?: typeof db | DrizzleTransaction;
}): Promise<void> {
  if (input.platform === 'github' && input.enabled) {
    await assertGitHubAutomationCanBeEnabled(input.owner, input.executor ?? db);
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
 * For a Code Reviewer row, each exclusion list the new config omits is copied from the row stored
 * under this write's lock, but only when the stored value is an array. An explicit key — including
 * `[]` — replaces it. This is what lets a settings save that read the row before a concurrent
 * writer committed avoid overwriting that writer's list. The review-memory and review-analytics
 * booleans are preserved for the same reason when the caller asks for it.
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
  return row.runtime_state?.uts_work_grants
    ? reconcileWorkGrants(tx, row.id, 'review-installation:', [])
    : [];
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
    ...(data.isEnabled !== undefined ? { is_enabled: data.isEnabled } : {}),
    ...(data.platform === 'gitlab' && data.agentType === 'code_review'
      ? {
          config_revision: sql`${agent_configs.config_revision} + CASE WHEN
            (${agent_configs.config}->'selected_repository_ids') IS DISTINCT FROM
              (${nextConfig}->'selected_repository_ids')
            OR (${agent_configs.config}->'repository_selection_mode') IS DISTINCT FROM
              (${nextConfig}->'repository_selection_mode')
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

  let deferredSettlement: (() => Promise<StagedWorkGrantSettlement>) | undefined;
  const written = await db.transaction(async tx => {
    const ownerKey = `agent-config:${data.owner.type}:${data.owner.id}:${data.platform}:${data.agentType}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerKey}, 0))`);
    const [predecessor] = await tx
      .select()
      .from(agent_configs)
      .where(and(...agentConfigOwnerConditions(data.owner, data.agentType, data.platform)))
      .for('update');
    await assertAgentConfigCanBeEnabled({
      owner: data.owner,
      platform: data.platform,
      enabled: data.isEnabled === true,
      executor: tx,
    });
    const apply = await data.workGrantConsent?.(tx);
    const [previous] = apply
      ? await tx
          .select()
          .from(agent_configs)
          .where(and(...agentConfigOwnerConditions(data.owner, data.agentType, data.platform)))
          .for('update')
      : [];
    const [row] = await tx
      .insert(agent_configs)
      .values(values)
      .onConflictDoUpdate({
        target: agentConfigConflictTarget(data.owner),
        set: updateSet,
      })
      .returning();
    // PostgreSQL keeps the inserting/updating transaction id in the row's `xmax`: zero means this
    // statement inserted it. It is read in the same transaction as the upsert, so a concurrent
    // writer cannot change the answer.
    const [identity] = await tx
      .select({ inserted: sql<boolean>`(${agent_configs}.xmax = 0)` })
      .from(agent_configs)
      .where(eq(agent_configs.id, row.id))
      .limit(1);
    const inserted = identity?.inserted ?? false;
    if (row?.is_enabled && data.preserveCodeReviewRepositorySelection) {
      return { retirements: [], row: { ...row, inserted }, predecessor };
    }
    // A deferred write holds the settlement so the caller can stage it (swap `runtime_state`,
    // insert outbox retirements) before forge enrolment, then publish the retirements only
    // after enrolment also succeeds.
    if (data.deferRetirements) {
      const heldRow = row;
      const heldPrevious = previous;
      const consent = data.workGrantConsent;
      const owner = data.owner;
      deferredSettlement = async () =>
        db.transaction(async heldTx => {
          await heldTx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-config:${owner.type}:${owner.id}:${data.platform}:${data.agentType}`}, 0))`
          );
          const [current] = await heldTx
            .select()
            .from(agent_configs)
            .where(and(...agentConfigOwnerConditions(owner, data.agentType, data.platform)))
            .for('update');
          // The held settlement only applies to the exact row this write produced; a later save
          // replaced it, so its settlement stands and this one is dropped.
          if (
            !current ||
            current.id !== heldRow.id ||
            current.config_revision !== heldRow.config_revision ||
            new Date(current.updated_at).getTime() !== new Date(heldRow.updated_at).getTime()
          ) {
            return { outcome: 'dropped', retirements: [] } as const;
          }
          const freshApply = await consent?.(heldTx);
          const retirements = await completeReviewConfigWrite(
            heldTx,
            heldRow,
            freshApply,
            heldPrevious
          );
          const [stagedRow] = await heldTx
            .select({
              config_revision: agent_configs.config_revision,
              updated_at: agent_configs.updated_at,
            })
            .from(agent_configs)
            .where(eq(agent_configs.id, heldRow.id))
            .limit(1);
          return {
            outcome: 'staged',
            retirements,
            configRevision: stagedRow?.config_revision ?? heldRow.config_revision,
            updatedAt: stagedRow?.updated_at ?? heldRow.updated_at,
          } as const;
        });
      return { retirements: undefined, row: { ...row, inserted }, predecessor };
    }
    return {
      retirements: await completeReviewConfigWrite(tx, row, apply, previous),
      row: { ...row, inserted },
      predecessor,
    };
  });
  if (written.retirements !== undefined) await publishWorkGrantRetirements(written.retirements);

  await ensureCodeReviewBotUser(data.owner, data.agentType);
  return {
    ...written.row,
    predecessor: written.predecessor,
    /**
     * Stage the held settlement — enrol the new reviewer grants, swap `runtime_state` and
     * insert the outbox retirements — without revoking the previous grants yet. Returns the
     * staged retirements for `publishStagedRetirements`.
     */
    stageDeferredRetirements: async (): Promise<StagedWorkGrantSettlement> =>
      (await deferredSettlement?.()) ?? { outcome: 'dropped', retirements: [] },
    /**
     * Revoke the previous reviewer grants staged by `stageDeferredRetirements`. Call only
     * after every other binding for the new config commits; failures stay in the outbox for
     * the drain to retry.
     */
    publishStagedRetirements: async (retirements: readonly WorkGrantRetirement[]) => {
      await publishWorkGrantRetirements(retirements);
    },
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

  const retirements = await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-config:${data.owner.type}:${data.owner.id}:${data.platform}:${data.agentType}`}, 0))`
    );
    await assertAgentConfigCanBeEnabled({
      owner: data.owner,
      platform: data.platform,
      enabled: true,
      executor: tx,
    });
    const apply = await data.workGrantConsent?.(tx);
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
          ...(data.platform === 'gitlab' && data.agentType === 'code_review'
            ? {
                config_revision: sql`${agent_configs.config_revision} + CASE WHEN ${agent_configs.is_enabled} THEN 0 ELSE 1 END`,
              }
            : {}),
          updated_at: new Date().toISOString(),
        },
      })
      .returning();
    return completeReviewConfigWrite(tx, row, apply);
  });
  await publishWorkGrantRetirements(retirements);

  await ensureCodeReviewBotUser(data.owner, data.agentType);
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
  let deferredSettlement: (() => Promise<StagedWorkGrantSettlement>) | undefined;
  const written = await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-config:${owner.type}:${owner.id}:${platform}:${agentType}`}, 0))`
    );
    const [predecessor] = await tx
      .select()
      .from(agent_configs)
      .where(and(...agentConfigOwnerConditions(owner, agentType, platform)))
      .for('update');
    await assertAgentConfigCanBeEnabled({
      owner,
      platform,
      enabled: isEnabled,
      executor: tx,
    });
    const apply = await workGrantConsent?.(tx);
    const [row] = await tx
      .update(agent_configs)
      .set({
        is_enabled: isEnabled,
        ...(platform === 'gitlab' && agentType === 'code_review'
          ? {
              config_revision: sql`${agent_configs.config_revision} + CASE WHEN ${agent_configs.is_enabled} = ${isEnabled} THEN 0 ELSE 1 END`,
            }
          : {}),
        updated_at: new Date().toISOString(),
      })
      .where(and(...agentConfigOwnerConditions(owner, agentType, platform)))
      .returning();
    if (options.deferRetirements) {
      const heldRow = row;
      const consent = workGrantConsent;
      const heldOwner = owner;
      const heldAgentType = agentType;
      const heldPlatform = platform;
      deferredSettlement = async () =>
        db.transaction(async heldTx => {
          await heldTx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-config:${heldOwner.type}:${heldOwner.id}:${heldPlatform}:${heldAgentType}`}, 0))`
          );
          const [current] = await heldTx
            .select()
            .from(agent_configs)
            .where(and(...agentConfigOwnerConditions(heldOwner, heldAgentType, heldPlatform)))
            .for('update');
          if (
            !current ||
            current.id !== heldRow.id ||
            current.config_revision !== heldRow.config_revision ||
            new Date(current.updated_at).getTime() !== new Date(heldRow.updated_at).getTime()
          ) {
            return { outcome: 'dropped', retirements: [] } as const;
          }
          const freshApply = await consent?.(heldTx);
          const retirements = await completeReviewConfigWrite(heldTx, heldRow, freshApply);
          const [stagedRow] = await heldTx
            .select({
              config_revision: agent_configs.config_revision,
              updated_at: agent_configs.updated_at,
            })
            .from(agent_configs)
            .where(eq(agent_configs.id, heldRow.id))
            .limit(1);
          return {
            outcome: 'staged',
            retirements,
            configRevision: stagedRow?.config_revision ?? heldRow.config_revision,
            updatedAt: stagedRow?.updated_at ?? heldRow.updated_at,
          } as const;
        });
      return { retirements: undefined, row, predecessor };
    }
    return { retirements: await completeReviewConfigWrite(tx, row, apply), row, predecessor };
  });
  if (written.retirements !== undefined) await publishWorkGrantRetirements(written.retirements);
  return {
    ...written.row,
    predecessor: written.predecessor,
    stageDeferredRetirements: async (): Promise<StagedWorkGrantSettlement> =>
      (await deferredSettlement?.()) ?? { outcome: 'dropped', retirements: [] },
    publishStagedRetirements: async (retirements: readonly WorkGrantRetirement[]) => {
      await publishWorkGrantRetirements(retirements);
    },
  };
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
