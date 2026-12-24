import {
  agentConfigOwnerValues,
  getAgentConfigForOwner,
  setAgentEnabledForOwner,
} from '@/lib/agent-config/db/agent-configs';
import {
  addPreEnrolledWorkGrants,
  committedPreEnrolledTargets,
  enrollWorkGrants,
  lockWorkGrantAuthorizer,
  MissingPreEnrolledWorkGrantsError,
  previewWorkGrantAuthorizer,
  publishWorkGrantRetirements,
  reconcileWorkGrants,
  retireUnusedWorkGrants,
  type EnrollWorkGrant,
  type PreEnrolledWorkGrants,
  type WorkGrantTarget,
} from '@/lib/agent-config/db/unattended-work-grants';
import { randomUUID } from 'node:crypto';
import type { Owner } from '@/lib/code-reviews/core';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { createSecurityAgentCommand, type SecurityAgentCommandOwner } from '@kilocode/db';
import { agent_configs } from '@kilocode/db/schema';
import type { WorkGrantRetirement } from '@kilocode/db/unattended-work-grants';
import {
  SECURITY_CONFIG_CONFLICT_CODE,
  type SecurityCommandType,
} from '@kilocode/app-shared/security-agent';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import { TRPCError } from '@trpc/server';
import { assertGitHubAutomationCanBeEnabled } from '@/lib/integrations/github/sharing-compatibility';
import { and, eq } from 'drizzle-orm';
import { mergeSecurityAgentConfigPatch, parseSecurityAgentConfig } from '../core/constants';
import {
  type AutoAnalysisMinSeverity,
  type SecurityAgentConfig,
  type SecurityReviewOwner,
} from '../core/types';
import {
  setOwnerAutoAnalysisEnabledAtNow,
  resetOwnerAutoAnalysisEnabledAt,
  enqueueBacklogFindings,
} from './security-analysis';

const AGENT_TYPE = 'security_scan';
const DEFAULT_PLATFORM = 'github';
const workGrantColumns = {
  id: agent_configs.id,
  enabled: agent_configs.is_enabled,
  runtimeState: agent_configs.runtime_state,
};

const SECURITY_CONFIG_CONFLICT_MESSAGE =
  'This configuration changed in another tab. Review the latest settings and save again.';

/**
 * The compare-and-set refusal. The English message stays the web surface's copy;
 * `upstreamCode` is the stable marker a device maps onto its own catalog copy, so
 * the client never parses server prose.
 */
function securityConfigConflictError(): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: SECURITY_CONFIG_CONFLICT_MESSAGE,
    cause: new UpstreamApiError(SECURITY_CONFIG_CONFLICT_CODE),
  });
}

export async function getSecurityAgentConfig(
  owner: Owner,
  platform: string = DEFAULT_PLATFORM
): Promise<SecurityAgentConfig> {
  const config = await getAgentConfigForOwner(owner, AGENT_TYPE, platform);
  return parseSecurityAgentConfig(config?.config);
}

export async function getSecurityAgentConfigWithStatus(
  owner: Owner,
  platform: string = DEFAULT_PLATFORM
): Promise<{
  id: string;
  config: SecurityAgentConfig;
  storedConfig: Partial<SecurityAgentConfig>;
  isEnabled: boolean;
  configRevision: number;
} | null> {
  const agentConfig = await getAgentConfigForOwner(owner, AGENT_TYPE, platform);

  if (!agentConfig) {
    return null;
  }

  return {
    id: agentConfig.id,
    storedConfig: agentConfig.config as Partial<SecurityAgentConfig>,
    config: parseSecurityAgentConfig(agentConfig.config),
    isEnabled: agentConfig.is_enabled,
    configRevision: agentConfig.config_revision,
  };
}

/**
 * Merge a partial config patch against the stored config, applying the same
 * remediation defaults as the last-write-wins upsert path.
 */
function computeMergedSecurityConfig(
  existingConfig: {
    config: SecurityAgentConfig;
    storedConfig: Partial<SecurityAgentConfig>;
  } | null,
  config: Partial<SecurityAgentConfig>
): SecurityAgentConfig {
  const fullConfig = mergeSecurityAgentConfigPatch(existingConfig?.storedConfig, config);

  const wasAutoRemediationEnabled = existingConfig?.config.auto_remediation_enabled ?? false;
  const isNowAutoRemediationEnabled = fullConfig.auto_remediation_enabled;

  if (
    isNowAutoRemediationEnabled &&
    (!wasAutoRemediationEnabled || !fullConfig.auto_remediation_enabled_at)
  ) {
    fullConfig.auto_remediation_enabled_at = new Date().toISOString();
  }

  return fullConfig;
}

function toCommandOwner(owner: SecurityReviewOwner): SecurityAgentCommandOwner {
  if ('organizationId' in owner && owner.organizationId) {
    return { type: 'org', id: owner.organizationId };
  }
  if ('userId' in owner && owner.userId) {
    return { type: 'user', id: owner.userId };
  }
  throw new Error('Invalid Security Agent owner');
}

/**
 * Compare-and-set config write inside `tx`.
 *
 * A `null` expectedRevision is a first insert (config_revision = 1); a row
 * already existing means the caller's view was stale, so it conflicts. A
 * non-null expectedRevision updates only when the stored revision still
 * matches; zero affected rows means a concurrent writer won, so it conflicts.
 *
 * `isEnabled` is the only way this write moves the stored enable flag, and only
 * the guarded `setEnabled` path supplies it. Omitted, the update leaves the
 * column out of the SET list, so the stored value survives the save and a
 * concurrent disable is not overwritten by a stale settings write; a first
 * insert starts disabled.
 *
 * Returns the new revision.
 */
async function writeSecurityAgentConfigWithRevision(
  tx: DrizzleTransaction,
  params: {
    owner: Owner;
    fullConfig: SecurityAgentConfig;
    createdBy: string;
    expectedRevision: number | null;
    platform: string;
    isEnabled?: boolean;
    id?: string;
  }
) {
  const ownerValues = agentConfigOwnerValues(params.owner);

  if (params.expectedRevision === null) {
    const [inserted] = await tx
      .insert(agent_configs)
      .values({
        ...(params.id ? { id: params.id } : {}),
        ...ownerValues,
        agent_type: AGENT_TYPE,
        platform: params.platform,
        config: params.fullConfig,
        is_enabled: params.isEnabled ?? false,
        created_by: params.createdBy,
        config_revision: 1,
      })
      .onConflictDoNothing()
      .returning(workGrantColumns);

    if (!inserted) {
      throw securityConfigConflictError();
    }
    return { row: inserted, revision: 1 };
  }

  const ownerCondition =
    params.owner.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, params.owner.id)
      : eq(agent_configs.owned_by_user_id, params.owner.id);

  const [updated] = await tx
    .update(agent_configs)
    .set({
      config: params.fullConfig,
      ...(params.isEnabled === undefined ? {} : { is_enabled: params.isEnabled }),
      updated_at: new Date().toISOString(),
      config_revision: params.expectedRevision + 1,
    })
    .where(
      and(
        ownerCondition,
        eq(agent_configs.agent_type, AGENT_TYPE),
        eq(agent_configs.platform, params.platform),
        eq(agent_configs.config_revision, params.expectedRevision)
      )
    )
    .returning(workGrantColumns);

  if (!updated) {
    throw securityConfigConflictError();
  }
  return { row: updated, revision: params.expectedRevision + 1 };
}

export type SecurityConfigSaveOutcome = {
  newRevision: number;
  existingFindingsQueuedCount?: number;
  existingRemediationCommandId?: string;
};

/**
 * Compare-and-set security config save. The CAS write, the activation-boundary
 * timestamp, the include-existing analysis enqueue, and the include-existing
 * remediation command creation all share one transaction: if any step throws,
 * the config change rolls back, and no worker can claim a queued backlog row
 * before the boundary it is judged against exists.
 *
 * A settings save passes no `isEnabled`, so the stored enable flag is not part
 * of the write: preferences change, the agent's enabled state does not.
 * Enabling is the guarded `setEnabled` transition, which passes `isEnabled:
 * true` so the flag commits with the selection it was validated against.
 */
export async function saveSecurityAgentConfigWithRevision(params: {
  owner: Owner;
  config: Partial<SecurityAgentConfig>;
  createdBy: string;
  expectedRevision: number | null;
  platform?: string;
  isEnabled?: boolean;
  workGrant?: {
    enroll: EnrollWorkGrant;
    preflight?: (connection: DrizzleConnection, config: SecurityAgentConfig) => Promise<void>;
    integration: (tx: DrizzleTransaction, config: SecurityAgentConfig) => Promise<string>;
  };
  enqueueAnalysis?: { owner: SecurityReviewOwner; minSeverity: AutoAnalysisMinSeverity };
  enqueueRemediation?: { owner: SecurityReviewOwner };
}): Promise<SecurityConfigSaveOutcome> {
  const platform = params.platform ?? DEFAULT_PLATFORM;
  const existingConfig = await getSecurityAgentConfigWithStatus(params.owner, platform);
  const fullConfig = computeMergedSecurityConfig(existingConfig, params.config);

  const wasAutoAnalysisEnabled = existingConfig?.config.auto_analysis_enabled ?? false;
  const isNowAutoAnalysisEnabled = fullConfig.auto_analysis_enabled;
  const previous = existingConfig?.config;
  const previousIds = new Set(previous?.selected_repository_ids);
  const currentIds = new Set(fullConfig.selected_repository_ids);
  const selectionChanged =
    previous?.repository_selection_mode !== fullConfig.repository_selection_mode ||
    (fullConfig.repository_selection_mode === 'selected' &&
      (previousIds.size !== currentIds.size || [...previousIds].some(id => !currentIds.has(id))));
  const authorizesWork = params.isEnabled === true || !wasAutoAnalysisEnabled || selectionChanged;

  const securityOwner =
    params.owner.type === 'org' ? { organizationId: params.owner.id } : { userId: params.owner.id };
  const workGrant =
    platform === 'github' &&
    (params.isEnabled ?? existingConfig?.isEnabled) &&
    isNowAutoAnalysisEnabled &&
    authorizesWork
      ? params.workGrant
      : undefined;
  const preflightWorkGrant = async () => {
    if (!workGrant) return;
    await assertGitHubAutomationCanBeEnabled(params.owner, db);
    await previewWorkGrantAuthorizer(db, params.createdBy);
    await workGrant.preflight?.(db, fullConfig);
  };
  await preflightWorkGrant();
  const targetConfigId = existingConfig?.id ?? randomUUID();
  const workGrantTarget: WorkGrantTarget = `security-config:${targetConfigId}`;
  const preEnrolled: PreEnrolledWorkGrants | undefined = workGrant
    ? await enrollWorkGrants(workGrant.enroll, [workGrantTarget])
    : undefined;

  const runTransaction = (preEnrolledGrants?: PreEnrolledWorkGrants) =>
    db.transaction(async tx => {
      if (platform === 'github') await assertGitHubAutomationCanBeEnabled(params.owner, tx);
      if (workGrant) await lockWorkGrantAuthorizer(tx, params.createdBy);
      const integrationId = await workGrant?.integration(tx, fullConfig);
      const { row, revision: newRevision } = await writeSecurityAgentConfigWithRevision(tx, {
        owner: params.owner,
        fullConfig,
        createdBy: params.createdBy,
        expectedRevision: params.expectedRevision,
        platform,
        isEnabled: params.isEnabled,
        id: targetConfigId,
      });
      const shouldAuthorize = row.enabled && isNowAutoAnalysisEnabled && platform === 'github';
      const retirements: WorkGrantRetirement[] =
        shouldAuthorize && workGrant && integrationId
          ? await reconcileWorkGrants(
              tx,
              row.id,
              'security-config:',
              [{ target: `security-config:${row.id}`, integrationId, authorize: true }],
              preEnrolledGrants
            )
          : (!shouldAuthorize || selectionChanged) && row.runtimeState?.uts_work_grants
            ? await reconcileWorkGrants(tx, row.id, 'security-config:', [])
            : [];
      const used = preEnrolledGrants
        ? await committedPreEnrolledTargets(tx, row.id, preEnrolledGrants)
        : undefined;

      // Record the activation boundary in the same transaction as the enqueue
      // below: a worker that claims a queued row must never see a null boundary
      // and skip the finding as ineligible.
      if (isNowAutoAnalysisEnabled) {
        if (!wasAutoAnalysisEnabled) {
          await resetOwnerAutoAnalysisEnabledAt(securityOwner, tx);
        } else {
          await setOwnerAutoAnalysisEnabledAtNow(securityOwner, tx);
        }
      }

      let existingFindingsQueuedCount: number | undefined;
      if (params.enqueueAnalysis) {
        existingFindingsQueuedCount = await enqueueBacklogFindings({
          tx,
          owner: params.enqueueAnalysis.owner,
          autoAnalysisMinSeverity: params.enqueueAnalysis.minSeverity,
          admittedConfigRevision: newRevision,
        });
      }

      let existingRemediationCommandId: string | undefined;
      // Approval-required mode skips the include-existing bulk command: the
      // worker policy would reject every candidate with `approval_required`, and
      // the manual startRemediation path is the approval flow.
      if (params.enqueueRemediation && !fullConfig.auto_remediation_require_approval) {
        const command = await createSecurityAgentCommand(tx, {
          commandType: 'apply_auto_remediation' satisfies SecurityCommandType,
          origin: 'settings_include_existing',
          owner: toCommandOwner(params.enqueueRemediation.owner),
          resultMetadata: { actorUserId: params.createdBy },
        });
        existingRemediationCommandId = command.id;
      }

      return {
        retirements,
        newRevision,
        existingFindingsQueuedCount,
        existingRemediationCommandId,
        used,
      };
    });

  let outcome;
  try {
    try {
      outcome = await runTransaction(preEnrolled);
    } catch (error) {
      if (error instanceof MissingPreEnrolledWorkGrantsError && workGrant && preEnrolled) {
        await preflightWorkGrant();
        await addPreEnrolledWorkGrants(workGrant.enroll, preEnrolled, error.targets);
        outcome = await runTransaction(preEnrolled);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (preEnrolled) await retireUnusedWorkGrants(preEnrolled, new Set());
    throw error;
  }

  const { retirements, used, ...saved } = outcome;
  await publishWorkGrantRetirements(retirements);
  if (preEnrolled) await retireUnusedWorkGrants(preEnrolled, used ?? new Set());
  return saved;
}

export async function setSecurityAgentEnabled(
  owner: Owner,
  isEnabled: boolean,
  platform: string = DEFAULT_PLATFORM
): Promise<void> {
  if (!isEnabled) {
    const retirements = await db.transaction(async tx => {
      const [row] = await tx
        .update(agent_configs)
        .set({
          is_enabled: false,
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            owner.type === 'org'
              ? eq(agent_configs.owned_by_organization_id, owner.id)
              : eq(agent_configs.owned_by_user_id, owner.id),
            eq(agent_configs.agent_type, AGENT_TYPE),
            eq(agent_configs.platform, platform)
          )
        )
        .returning(workGrantColumns);
      return row?.runtimeState?.uts_work_grants
        ? reconcileWorkGrants(tx, row.id, 'security-config:', [])
        : [];
    });
    await publishWorkGrantRetirements(retirements);
    return;
  }
  await setAgentEnabledForOwner(owner, AGENT_TYPE, platform, isEnabled);
}

export async function isSecurityAgentEnabled(
  owner: Owner,
  platform: string = DEFAULT_PLATFORM
): Promise<boolean> {
  const config = await getAgentConfigForOwner(owner, AGENT_TYPE, platform);
  return config?.is_enabled ?? false;
}
