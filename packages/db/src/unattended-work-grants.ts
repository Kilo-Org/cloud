import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from './client';
import { agent_configs, work_grant_root_retirements } from './schema';

export const workGrantRuntimeKeys = {
  active: 'uts_work_grants',
  integrations: 'uts_work_grant_integrations',
  authorizers: 'uts_work_grant_authorizers',
  removed: 'uts_work_grant_removed_repository_ids',
} as const;

const { active, integrations, removed, authorizers } = workGrantRuntimeKeys;
export const workGrantRuntimeSchema = z.object({
  [active]: z.record(z.string(), z.uuid()).default({}),
  [integrations]: z.record(z.string(), z.uuid()).default({}),
  [authorizers]: z.record(z.string(), z.string()).default({}),
  [removed]: z.record(z.string(), z.array(z.string())).default({}),
});

type WorkGrantTransaction = Pick<
  Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  'select' | 'update' | 'insert'
>;

export type WorkGrantRetirement = Pick<
  typeof work_grant_root_retirements.$inferInsert,
  'grant_id' | 'target' | 'authorizer_id'
>;

export function retireWorkGrant(
  state: z.output<typeof workGrantRuntimeSchema>,
  target: string,
  grantId: string
): WorkGrantRetirement {
  const authorizerId = state[authorizers][target];
  delete state[active][target];
  delete state[integrations][target];
  delete state[removed][target];
  delete state[authorizers][target];
  return { grant_id: grantId, target, authorizer_id: authorizerId };
}

export async function insertWorkGrantRetirements(
  tx: Pick<WorkGrantTransaction, 'insert'>,
  retirements: WorkGrantRetirement[]
): Promise<void> {
  if (retirements.length) {
    await tx.insert(work_grant_root_retirements).values(retirements).onConflictDoNothing();
  }
}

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
  const retirements: WorkGrantRetirement[] = [];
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
        retirements.push(retireWorkGrant(state, target, grantId));
      }
    }
    await tx
      .update(agent_configs)
      .set({
        runtime_state: sql`${agent_configs.runtime_state} || ${JSON.stringify(state)}::jsonb`,
      })
      .where(eq(agent_configs.id, row.id));
  }
  await insertWorkGrantRetirements(tx, retirements);
}
