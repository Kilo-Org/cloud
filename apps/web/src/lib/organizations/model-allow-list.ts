import { desc, inArray, sql, type SQL } from 'drizzle-orm';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/*
 * `model_allow_list` is populated ahead of switching model enforcement from `model_deny_list`
 * to an allow list, so that a missed or failed provider sync leaves a new model disabled instead
 * of enabled. Nothing reads it for an access decision yet.
 *
 * For an enterprise organization it holds the sorted, normalized ids (`normalizeModelId`) of the
 * models in the current `models_by_provider` snapshot, counting only providers Kilo routes to (the
 * same index as `buildModelIdToProviderSlugsIndex` and `computeSnapshotDiff`), minus the
 * organization's `model_deny_list`. It is a model-level list only: `provider_allow_list` stays a
 * separate gate, so a model that only a disallowed provider serves can still be on it. Models that
 * bypass model policy, such as private custom LLMs and direct BYOK models, are not in the snapshot
 * and so not on it; snapshot models such as `kilo-auto/*` are listed like any other model.
 *
 * The `model_allow_list` key was used before, with different semantics, by a feature removed in
 * April 2026, and some organizations still carry those stale values. The list is therefore trusted
 * only when `model_allow_list_version` is `MODEL_ALLOW_LIST_VERSION` (`readModelAllowList`); an
 * unmarked list counts as not initialized and is overwritten. Every writer sets the marker in the
 * same write as the list (`withModelAllowList`).
 *
 * Writers keep it in step with the deny list:
 * - `updateAllowLists` recomputes it from the current snapshot whenever it writes the deny list,
 *   and clears it with its marker when there is no snapshot yet.
 * - Each provider sync first applies its catalog change (`logAutoModelChangesForAllOrgs`): for an
 *   organization with `disable_new_models` it adds the models new to the catalog unless they are
 *   denied, which includes the models it denies in the same row-locked write, and drops models that
 *   left the catalog (`modelAllowListAfterSync`). An unmarked list of such an organization is
 *   initialized there from the current catalog minus the updated deny list.
 * - Then it reconciles the rest in batched, set-based updates (`reconcileModelAllowLists`): every
 *   enterprise organization without `disable_new_models` gets the catalog minus its deny list, and
 *   every organization with the policy whose list is still unmarked is initialized from the
 *   catalog without the models new to it this cycle, minus its deny list. Such an organization is
 *   one whose catalog-change write failed or that the step did not see, so a model the cycle should
 *   have disabled stays off, which is the safe direction for that policy. A model the step did
 *   disable is on the deny list, which was written first, so it stays off too.
 *   The pass runs every cycle, whether or not the catalog changed: when every list is current it
 *   is a snapshot id read and one read query that write nothing, and running it every cycle also
 *   finishes a backlog an earlier cycle left and repairs lists that unlocked settings writers
 *   reverted, without state kept between cycles. It has a time budget
 *   (`MODEL_ALLOW_LIST_RECONCILE_BUDGET_MS`, well under the cron's limit) and leaves what it does
 *   not reach to the next cycle.
 */

type Executor = typeof db | DrizzleTransaction;

export type ModelCatalog = { snapshotId: number; modelIds: ReadonlySet<string> };

export const MODEL_ALLOW_LIST_VERSION = 1;

/** The organization's `model_allow_list`, or `undefined` when it is absent or unmarked. */
export function readModelAllowList(settings: OrganizationSettings): readonly string[] | undefined {
  return settings.model_allow_list_version === MODEL_ALLOW_LIST_VERSION
    ? settings.model_allow_list
    : undefined;
}

/**
 * `settings` with `modelAllowList` and its marker, or with both cleared when `modelAllowList` is
 * `undefined`.
 */
export function withModelAllowList(
  settings: OrganizationSettings,
  modelAllowList: string[] | undefined
): OrganizationSettings {
  return modelAllowList === undefined
    ? { ...settings, model_allow_list: undefined, model_allow_list_version: undefined }
    : {
        ...settings,
        model_allow_list: modelAllowList,
        model_allow_list_version: MODEL_ALLOW_LIST_VERSION,
      };
}

export function getCatalogModelIds(snapshot: NormalizedOpenRouterResponse): Set<string> {
  return new Set(buildModelIdToProviderSlugsIndex(snapshot).keys());
}

export function computeModelAllowList(
  catalogModelIds: Iterable<string>,
  modelDenyList: readonly string[] | undefined
): string[] {
  const denied = new Set((modelDenyList ?? []).map(normalizeModelId));
  return [...new Set(catalogModelIds)].filter(modelId => !denied.has(modelId)).toSorted();
}

/**
 * The allow list after the catalog moved from `previousCatalog` to `currentCatalog`: models new
 * to the catalog are added unless denied, and models no longer in it are dropped. Denied models
 * are always left out, so a model the sync just denied never gets on the list. An uninitialized
 * list is computed from the current catalog.
 */
export function updateModelAllowListForCatalogChange(params: {
  modelAllowList: readonly string[] | undefined;
  modelDenyList: readonly string[] | undefined;
  previousCatalog: ReadonlySet<string>;
  currentCatalog: ReadonlySet<string>;
}): string[] {
  const { modelAllowList, modelDenyList, previousCatalog, currentCatalog } = params;
  if (modelAllowList === undefined) {
    return computeModelAllowList(currentCatalog, modelDenyList);
  }
  const denied = new Set((modelDenyList ?? []).map(normalizeModelId));
  const next = new Set<string>();
  for (const modelId of modelAllowList.map(normalizeModelId)) {
    if (currentCatalog.has(modelId) && !denied.has(modelId)) next.add(modelId);
  }
  for (const modelId of currentCatalog) {
    if (!previousCatalog.has(modelId) && !denied.has(modelId)) next.add(modelId);
  }
  return [...next].toSorted();
}

/**
 * The allow list a provider sync writes for an organization, after the catalog moved from
 * `previousCatalog` to `currentCatalog`:
 * - Without `disable_new_models` it is recomputed from the current catalog and deny list, which
 *   also repairs a list that missed an earlier sync.
 * - With the policy, it follows only this catalog change, so a model an earlier sync missed stays
 *   off the list, which is the safe direction for that policy.
 * - When a newer snapshot has already been published (`superseded`), the newer sync owns the
 *   catalog change, so denied models are only removed. Returns `undefined` to leave an
 *   uninitialized list alone.
 * `modelAllowList` is the trusted list (`readModelAllowList`), so an unmarked list counts as
 * uninitialized.
 */
export function modelAllowListAfterSync(params: {
  modelAllowList: readonly string[] | undefined;
  modelDenyList: readonly string[] | undefined;
  disablesNewModels: boolean;
  superseded: boolean;
  previousCatalog: ReadonlySet<string>;
  currentCatalog: ReadonlySet<string>;
}): string[] | undefined {
  const { modelAllowList, modelDenyList, disablesNewModels, superseded } = params;
  if (superseded) {
    if (modelAllowList === undefined) return undefined;
    const denied = new Set((modelDenyList ?? []).map(normalizeModelId));
    return modelAllowList.filter(modelId => !denied.has(normalizeModelId(modelId)));
  }
  if (!disablesNewModels) {
    return computeModelAllowList(params.currentCatalog, modelDenyList);
  }
  return updateModelAllowListForCatalogChange(params);
}

export function modelAllowListsEqual(
  current: readonly string[] | undefined,
  next: readonly string[]
): boolean {
  return (
    current !== undefined &&
    current.length === next.length &&
    current.every((modelId, index) => modelId === next[index])
  );
}

export async function readCurrentSnapshotId(executor: Executor): Promise<number | null> {
  const [row] = await executor
    .select({ id: modelsByProvider.id })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row?.id ?? null;
}

export async function readCurrentModelCatalog(executor: Executor): Promise<ModelCatalog | null> {
  const [row] = await executor
    .select({ id: modelsByProvider.id, data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row ? { snapshotId: row.id, modelIds: getCatalogModelIds(row.data) } : null;
}

/**
 * The current catalog, for a writer that recomputes an organization's list while it holds the
 * organization row lock. The sync commits a snapshot before it locks the organizations it updates,
 * so either its update is already visible together with the new snapshot, or it waits for the lock
 * and applies its change on top of this write. `prefetched`, read before the lock, is reused when
 * it is still current, so the snapshot itself is rarely read under the lock.
 */
export async function readModelCatalogUnderLock(
  tx: DrizzleTransaction,
  prefetched: ModelCatalog | null
): Promise<ModelCatalog | null> {
  const snapshotId = await readCurrentSnapshotId(tx);
  if (snapshotId === null) return null;
  if (prefetched?.snapshotId === snapshotId) return prefetched;
  return readCurrentModelCatalog(tx);
}

/**
 * Whether a newer snapshot than `snapshotId` has been published. Checked under the organization
 * row lock: a newer sync commits its snapshot before it locks the organization, so if none is
 * visible here, its update of this organization comes after this one.
 */
export async function isSnapshotSuperseded(
  tx: DrizzleTransaction,
  snapshotId: number | undefined
): Promise<boolean> {
  if (snapshotId === undefined) return false;
  const currentSnapshotId = await readCurrentSnapshotId(tx);
  return currentSnapshotId !== null && currentSnapshotId > snapshotId;
}

export const MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE = 1_000;
export const MODEL_ALLOW_LIST_RECONCILE_BUDGET_MS = 60_000;
/**
 * A batch locks up to `MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE` organization rows, so a row another
 * writer holds must not stall it, or the cron, for long. Row locks on organizations are short, so
 * a timeout leaves the batch to the next cycle.
 */
const RECONCILE_LOCK_TIMEOUT = '5s';
const RECONCILE_STATEMENT_TIMEOUT = '30s';
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * The reconcile conditions and target list over `settings`, an organization's settings, in a query
 * whose `params` relation has `catalog` (the catalog ids sorted by `toSorted()`) and
 * `policy_catalog` (the same without the models new to it this cycle).
 */
function reconcileSql(settings: SQL) {
  const modelDenyList = sql`${settings}->'model_deny_list'`;
  const storedModelAllowList = sql`${settings}->'model_allow_list'`;
  const hasMarkedModelAllowList = sql`coalesce(
    ${settings}->'model_allow_list_version' = ${String(MODEL_ALLOW_LIST_VERSION)}::jsonb
    AND jsonb_typeof(${storedModelAllowList}) = 'array',
    false
  )`;
  const disablesNewModels = sql`coalesce(${settings}->>'disable_new_models' = 'true', false)`;
  const baseCatalog = sql`(CASE WHEN ${disablesNewModels} THEN params.policy_catalog ELSE params.catalog END)`;

  /**
   * `computeModelAllowList` in SQL. Deny list entries are normalized like `normalizeModelId`, and
   * `COLLATE "C"` sorts these ASCII ids in the same order as `toSorted()`. Without a deny list the
   * presorted catalog is the result, which keeps the pass cheap for most organizations.
   */
  const target = sql`(CASE
    WHEN jsonb_typeof(${modelDenyList}) IS DISTINCT FROM 'array' THEN ${baseCatalog}
    WHEN jsonb_array_length(${modelDenyList}) = 0 THEN ${baseCatalog}
    ELSE coalesce((
      SELECT jsonb_agg(catalog_model.id ORDER BY catalog_model.id COLLATE "C")
      FROM jsonb_array_elements_text(${baseCatalog}) AS catalog_model(id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(${modelDenyList}) AS denied_model(id)
        WHERE split_part(denied_model.id, ':', 1) = catalog_model.id
      )
    ), '[]'::jsonb)
  END)`;

  return {
    /**
     * Enterprise organizations the pass owns: every one without `disable_new_models`, and the ones
     * with the policy whose list is not initialized. The sync's catalog change maintains marked
     * lists of organizations with the policy.
     */
    owned: sql`(
      ${organizations.plan} = 'enterprise'
      AND ${organizations.deleted_at} IS NULL
      AND (NOT ${disablesNewModels} OR NOT ${hasMarkedModelAllowList})
    )`,
    needsWrite: sql`(
      NOT ${hasMarkedModelAllowList} OR ${storedModelAllowList} IS DISTINCT FROM ${target}
    )`,
    target,
  };
}

export type ReconcileModelAllowListsResult = {
  updatedCount: number;
  /**
   * `budget_exhausted`, `superseded` and `lock_timeout` (a batch waited too long for a row lock)
   * leave the remaining organizations to a later cycle.
   */
  status: 'complete' | 'budget_exhausted' | 'superseded' | 'lock_timeout';
};

/**
 * Sets `model_allow_list` to the catalog minus the deny list, with its marker, for every
 * organization the pass owns whose stored list or marker differs: every enterprise organization
 * without `disable_new_models`, and the ones with the policy whose list is unmarked. For the
 * latter the catalog leaves out `newModelIds`, the models new to it this cycle (see the header).
 * The provider sync runs it every cycle after it applied its catalog change, so the deny list
 * already holds the models the cycle disabled.
 *
 * It works in batches of `batchSize` organizations ordered by id, each one `UPDATE` that computes
 * the list in SQL and only writes rows that still differ. Under READ COMMITTED, a row that changed
 * after the batch was selected is re-checked and recomputed from its committed settings, so a
 * concurrent `updateAllowLists` deny list change is kept, and a list another writer marked for an
 * organization with the policy is left alone. A batch writes nothing once a newer snapshot than
 * `snapshotId` is visible, and the pass then stops. A newer sync that publishes while a batch runs
 * can still have a few of its rows overwritten with this catalog; those are only organizations
 * without `disable_new_models`, and its own pass or the next one repairs them. It starts no new
 * batch after `deadline` (epoch milliseconds), but always runs the first one, so every cycle makes
 * progress; a batch waits at most `RECONCILE_LOCK_TIMEOUT` for row locks and runs at most
 * `RECONCILE_STATEMENT_TIMEOUT`, so that one batch stays well inside the time the sync leaves
 * after its cutoff. Whatever it does not reach is picked up by the next cycle.
 */
export async function reconcileModelAllowLists(params: {
  snapshotId: number;
  catalogModelIds: ReadonlySet<string>;
  newModelIds?: ReadonlySet<string>;
  deadline: number;
  batchSize?: number;
}): Promise<ReconcileModelAllowListsResult> {
  const { snapshotId, deadline, batchSize = MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE } = params;
  const catalog = [...params.catalogModelIds].toSorted();
  const newModelIds = params.newModelIds ?? new Set<string>();
  const policyCatalog = catalog.filter(modelId => !newModelIds.has(modelId));
  const paramsCte = sql`params AS (
    SELECT ${JSON.stringify(catalog)}::jsonb AS catalog,
      ${JSON.stringify(policyCatalog)}::jsonb AS policy_catalog
  )`;
  // Every `settings->` on a TOASTed value fetches and decompresses it again, so the scan over all
  // enterprise organizations reads it once through a lateral copy. The UPDATE re-checks its rows
  // against the committed settings column, so it has to read the column itself.
  const scan = reconcileSql(sql`detoasted.settings`);
  const update = reconcileSql(sql`${organizations.settings}`);

  let updatedCount = 0;
  let afterId: string | null = null;
  for (let batch = 0; ; batch++) {
    if (batch > 0 && Date.now() >= deadline) {
      return { updatedCount, status: 'budget_exhausted' };
    }
    const currentSnapshotId = await readCurrentSnapshotId(db);
    if (currentSnapshotId !== null && currentSnapshotId > snapshotId) {
      return { updatedCount, status: 'superseded' };
    }

    const { rows: candidates }: { rows: Array<{ id: string }> } = await db.execute(sql`
      WITH ${paramsCte}
      SELECT ${organizations.id} AS id
      FROM ${organizations}
      CROSS JOIN params
      CROSS JOIN LATERAL (
        SELECT ${organizations.settings} || '{}'::jsonb AS settings OFFSET 0
      ) AS detoasted
      WHERE ${scan.owned}
        AND ${scan.needsWrite}
        ${afterId === null ? sql`` : sql`AND ${organizations.id} > ${afterId}`}
      ORDER BY ${organizations.id}
      LIMIT ${batchSize}
    `);
    if (candidates.length === 0) return { updatedCount, status: 'complete' };
    afterId = candidates[candidates.length - 1].id;

    let updated: Array<{ id: string }>;
    try {
      updated = await db.transaction(async tx => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`));
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${RECONCILE_STATEMENT_TIMEOUT}'`));
        const { rows } = await tx.execute<{ id: string }>(sql`
      WITH ${paramsCte}
      UPDATE ${organizations}
      SET settings = ${organizations.settings} || jsonb_build_object(
            'model_allow_list', ${update.target},
            'model_allow_list_version', ${MODEL_ALLOW_LIST_VERSION}::int
          ),
          updated_at = now()
      FROM params
      WHERE ${inArray(
        organizations.id,
        candidates.map(candidate => candidate.id)
      )}
        AND ${update.owned}
        AND ${update.needsWrite}
        AND NOT EXISTS (SELECT 1 FROM ${modelsByProvider} WHERE ${modelsByProvider.id} > ${snapshotId})
      RETURNING ${organizations.id} AS id
    `);
        return rows;
      });
    } catch (err) {
      if (getPostgresErrorCode(err) === LOCK_NOT_AVAILABLE) {
        return { updatedCount, status: 'lock_timeout' };
      }
      throw err;
    }
    updatedCount += updated.length;
    if (candidates.length < batchSize) return { updatedCount, status: 'complete' };
  }
}
