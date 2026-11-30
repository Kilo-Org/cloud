import { desc, inArray, sql, type SQL } from 'drizzle-orm';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  MODEL_ALLOW_LIST_VERSION,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/*
 * An enterprise organization's model access is enforced from `model_allow_list`
 * (`getEnforcedModelAllowList` in `@kilocode/web-shared/lib/organizations/organization-model-allow-list`),
 * so a model new to the catalog stays disabled until a writer adds it: a missed or failed provider
 * sync fails closed. An organization whose list is not initialized falls back to its deny list.
 *
 * The list holds the sorted, normalized ids (`normalizeModelId`) of the models in the current
 * `models_by_provider` snapshot that the organization admits, counting only providers Kilo routes
 * to (the same index as `buildModelIdToProviderSlugsIndex` and `computeSnapshotDiff`). It is a
 * model-level list only: `provider_allow_list` stays a separate gate, so a model that only a
 * disallowed provider serves can still be on it. Models that bypass model policy, such as private
 * custom LLMs and direct BYOK models, are not in the snapshot and so not on it. It is trusted only
 * when `model_allow_list_version` is set (`readModelAllowList`), and every writer sets the marker in
 * the same write as the list (`withModelAllowList`).
 *
 * Which list holds the admin's intent depends on `disable_new_models`, and the other one is
 * derived from it and the catalog:
 * - Without the policy, `model_deny_list` holds the models the admin disabled, and the allow list
 *   is the catalog minus it. New catalog models are therefore added, and a model the admin disabled
 *   stays off because it stays on the deny list.
 * - With the policy, the allow list holds the models the organization may use, and new catalog
 *   models are never added to it. `model_deny_list` mirrors it for the admin-facing readers (the
 *   web and mobile forms, audit diffs and older clients): every catalog model not on the allow
 *   list is appended to it (`policyModelAccessLists`). Enforcement does not depend on the mirror,
 *   and neither does `updateAllowLists`, which enables only models the organization has already
 *   seen classified, so a mirror write that is missed only delays what admins see; the next
 *   reconcile repairs it.
 * Enforcement also refuses a model on the deny list, and writers keep the two lists disjoint.
 *
 * Writers:
 * - `updateAllowLists` takes the allow list, the deny list or both from the client and derives the
 *   other one (`modelAccessListsForUpdate`). It clears the list with its marker when there is no
 *   snapshot yet.
 * - `updateNewModelsPolicy` recomputes the list as the catalog minus the deny list when the policy
 *   is turned on, and completes the mirror when it is turned off, so that the deny list, which is
 *   authoritative again, keeps every model the allow list left out disabled.
 * - Each provider sync first applies its catalog change (`logAutoModelChangesForAllOrgs`): for an
 *   organization with the policy that gains models it audits as disabled, the same row-locked write
 *   records them on the deny list and updates both lists (`modelAccessListsAfterSync`).
 * - Then it reconciles every enterprise organization in batched, set-based updates
 *   (`reconcileModelAllowLists`) with the same rules: without the policy the list becomes the
 *   catalog minus the deny list; with it the list keeps only catalog models that are not denied,
 *   and the mirror is completed. An organization with the policy whose list is still unmarked is
 *   initialized from the catalog without the models new to it this cycle, minus its deny list, so
 *   a model the cycle should have disabled stays off.
 *   The pass runs every cycle, whether or not the catalog changed: when every list is current it
 *   is a snapshot id read and one read query that write nothing, and running it every cycle also
 *   finishes a backlog an earlier cycle left and repairs lists and mirrors that failed or unlocked
 *   writes left behind, without state kept between cycles. It has a time budget
 *   (`MODEL_ALLOW_LIST_RECONCILE_BUDGET_MS`, well under the cron's limit) and leaves what it does
 *   not reach to the next cycle.
 */

type Executor = typeof db | DrizzleTransaction;

export type ModelCatalog = { snapshotId: number; modelIds: ReadonlySet<string> };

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

function normalizedSet(modelIds: readonly string[] | undefined): Set<string> {
  return new Set((modelIds ?? []).map(normalizeModelId));
}

/**
 * The lists of an organization with `disable_new_models`, where `modelAllowList` is authoritative:
 * the allow list keeps only catalog models that are not denied, and every catalog model it leaves
 * out that is not denied yet is appended to the deny list, sorted, so the deny list mirrors what
 * is enforced. Existing deny entries are kept as they are.
 */
export function policyModelAccessLists(params: {
  modelAllowList: Iterable<string>;
  modelDenyList: readonly string[] | undefined;
  catalog: ReadonlySet<string>;
}): { modelAllowList: string[]; modelDenyList: string[] } {
  const { catalog } = params;
  const modelDenyList = params.modelDenyList ?? [];
  const denied = normalizedSet(modelDenyList);
  const allowed = new Set(
    [...params.modelAllowList]
      .map(normalizeModelId)
      .filter(modelId => catalog.has(modelId) && !denied.has(modelId))
  );
  const mirrored = [...catalog]
    .filter(modelId => !allowed.has(modelId) && !denied.has(modelId))
    .toSorted();
  return {
    modelAllowList: [...allowed].toSorted(),
    modelDenyList: mirrored.length > 0 ? [...modelDenyList, ...mirrored] : [...modelDenyList],
  };
}

/**
 * The lists a provider sync writes for an organization, after the catalog moved from
 * `previousCatalog` to `currentCatalog` and the models it disables were added to `modelDenyList`:
 * - Without `disable_new_models` the allow list is recomputed from the current catalog and deny
 *   list, which also repairs a list that missed an earlier sync.
 * - With the policy, models new to the catalog are never added, models that left it are dropped,
 *   and the deny list mirrors the result (`policyModelAccessLists`). An uninitialized list starts
 *   from the models in both catalogs, so the models new this cycle stay off.
 * - When a newer snapshot has already been published (`superseded`), the newer sync owns the
 *   catalog change, so denied models are only removed and an uninitialized list is left alone
 *   (`modelAllowList: undefined`).
 * `modelAllowList` is the trusted list (`readModelAllowList`), so an unmarked list counts as
 * uninitialized. The deny list is returned unchanged except for the policy's mirror.
 */
export function modelAccessListsAfterSync(params: {
  modelAllowList: readonly string[] | undefined;
  modelDenyList: readonly string[] | undefined;
  disablesNewModels: boolean;
  superseded: boolean;
  previousCatalog: ReadonlySet<string>;
  currentCatalog: ReadonlySet<string>;
}): { modelAllowList: string[] | undefined; modelDenyList: readonly string[] | undefined } {
  const { modelAllowList, modelDenyList, disablesNewModels, previousCatalog, currentCatalog } =
    params;
  if (params.superseded) {
    const denied = normalizedSet(modelDenyList);
    return {
      modelAllowList: modelAllowList?.filter(modelId => !denied.has(normalizeModelId(modelId))),
      modelDenyList,
    };
  }
  if (!disablesNewModels) {
    return { modelAllowList: computeModelAllowList(currentCatalog, modelDenyList), modelDenyList };
  }
  return policyModelAccessLists({
    modelAllowList:
      modelAllowList ?? [...currentCatalog].filter(modelId => previousCatalog.has(modelId)),
    modelDenyList,
    catalog: currentCatalog,
  });
}

/**
 * The lists `updateAllowLists` writes for an organization from what the client sent, at least one
 * of `modelAllowList` and `modelDenyList`. The current web and mobile clients send both: the models
 * their form shows split into enabled and disabled ones. Older mobile clients send only the deny
 * list.
 * - Without `disable_new_models` the deny list is authoritative and the allow list is the catalog
 *   minus it. A client that sends only an allow list disables every catalog model that is not on
 *   it; deny entries outside the catalog that it does not allow are kept.
 * - With the policy, the allow list is authoritative and the deny list mirrors it
 *   (`policyModelAccessLists`). A client can only enable a model the organization has already
 *   classified, that is one on the stored allow or deny list: a catalog model on neither, such as
 *   one new since the client loaded its form whose mirror entry has not been written yet, stays
 *   disabled whatever the client sends. A deny list sent alone keeps the current list and enables
 *   the models it no longer denies compared with the stored deny list; a model the policy disabled
 *   after such a client loaded its form is therefore enabled by its save, as it was before the
 *   allow list was enforced.
 * An uninitialized allow list counts as the catalog minus the stored deny list, which is what the
 * fallback enforces.
 */
export function modelAccessListsForUpdate(params: {
  settings: OrganizationSettings;
  catalog: ReadonlySet<string>;
  modelAllowList: readonly string[] | undefined;
  modelDenyList: readonly string[] | undefined;
}): { modelAllowList: string[]; modelDenyList: string[] } {
  const { settings, catalog } = params;
  const requestedDenyList =
    params.modelDenyList === undefined ? undefined : dedupeModelIds(params.modelDenyList);
  const requestedAllowed =
    params.modelAllowList === undefined ? undefined : normalizedSet(params.modelAllowList);
  const storedDenyList = settings.model_deny_list ?? [];

  if (settings.disable_new_models !== true) {
    const modelDenyList =
      requestedDenyList ??
      dedupeModelIds([
        ...storedDenyList.filter(modelId => {
          const normalized = normalizeModelId(modelId);
          return !catalog.has(normalized) && !requestedAllowed?.has(normalized);
        }),
        ...[...catalog].filter(modelId => !requestedAllowed?.has(modelId)).toSorted(),
      ]);
    return { modelAllowList: computeModelAllowList(catalog, modelDenyList), modelDenyList };
  }

  const current = new Set(
    readModelAllowList(settings) ?? computeModelAllowList(catalog, settings.model_deny_list)
  );
  const storedDenied = normalizedSet(storedDenyList);
  let allowed: string[];
  if (requestedAllowed === undefined) {
    const stillDenied = normalizedSet(requestedDenyList);
    allowed = [...current, ...[...storedDenied].filter(modelId => !stillDenied.has(modelId))];
  } else if (requestedDenyList === undefined) {
    allowed = [...requestedAllowed].filter(
      modelId => current.has(modelId) || storedDenied.has(modelId)
    );
  } else {
    allowed = [...current, ...[...requestedAllowed].filter(modelId => storedDenied.has(modelId))];
  }
  const modelDenyList =
    requestedDenyList ??
    storedDenyList.filter(modelId => !requestedAllowed?.has(normalizeModelId(modelId)));
  return policyModelAccessLists({ modelAllowList: allowed, modelDenyList, catalog });
}

/** Normalized model ids without duplicates, in their first-seen order. */
export function dedupeModelIds(modelIds: readonly string[]): string[] {
  return [...new Set(modelIds.map(normalizeModelId))];
}

export function modelIdListsEqual(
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
 * The reconcile conditions, target list and deny list mirror over `settings`, an organization's
 * settings, in a query whose `params` relation has `catalog` (the catalog ids sorted by
 * `toSorted()`) and `policy_catalog` (the same without the models new to it this cycle).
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
  const keepsStoredModelAllowList = sql`(${disablesNewModels} AND ${hasMarkedModelAllowList})`;
  const modelDenyArray = sql`(CASE WHEN jsonb_typeof(${modelDenyList}) = 'array' THEN ${modelDenyList} ELSE '[]'::jsonb END)`;
  /** Deny list entries are normalized like `normalizeModelId`. */
  const isDenied = (modelId: SQL) => sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(${modelDenyArray}) AS denied_model(id)
    WHERE split_part(denied_model.id, ':', 1) = ${modelId}
  )`;

  /**
   * `computeModelAllowList` in SQL, or for a marked list of an organization with
   * `disable_new_models` the allow list of `policyModelAccessLists`. `COLLATE "C"` sorts these
   * ASCII ids in the same order as `toSorted()`. Without a deny list or the policy the presorted
   * catalog is the result, which keeps the pass cheap for most organizations.
   */
  const target = sql`(CASE
    WHEN NOT ${disablesNewModels} AND jsonb_array_length(${modelDenyArray}) = 0 THEN params.catalog
    ELSE coalesce((
      SELECT jsonb_agg(catalog_model.id ORDER BY catalog_model.id COLLATE "C")
      FROM jsonb_array_elements_text(
        CASE WHEN ${disablesNewModels} AND NOT ${hasMarkedModelAllowList}
          THEN params.policy_catalog ELSE params.catalog END
      ) AS catalog_model(id)
      WHERE NOT ${isDenied(sql`catalog_model.id`)}
        AND (
          NOT ${keepsStoredModelAllowList}
          OR ${storedModelAllowList} @> jsonb_build_array(catalog_model.id)
        )
    ), '[]'::jsonb)
  END)`;

  /**
   * For an organization with `disable_new_models`, the catalog models that neither the target
   * list nor the deny list holds, sorted, which `policyModelAccessLists` appends to the deny list.
   * A model is on the target list when it is not denied and its source list (the marked list, or
   * the catalog without this cycle's new models) holds it, so this does not evaluate `target`
   * once per catalog model.
   */
  const policySource = sql`(CASE WHEN ${hasMarkedModelAllowList}
    THEN ${storedModelAllowList} ELSE params.policy_catalog END)`;
  const mirroredDenials = sql`(CASE WHEN ${disablesNewModels} THEN coalesce((
    SELECT jsonb_agg(catalog_model.id ORDER BY catalog_model.id COLLATE "C")
    FROM jsonb_array_elements_text(params.catalog) AS catalog_model(id)
    WHERE NOT ${policySource} @> jsonb_build_array(catalog_model.id)
      AND NOT ${isDenied(sql`catalog_model.id`)}
  ), '[]'::jsonb) ELSE '[]'::jsonb END)`;

  return {
    owned: sql`(
      ${organizations.plan} = 'enterprise'
      AND ${organizations.deleted_at} IS NULL
    )`,
    needsWrite: sql`(
      NOT ${hasMarkedModelAllowList}
      OR ${storedModelAllowList} IS DISTINCT FROM ${target}
      OR ${mirroredDenials} <> '[]'::jsonb
    )`,
    settingsUpdate: sql`jsonb_build_object(
      'model_allow_list', ${target},
      'model_allow_list_version', ${MODEL_ALLOW_LIST_VERSION}::int
    ) || (CASE WHEN ${mirroredDenials} = '[]'::jsonb THEN '{}'::jsonb
      ELSE jsonb_build_object('model_deny_list', ${modelDenyArray} || ${mirroredDenials}) END)`,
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
 * Brings `model_allow_list`, with its marker, in line for every non-deleted enterprise
 * organization whose stored list or marker differs (see the header for the rules): without
 * `disable_new_models` it becomes the catalog minus the deny list; with the policy it keeps only
 * the catalog models that are not denied, and the catalog models it leaves out are appended to the
 * deny list. An organization with the policy whose list is unmarked starts from the catalog
 * without `newModelIds`, the models new to it this cycle. The provider sync runs it every cycle
 * after it applied its catalog change, so the deny list already holds the models the cycle
 * disabled with an audit row.
 *
 * It works in batches of `batchSize` organizations ordered by id, each one `UPDATE` that computes
 * the lists in SQL and only writes rows that still differ. Under READ COMMITTED, a row that changed
 * after the batch was selected is re-checked and recomputed from its committed settings, so a
 * concurrent `updateAllowLists` change is kept. A batch writes nothing once a newer snapshot than
 * `snapshotId` is visible, and the pass then stops. A newer sync that publishes while a batch runs
 * can still have a few of its rows written with this catalog. For organizations without the policy
 * that leaves the newer catalog's new models off their list, which fails closed until the newer
 * pass or the next one repairs it; with the policy it can only deny models the newer catalog
 * dropped. It starts no new batch after `deadline` (epoch milliseconds), but always runs the first
 * one, so every cycle makes progress; a batch waits at most `RECONCILE_LOCK_TIMEOUT` for row locks
 * and runs at most `RECONCILE_STATEMENT_TIMEOUT`, so that one batch stays well inside the time the
 * sync leaves after its cutoff. Whatever it does not reach is picked up by the next cycle.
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
      SET settings = ${organizations.settings} || ${update.settingsUpdate},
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
