import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from './client';
import { agent_configs } from './schema';

export const workGrantRuntimeKeys = {
  active: 'uts_work_grants',
  pending: 'uts_pending_work_grant_revocations',
  integrations: 'uts_work_grant_integrations',
  removed: 'uts_work_grant_removed_repository_ids',
} as const;

const { active, pending, integrations, removed } = workGrantRuntimeKeys;
export const workGrantRuntimeSchema = z.object({
  [active]: z.record(z.string(), z.uuid()).default({}),
  [pending]: z.record(z.uuid(), z.string()).default({}),
  [integrations]: z.record(z.string(), z.uuid()).default({}),
  [removed]: z.record(z.string(), z.array(z.string())).default({}),
});

type WorkGrantTransaction = Pick<
  Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  'select' | 'update'
>;

export function removedWorkGrantRepositories(
  before: readonly { id: string | number }[] | null,
  after: readonly { id: string | number }[] | null
): string[] {
  if (!before?.length || !after) return [];
  const present = new Set(after.map(repository => String(repository.id)));
  return before.map(repository => String(repository.id)).filter(id => !present.has(id));
}

/** Called in the same transaction that changes the affected integration rows. */
export async function fenceInstallationWorkGrants(
  tx: WorkGrantTransaction,
  integrationIds: readonly string[],
  removedRepositories?: readonly string[]
): Promise<void> {
  if (!integrationIds.length || removedRepositories?.length === 0) return;
  const ids = sql.join(
    integrationIds.map(id => sql`${id}`),
    sql`, `
  );
  const rows = await tx
    .select({ id: agent_configs.id, state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(sql`EXISTS (
      SELECT FROM jsonb_each_text(${agent_configs.runtime_state} -> ${active}) AS grants(root, grant_id)
      WHERE ${agent_configs.runtime_state} -> ${integrations} ->> grants.root IN (${ids})
    )`)
    .orderBy(agent_configs.id)
    .for('update');

  const affected = new Set(integrationIds);
  for (const row of rows) {
    const state = workGrantRuntimeSchema.parse(row.state);
    for (const [target, grantId] of Object.entries(state[active])) {
      const integrationId = state[integrations][target];
      if (!integrationId || !affected.has(integrationId)) continue;
      if (removedRepositories) {
        state[removed][target] = [
          ...new Set([...(state[removed][target] ?? []), ...removedRepositories]),
        ];
      } else {
        state[pending][grantId] = target;
        delete state[active][target];
        delete state[integrations][target];
        delete state[removed][target];
      }
    }
    await tx
      .update(agent_configs)
      .set({
        runtime_state: sql`${agent_configs.runtime_state} || ${JSON.stringify(state)}::jsonb`,
      })
      .where(eq(agent_configs.id, row.id));
  }
}
