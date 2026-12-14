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
 * (`getEnforcedModelAllowList` in `@kilocode/web-shared/lib/organizations/organization-model-allow-list`).
 * The list is authoritative whatever `disable_new_models` says, so a model is usable only once a
 * writer adds it: a missed or failed provider sync leaves a new model disabled (fail closed). An
 * organization whose list is not initialized falls back to its deny list.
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
 * `model_deny_list` is obsolete and kept only as a derived compatibility field, to be removed once
 * older clients no longer send it and the "seen" record below has a replacement. It lists the catalog models the organization has seen and that
 * are not on the allow list, plus older entries outside the catalog, which keep a model disabled
 * if it comes back. It serves the admin-facing readers (the web and mobile forms, audit diffs and
 * older clients) and the fallback; enforcement does not read it once the allow list applies. A
 * catalog model on neither list is one the organization has not seen yet, because the catalog
 * gained it after the last write. Every writer classifies such models in the same write
 * (`classifyModelAccessLists`), and that is the only place `disable_new_models` matters: without
 * the policy they are added to the allow list, with it they go on the deny list. A model the
 * admin disabled stays off in either case, because it is not on the allow list.
 *
 * Writers:
 * - `updateAllowLists` applies the changes the client made to the stored lists and classifies the
 *   rest (`modelAccessListsForUpdate`). It clears the list with its marker when there is no
 *   snapshot yet.
 * - `updateNewModelsPolicy` only flips the policy: both policy states store the lists the same
 *   way, and the next writer classifies new models by the new value.
 * - Each provider sync first applies its catalog change (`logAutoModelChangesForAllOrgs`): for an
 *   organization with the policy that gains models it audits as disabled, the same row-locked write
 *   records them on the deny list and drops removed models (`modelAccessListsAfterSync`).
 * - Then `reconcileModelAllowLists` clears legacy arrays on Teams and deleted rows and reconciles
 *   active enterprise organizations in batches. Models that left the catalog are dropped from
 *   the allow list and the models the organization has not seen are classified. An unmarked list
 *   is initialized from the catalog minus the deny list; with the policy, the models new to the
 *   catalog this cycle are left out, so a model the cycle should have disabled stays off.
 *   The pass runs every cycle, whether or not the catalog changed: when every list is current it
 *   is a snapshot id read and one read query that write nothing, and running it every cycle also
 *   finishes a backlog an earlier cycle left and classifies models a failed write left unseen,
 *   without state kept between cycles. It has a time budget (`MODEL_ALLOW_LIST_RECONCILE_BUDGET_MS`,
 *   well under the cron's limit) and leaves what it does not reach to the next cycle.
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
 * The lists after classifying the catalog models the organization has not seen, those on neither
 * list: without `disable_new_models` they are added to the allow list, with it they are appended
 * to the deny list, sorted. The allow list keeps only catalog models that are not denied. Existing
 * deny entries are kept as they are.
 */
export function classifyModelAccessLists(params: {
  modelAllowList: Iterable<string>;
  modelDenyList: readonly string[] | undefined;
  catalog: ReadonlySet<string>;
  disablesNewModels: boolean;
}): { modelAllowList: string[]; modelDenyList: string[] } {
  const { catalog } = params;
  const modelDenyList = params.modelDenyList ?? [];
  const denied = normalizedSet(modelDenyList);
  const allowed = new Set(
    [...params.modelAllowList]
      .map(normalizeModelId)
      .filter(modelId => catalog.has(modelId) && !denied.has(modelId))
  );
  const unseen = [...catalog]
    .filter(modelId => !allowed.has(modelId) && !denied.has(modelId))
    .toSorted();
  if (!params.disablesNewModels) {
    return {
      modelAllowList: [...allowed, ...unseen].toSorted(),
      modelDenyList: [...modelDenyList],
    };
  }
  return {
    modelAllowList: [...allowed].toSorted(),
    modelDenyList: [...modelDenyList, ...unseen],
  };
}

/**
 * The lists a provider sync writes for an organization, after the catalog moved from
 * `previousCatalog` to `currentCatalog` and the models it disables were added to `modelDenyList`:
 * models that left the catalog are dropped and the models the organization has not seen are
 * classified (`classifyModelAccessLists`). An uninitialized list starts from the current catalog,
 * or with `disable_new_models` from the models in both catalogs, so the models new this cycle
 * stay off. When a newer snapshot has already been published (`superseded`), the newer sync owns
 * the catalog change, so denied models are only removed and an uninitialized list is left alone
 * (`modelAllowList: undefined`). `modelAllowList` is the trusted list (`readModelAllowList`), so an
 * unmarked list counts as uninitialized.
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
  const initialModelAllowList = disablesNewModels
    ? [...currentCatalog].filter(modelId => previousCatalog.has(modelId))
    : currentCatalog;
  return classifyModelAccessLists({
    modelAllowList: modelAllowList ?? initialModelAllowList,
    modelDenyList,
    catalog: currentCatalog,
    disablesNewModels,
  });
}

/**
 * A model access change `updateAllowLists` received:
 * - `changes`: the models an admin enabled and disabled in a form, compared with the lists it
 *   loaded. The web and mobile forms send this.
 * - `allow`: the complete allow list, for API callers.
 * - `deny`: a complete deny list, which older mobile builds send.
 */
export type ModelAccessRequest =
  | { kind: 'changes'; enable: readonly string[]; disable: readonly string[] }
  | { kind: 'allow'; modelAllowList: readonly string[] }
  | { kind: 'deny'; modelDenyList: readonly string[] };

/**
 * The obsolete deny list after `request`, for an organization without a snapshot to compute the
 * allow list from, or `undefined` when the request needs one.
 */
export function modelDenyListForUpdateWithoutCatalog(
  settings: OrganizationSettings,
  request: ModelAccessRequest
): string[] | undefined {
  if (request.kind === 'deny') return dedupeModelIds(request.modelDenyList);
  if (request.kind === 'allow') return undefined;
  const enabled = normalizedSet(request.enable);
  return dedupeModelIds([
    ...(settings.model_deny_list ?? []).filter(modelId => !enabled.has(normalizeModelId(modelId))),
    ...request.disable,
  ]);
}

/**
 * The lists `updateAllowLists` writes for an organization. Each request is applied to the stored
 * lists, and the models the organization has not seen, such as one new since an admin loaded a
 * form, are then classified by `disable_new_models` (`classifyModelAccessLists`), as the next sync
 * would. An uninitialized allow list counts as the catalog minus the stored deny list, which is
 * what the fallback enforces.
 * - `changes` enables and disables exactly the models it names; a model disabled in both wins.
 *   Every other model keeps its current state, so a form that was loaded before a sync or another
 *   admin changed the lists cannot undo those changes.
 * - `allow` is the complete list of enabled models among those the organization has seen; it can
 *   disable any model but enable only a seen one.
 * - `deny` disables the models it lists and enables the stored-denied models it no longer lists. A
 *   model the policy disabled after an older client loaded its form is therefore enabled by its
 *   save, as it was before the allow list was enforced.
 */
export function modelAccessListsForUpdate(params: {
  settings: OrganizationSettings;
  catalog: ReadonlySet<string>;
  request: ModelAccessRequest;
}): { modelAllowList: string[]; modelDenyList: string[] } {
  const { settings, catalog, request } = params;
  const storedDenyList = settings.model_deny_list ?? [];
  const storedDenied = normalizedSet(storedDenyList);
  const current = new Set(
    readModelAllowList(settings) ?? computeModelAllowList(catalog, storedDenyList)
  );

  let allowed: string[];
  let modelDenyList: string[];
  if (request.kind === 'changes') {
    const enabled = normalizedSet(request.enable);
    const disabled = normalizedSet(request.disable);
    allowed = [...current, ...enabled].filter(modelId => !disabled.has(modelId));
    modelDenyList = modelDenyListForUpdateWithoutCatalog(settings, request) ?? [];
  } else if (request.kind === 'allow') {
    const requestedAllowed = normalizedSet(request.modelAllowList);
    allowed = [...requestedAllowed].filter(
      modelId => current.has(modelId) || storedDenied.has(modelId)
    );
    modelDenyList = dedupeModelIds([
      ...storedDenyList.filter(modelId => !requestedAllowed.has(normalizeModelId(modelId))),
      ...[...current].filter(modelId => !requestedAllowed.has(modelId)).toSorted(),
    ]);
  } else {
    const stillDenied = normalizedSet(request.modelDenyList);
    allowed = [...current, ...[...storedDenied].filter(modelId => !stillDenied.has(modelId))];
    modelDenyList = dedupeModelIds(request.modelDenyList);
  }
  return classifyModelAccessLists({
    modelAllowList: allowed,
    modelDenyList,
    catalog,
    disablesNewModels: settings.disable_new_models === true,
  });
}

/** Normalized model ids without duplicates, in their first-seen order. */
function dedupeModelIds(modelIds: readonly string[]): string[] {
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

/**
 * Advisory lock key hashed from a stable identifier. The provider sync publishes each snapshot
 * under it exclusively, which also serializes overlapping syncs, and every reconcile batch holds it
 * shared while it writes.
 */
const SNAPSHOT_PUBLICATION_LOCK_KEY = 'sync-providers:snapshot';

/** Taken exclusively by the transaction that publishes a `models_by_provider` snapshot. */
export async function lockSnapshotPublication(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`);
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
 * `classifyModelAccessLists` in SQL: the reconcile conditions, target allow list and the deny list
 * entries to append over `settings`, an organization's settings, in a query whose `params` relation
 * has `catalog` (the catalog ids sorted by `toSorted()`) and `policy_catalog` (the same without the
 * models new to it this cycle). An unmarked list starts from the catalog, or with
 * `disable_new_models` from `policy_catalog`, as `modelAccessListsAfterSync` does.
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
   * The allow list. Without `disable_new_models` it keeps the catalog models on the stored list and
   * adds the ones the organization has not seen, so it is every catalog model that is not denied,
   * whatever the stored list holds; with the policy it keeps only the catalog models on its source
   * list (the stored one, or `policy_catalog` for an unmarked one) that are not denied. `COLLATE
   * "C"` sorts these ASCII ids in the same order as `toSorted()`. Without a deny list or the policy
   * the presorted catalog is the result, which keeps the pass cheap for most organizations.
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
   * list nor the deny list holds, sorted, which are appended to the deny list. A model is on the
   * target list when it is not denied and its source list holds it, so this does not evaluate
   * `target` once per catalog model. Without the policy such models go on the allow list instead.
   */
  const policySource = sql`(CASE WHEN ${hasMarkedModelAllowList}
    THEN ${storedModelAllowList} ELSE params.policy_catalog END)`;
  const unseenDenials = sql`(CASE WHEN ${disablesNewModels} THEN coalesce((
    SELECT jsonb_agg(catalog_model.id ORDER BY catalog_model.id COLLATE "C")
    FROM jsonb_array_elements_text(params.catalog) AS catalog_model(id)
    WHERE NOT ${policySource} @> jsonb_build_array(catalog_model.id)
      AND NOT ${isDenied(sql`catalog_model.id`)}
  ), '[]'::jsonb) ELSE '[]'::jsonb END)`;

  const activeEnterprise = sql`(${organizations.plan} = 'enterprise' AND ${organizations.deleted_at} IS NULL)`;
  return {
    owned: sql`(
      ${activeEnterprise}
      OR (jsonb_typeof(${storedModelAllowList}) = 'array' AND NOT ${hasMarkedModelAllowList})
    )`,
    needsWrite: sql`(
      NOT ${hasMarkedModelAllowList}
      OR ${storedModelAllowList} IS DISTINCT FROM ${target}
      OR ${unseenDenials} <> '[]'::jsonb
    )`,
    // Teams and deleted rows won't be reconciled again until upgrade or restore. Leave them
    // uninitialized so they don't start enforcing a stale snapshot when that happens.
    nextSettings: sql`CASE WHEN ${activeEnterprise} THEN
      ${settings} || jsonb_build_object(
        'model_allow_list', ${target},
        'model_allow_list_version', ${MODEL_ALLOW_LIST_VERSION}::int
      ) || (CASE WHEN ${unseenDenials} = '[]'::jsonb THEN '{}'::jsonb
        ELSE jsonb_build_object('model_deny_list', ${modelDenyArray} || ${unseenDenials}) END)
      ELSE ${settings} - 'model_allow_list'
    END`,
  };
}

export type ReconcileModelAllowListsResult = {
  updatedCount: number;
  /**
   * `budget_exhausted`, `superseded` and `lock_timeout` (a batch waited too long for a lock)
   * leave the remaining organizations to a later cycle.
   */
  status: 'complete' | 'budget_exhausted' | 'superseded' | 'lock_timeout';
};

/**
 * Clears unmarked arrays on inactive rows. For active enterprise organizations, models that
 * left the catalog are dropped, and the catalog models the organization has not seen are added to
 * the allow list, or with `disable_new_models` appended to the deny list. An organization with the
 * policy whose list is unmarked starts from the catalog without `newModelIds`, the models new to
 * it this cycle. The provider sync runs it every cycle after it applied its catalog change, so the
 * deny list already holds the models the cycle disabled with an audit row.
 *
 * It works in batches of `batchSize` organizations ordered by id, each one `UPDATE` that computes
 * the lists in SQL and only writes rows that still differ. Under READ COMMITTED, a row that changed
 * after the batch was selected is re-checked and recomputed from its committed settings, so a
 * concurrent `updateAllowLists` change is kept. A batch writes nothing once a newer snapshot than
 * `snapshotId` is visible, and the pass then stops. Each batch holds the snapshot publication lock
 * shared (`lockSnapshotPublication`), so a newer snapshot is either visible to its whole `UPDATE`,
 * which then writes nothing, or published only after it commits. It starts no new batch after `deadline` (epoch milliseconds), but always runs the first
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
    const candidateIds = candidates.map(candidate => candidate.id);
    try {
      updated = await db.transaction(async tx => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`));
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${RECONCILE_STATEMENT_TIMEOUT}'`));
        // No snapshot can be published while the batch writes, so the newer-snapshot check below
        // stays true until it commits. Without it, a batch whose statement started before a newer
        // snapshot committed could recompute a row a newer writer just updated against its older
        // catalog, and deny a model the newer catalog dropped, which would then stay denied.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock_shared(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`
        );
        // Take the batch's row locks in organization UUID order before the UPDATE writes. The
        // gateway profile publisher and directory disconnect lock the same rows in this order, and
        // an UPDATE acquiring them in plan order could hold a higher id while waiting for a lower
        // one and deadlock with either. The UPDATE below then only touches rows already held.
        await tx.execute(sql`
          SELECT ${organizations.id}
          FROM ${organizations}
          WHERE ${inArray(organizations.id, candidateIds)}
          ORDER BY ${organizations.id}
          FOR UPDATE
        `);
        const { rows } = await tx.execute<{ id: string }>(sql`
      WITH ${paramsCte}
      UPDATE ${organizations}
      SET settings = ${update.nextSettings},
          updated_at = now()
      FROM params
      WHERE ${inArray(organizations.id, candidateIds)}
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
