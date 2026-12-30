import { inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from './client';
import { agent_configs, platform_integrations, work_grant_root_retirements } from './schema';

const UPDATE_BATCH_SIZE = 200;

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
  const affectedIds = [...new Set(integrationIds)];
  const owners = await tx
    .select({
      id: platform_integrations.id,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      owned_by_user_id: platform_integrations.owned_by_user_id,
    })
    .from(platform_integrations)
    .where(inArray(platform_integrations.id, affectedIds));
  // Callers invoke this while the affected integration rows still exist in the
  // transaction (before DELETE, or from UPDATE ... RETURNING), and
  // platform_integrations_owner_check guarantees an owner is set. Derive the
  // owner scope from resolved rows and never fall back to an unscoped scan:
  // agent_configs only indexes the owner columns, so an unscoped filter would
  // scan and lock the whole table with a JSONB walk.
  const orgIds = [
    ...new Set(
      owners.flatMap(owner =>
        owner.owned_by_organization_id ? [owner.owned_by_organization_id] : []
      )
    ),
  ];
  const userIds = [
    ...new Set(owners.flatMap(owner => (owner.owned_by_user_id ? [owner.owned_by_user_id] : []))),
  ];

  const orgFilter = orgIds.length
    ? sql`${agent_configs.owned_by_organization_id} IN (${sql.join(
        orgIds.map(id => sql`${id}`),
        sql`, `
      )})`
    : undefined;
  const userFilter = userIds.length
    ? sql`${agent_configs.owned_by_user_id} IN (${sql.join(
        userIds.map(id => sql`${id}`),
        sql`, `
      )})`
    : undefined;
  const ownerFilter =
    orgFilter && userFilter ? sql`(${orgFilter}) OR (${userFilter})` : (orgFilter ?? userFilter);
  if (!ownerFilter) return;

  const ids = sql.join(
    affectedIds.map(id => sql`${id}`),
    sql`, `
  );
  const grantFenceFilter = sql`jsonb_typeof(${agent_configs.runtime_state} -> ${active}) = 'object'
      AND jsonb_typeof(${agent_configs.runtime_state} -> ${integrations}) = 'object'
      AND EXISTS (
      SELECT FROM jsonb_each_text(${agent_configs.runtime_state} -> ${active}) AS grants(root, grant_id)
      WHERE ${agent_configs.runtime_state} -> ${integrations} ->> grants.root IN (${ids})
    )`;
  const fenceFilter = sql`(${ownerFilter}) AND ${grantFenceFilter}`;
  const rows = await tx
    .select({ id: agent_configs.id, state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(fenceFilter)
    .orderBy(agent_configs.id)
    .for('update');

  const affected = new Set(affectedIds);
  const retirements: WorkGrantRetirement[] = [];
  const updates: { id: string; state: z.output<typeof workGrantRuntimeSchema> }[] = [];
  for (const row of rows) {
    const state = workGrantRuntimeSchema.parse(row.state);
    let changed = false;
    for (const [target, grantId] of Object.entries(state[active])) {
      const integrationId = state[integrations][target];
      if (!integrationId || !affected.has(integrationId)) continue;
      if (removedRepositories) {
        const previous = state[removed][target] ?? [];
        const merged = [...new Set([...previous, ...removedRepositories])];
        if (merged.length !== previous.length) {
          state[removed][target] = merged;
          changed = true;
        }
      } else {
        retirements.push(retireWorkGrant(state, target, grantId));
        changed = true;
      }
    }
    if (changed) updates.push({ id: row.id, state });
  }

  for (let start = 0; start < updates.length; start += UPDATE_BATCH_SIZE) {
    const chunk = updates.slice(start, start + UPDATE_BATCH_SIZE);
    const cases = sql.join(
      chunk.map(update => sql`WHEN ${update.id}::uuid THEN ${JSON.stringify(update.state)}::jsonb`),
      sql` `
    );
    await tx
      .update(agent_configs)
      .set({
        runtime_state: sql`coalesce(${agent_configs.runtime_state}, '{}'::jsonb) || (CASE ${agent_configs.id} ${cases} ELSE '{}'::jsonb END)`,
      })
      .where(
        inArray(
          agent_configs.id,
          chunk.map(update => update.id)
        )
      );
  }
  await insertWorkGrantRetirements(tx, retirements);
}
