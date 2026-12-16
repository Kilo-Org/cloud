import { desc, inArray, sql, type SQL } from 'drizzle-orm';
import { hasExplicitDenyAll } from '@kilocode/app-shared/organizations/model-access';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { readModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/*
 * Enterprise organizations that accept new models and have no denials omit `model_allow_list`.
 * They inherit the catalog without rewriting settings on every catalog change. A stored list is
 * authoritative, including [] (deny all). Until a legacy restricted row is initialized, the
 * gateway enforces its deny list. Provider and group restrictions apply independently.
 *
 * The list holds the sorted, normalized ids (`normalizeModelId`) of the models in the current
 * `models_by_provider` snapshot that the organization admits, counting only providers Kilo routes
 * to (the same index as `buildModelIdToProviderSlugsIndex` and `computeSnapshotDiff`). It is a
 * model-level list only: `provider_allow_list` stays a separate gate, so a model that only a
 * disallowed provider serves can still be on it. Models that bypass model policy, such as private
 * custom LLMs and direct BYOK models, are not in the snapshot and so not on it.
 *
 * `model_deny_list` records disabled models, including older entries outside the catalog that
 * keep a model disabled if it comes back. Older clients and uninitialized organizations still
 * use it. The forms, audit log and sync use that history to distinguish pending models from
 * explicit denials. The allow list alone determines the initialized model baseline.
 * A catalog model on neither list is one the organization has not seen yet, because the catalog
 * gained it after the last write. Every writer classifies such models in the same write
 * (`classifyModelAccessLists`), and that is the only place `disable_new_models` matters: without
 * the policy they are added to the allow list, with it they go on the deny list. A model the
 * admin disabled stays off in either case, because it is not on the allow list.
 *
 * Writers:
 * - `updateAllowLists` applies the changes the client made to the stored lists and classifies the
 *   rest (`modelAccessListsForUpdate`). It drops the list when restrictions are cleared.
 * - `updateNewModelsPolicy` pins the current catalog when an unrestricted organization starts
 *   disabling new models, so a failed sync cannot implicitly admit them.
 * - Each provider sync first applies its catalog change (`logAutoModelChangesForAllOrgs`): for an
 *   organization with the policy that gains models it audits as disabled, the same row-locked write
 *   records them on the deny list and drops removed models (`modelAccessListsAfterSync`).
 * - Then `reconcileModelAllowLists` reconciles active enterprise organizations in batches.
 *   Models that left the catalog are dropped from the allow list and the models the organization
 *   has not seen are classified. A missing list for a restricted organization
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

export function getCatalogModelIds(snapshot: NormalizedOpenRouterResponse): Set<string> {
  return new Set(buildModelIdToProviderSlugsIndex(snapshot).keys());
}

export function computeModelAllowList(
  catalogModelIds: Iterable<string>,
  modelDenyList: readonly string[] | undefined
): string[] {
  const denied = normalizedSet(modelDenyList);
  return [...new Set(catalogModelIds)].filter(modelId => !denied.has(modelId)).toSorted();
}

function normalizedSet(modelIds: readonly string[] | undefined): Set<string> {
  return new Set((modelIds ?? []).map(normalizeModelId));
}

/** Whether reconciliation targets the entire catalog. A stored list may still lag that target. */
export function canOmitModelAllowList(settings: OrganizationSettings): boolean {
  return (
    !settings.disable_new_models &&
    !settings.model_deny_list?.length &&
    settings.model_allow_list?.length !== 0
  );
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
  const eligible = computeModelAllowList(params.catalog, params.modelDenyList);
  const modelDenyList = [...(params.modelDenyList ?? [])];
  if (!params.disablesNewModels) return { modelAllowList: eligible, modelDenyList };

  const allowed = normalizedSet([...params.modelAllowList]);
  const modelAllowList: string[] = [];
  for (const id of eligible) {
    if (allowed.has(id)) modelAllowList.push(id);
    else modelDenyList.push(id);
  }
  return { modelAllowList, modelDenyList };
}

/**
 * The lists a provider sync writes for an organization, after the catalog moved from
 * `previousCatalog` to `currentCatalog` and the models it disables were added to `modelDenyList`:
 * models that left the catalog are dropped and the models the organization has not seen are
 * classified (`classifyModelAccessLists`). An uninitialized list starts from the current catalog,
 * or with `disable_new_models` from the models in both catalogs, so the models new this cycle
 * stay off. When a newer snapshot has already been published (`superseded`), the newer sync owns
 * the catalog change, so denied models are only removed and an uninitialized list is left alone
 * (`modelAllowList: undefined`).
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
  return classifyModelAccessLists({
    modelAllowList: modelAllowList ?? previousCatalog,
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
 * The deny list after `request`, for an organization without a snapshot to compute the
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
 *   disable any model but enable only a seen one. An empty replacement denies the whole catalog.
 * - `deny` disables the models it lists and enables the stored-denied models it no longer lists. A
 *   model the policy disabled after an older client loaded its form is therefore enabled by its
 *   save, as it was before the allow list was enforced.
 */
export function modelAccessListsForUpdate(params: {
  settings: OrganizationSettings;
  catalog: ReadonlySet<string>;
  request: ModelAccessRequest;
}): { modelAllowList: string[]; modelDenyList: string[] } {
  const { catalog, request } = params;
  // A deny-all baseline can predate the list of individual denials. A delta enabling one model
  // must not treat every other model as pending automatic admission.
  const settings =
    !params.settings.disable_new_models && hasExplicitDenyAll(params.settings)
      ? { ...params.settings, model_deny_list: [...catalog] }
      : params.settings;
  const storedDenyList = settings.model_deny_list ?? [];
  const current = readModelAllowList(settings) ?? computeModelAllowList(catalog, storedDenyList);
  // A full replacement can re-enable previously denied models, but only an explicit
  // change can enable an unseen model. Classification subtracts the resulting denials.
  const seen = [...current, ...storedDenyList];
  let modelDenyList: string[];
  if (request.kind === 'allow') {
    const requestedAllowed = normalizedSet(request.modelAllowList);
    modelDenyList = dedupeModelIds([
      ...storedDenyList.filter(modelId => !requestedAllowed.has(normalizeModelId(modelId))),
      ...current.filter(modelId => !requestedAllowed.has(modelId)).toSorted(),
      ...(requestedAllowed.size === 0 ? catalog : []),
    ]);
  } else {
    modelDenyList = modelDenyListForUpdateWithoutCatalog(settings, request) ?? [];
  }
  return classifyModelAccessLists({
    modelAllowList: request.kind === 'changes' ? [...seen, ...request.enable] : seen,
    modelDenyList,
    catalog,
    disablesNewModels: settings.disable_new_models === true,
  });
}

/** Normalized model ids without duplicates, in their first-seen order. */
function dedupeModelIds(modelIds: readonly string[]): string[] {
  return [...normalizedSet(modelIds)];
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
 * The number of organization rows one reconcile chunk locks and updates in one transaction. Each
 * chunk of a batch commits on its own, so a foreign-key check or usage update for an organization
 * in a later chunk is not held behind the rest of the batch. A chunk aborts a lock wait after two
 * seconds and runs each statement for at most three seconds, so it holds organization rows for less
 * than the 10-second `lock_timeout` of the session metadata writers. Those writers wait instead of
 * failing.
 */
export const MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE = 25;
const RECONCILE_LOCK_TIMEOUT = '2s';
const RECONCILE_STATEMENT_TIMEOUT = '3s';
const LOCK_NOT_AVAILABLE = '55P03';
const QUERY_CANCELED = '57014';

/**
 * `classifyModelAccessLists` in SQL: the reconcile conditions, target allow list and the deny list
 * entries to append over `settings`, an organization's settings, in a query whose `params` relation
 * has `catalog` (the catalog ids sorted by `toSorted()`) and `policy_catalog` (the same without the
 * models new to it this cycle). A missing list starts from the catalog, or with
 * `disable_new_models` from `policy_catalog`, as `modelAccessListsAfterSync` does.
 */
function reconcileSql(settings: SQL) {
  const modelDenyList = sql`${settings}->'model_deny_list'`;
  const storedModelAllowList = sql`${settings}->'model_allow_list'`;
  const disablesNewModels = sql`coalesce(${settings}->>'disable_new_models' = 'true', false)`;
  const modelDenyArray = sql`(CASE WHEN jsonb_typeof(${modelDenyList}) = 'array' THEN ${modelDenyList} ELSE '[]'::jsonb END)`;
  const onSourceList = sql`(CASE WHEN jsonb_typeof(${storedModelAllowList}) = 'array'
    THEN ${storedModelAllowList} ELSE params.policy_catalog END) @> jsonb_build_array(catalog_model.id)`;

  // Split the eligible catalog by membership in the source list. Normalize denials like
  // normalizeModelId; COLLATE "C" matches toSorted() for ASCII model ids.
  const eligibleWhere = (condition: SQL) => sql`coalesce((
    SELECT jsonb_agg(catalog_model.id ORDER BY catalog_model.id COLLATE "C")
    FROM jsonb_array_elements_text(params.catalog) AS catalog_model(id)
    WHERE (${condition}) AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${modelDenyArray}) AS denied_model(id)
      WHERE split_part(denied_model.id, ':', 1) = catalog_model.id
    )
  ), '[]'::jsonb)`;

  const unrestricted = sql`(NOT ${disablesNewModels} AND jsonb_array_length(${modelDenyArray}) = 0)`;
  const target = eligibleWhere(sql`NOT ${disablesNewModels} OR ${onSourceList}`);
  const unseenDenials = sql`(CASE WHEN ${disablesNewModels}
    THEN ${eligibleWhere(sql`NOT ${onSourceList}`)} ELSE '[]'::jsonb
  END)`;

  return {
    owned: sql`(
      ${organizations.plan} = 'enterprise'
      AND ${organizations.deleted_at} IS NULL
    )`,
    // Without denials or the new-model policy the reconciled target is the full catalog.
    // Clean up at most one batch per sync. Never treat an explicit empty list as unrestricted.
    needsWrite: (cleanup: boolean) => sql`(CASE WHEN ${unrestricted} THEN
      ${cleanup} AND jsonb_typeof(${storedModelAllowList}) = 'array' AND ${storedModelAllowList} <> '[]'::jsonb
      ELSE ${storedModelAllowList} IS DISTINCT FROM ${target}
        OR ${unseenDenials} <> '[]'::jsonb
    END)`,
    settingsUpdate: sql`CASE WHEN ${unrestricted} THEN ${settings} - 'model_allow_list'
      ELSE ${settings} || jsonb_build_object('model_allow_list', ${target})
        || (CASE WHEN ${unseenDenials} = '[]'::jsonb THEN '{}'::jsonb
        ELSE jsonb_build_object('model_deny_list', ${modelDenyArray} || ${unseenDenials}) END)
    END`,
  };
}

export type ReconcileModelAllowListsResult = {
  updatedCount: number;
  /**
   * `budget_exhausted`, `superseded`, `lock_timeout` and `statement_timeout` leave the remaining
   * organizations to a later cycle.
   */
  status: 'complete' | 'budget_exhausted' | 'superseded' | 'lock_timeout' | 'statement_timeout';
};

/**
 * Brings `model_allow_list` in line for every non-deleted enterprise
 * organization whose stored list differs (see the header for the rules): models that
 * left the catalog are dropped, and the catalog models the organization has not seen are added to
 * the allow list, or with `disable_new_models` appended to the deny list. An organization with the
 * policy whose list is missing starts from the catalog without `newModelIds`, the models new to
 * it this cycle. The provider sync runs it every cycle after it applied its catalog change, so the
 * deny list already holds the models the cycle disabled with an audit row.
 *
 * It selects candidates in batches of `batchSize` organizations ordered by id, then writes each
 * batch in chunks of at most `MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE` organizations, one
 * transaction per chunk, each with an `UPDATE` that computes the lists in SQL and only writes rows
 * that still differ. Under READ COMMITTED, a row that changed after the chunk was selected is
 * re-checked and recomputed from its committed settings, so a concurrent `updateAllowLists` change
 * is kept. Each chunk holds the snapshot publication lock shared (`lockSnapshotPublication`),
 * checks for a newer snapshot than `snapshotId` before locking any organization row, and stops the
 * pass if one is visible. It starts no new batch or chunk after `deadline` (epoch milliseconds),
 * but always runs the first chunk, so every cycle makes progress. A chunk waits at most
 * `RECONCILE_LOCK_TIMEOUT` for row locks and runs each statement for at most
 * `RECONCILE_STATEMENT_TIMEOUT`, so it holds organization rows for less than the session writers'
 * lock timeout. Each chunk timeout logs a structured event naming the timeout; the pass reports
 * the first timeout status. Whatever it does not reach, including a chunk that timed out, is
 * picked up by the next cycle.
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

    const cleanup = batch === 0;
    const { rows: candidates }: { rows: Array<{ id: string }> } = await db.execute(sql`
      WITH ${paramsCte}
      SELECT ${organizations.id} AS id
      FROM ${organizations}
      CROSS JOIN params
      CROSS JOIN LATERAL (
        SELECT ${organizations.settings} || '{}'::jsonb AS settings OFFSET 0
      ) AS detoasted
      WHERE ${scan.owned}
        AND ${scan.needsWrite(cleanup)}
        ${afterId === null ? sql`` : sql`AND ${organizations.id} > ${afterId}`}
      ORDER BY ${organizations.id}
      LIMIT ${batchSize}
    `);
    if (candidates.length === 0) return { updatedCount, status: 'complete' };
    afterId = candidates[candidates.length - 1].id;

    const candidateIds = candidates.map(candidate => candidate.id);
    let timeoutStatus: 'lock_timeout' | 'statement_timeout' | null = null;
    for (
      let offset = 0;
      offset < candidateIds.length;
      offset += MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE
    ) {
      if ((batch > 0 || offset > 0) && Date.now() >= deadline) {
        return { updatedCount, status: 'budget_exhausted' };
      }
      const chunkIds = candidateIds.slice(
        offset,
        offset + MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE
      );
      try {
        const result = await updateModelAllowListChunk({
          chunkIds,
          paramsCte,
          update,
          cleanup,
          snapshotId,
        });
        if (result.superseded) return { updatedCount, status: 'superseded' };
        updatedCount += result.updated;
      } catch (err) {
        const timeout = reconcileTimeoutStatus(getPostgresErrorCode(err));
        if (timeout === null) throw err;
        console.warn(
          JSON.stringify({
            event: 'model_allow_list_reconcile_chunk_timeout',
            timeout,
            organizations: chunkIds.length,
          })
        );
        timeoutStatus ??= timeout;
        continue;
      }
    }
    if (timeoutStatus !== null) return { updatedCount, status: timeoutStatus };
    if (candidates.length < batchSize) return { updatedCount, status: 'complete' };
  }
}

function reconcileTimeoutStatus(code: string | null): 'lock_timeout' | 'statement_timeout' | null {
  if (code === LOCK_NOT_AVAILABLE) return 'lock_timeout';
  if (code === QUERY_CANCELED) return 'statement_timeout';
  return null;
}

async function updateModelAllowListChunk(params: {
  chunkIds: string[];
  paramsCte: SQL;
  update: ReturnType<typeof reconcileSql>;
  cleanup: boolean;
  snapshotId: number;
}): Promise<{ updated: number; superseded: boolean }> {
  const { chunkIds, paramsCte, update, cleanup, snapshotId } = params;
  return db.transaction(async tx => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`));
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${RECONCILE_STATEMENT_TIMEOUT}'`));
    // No snapshot can be published while the chunk holds the shared publication lock. Check for
    // one that published before this chunk took the lock before taking any organization row locks:
    // an UPDATE with the stale snapshot writes nothing, and locking organization rows for it
    // would hold session writers behind this pass.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock_shared(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`
    );
    const { rows: newerSnapshots } = await tx.execute<{ id: number }>(sql`
      SELECT ${modelsByProvider.id} AS id
      FROM ${modelsByProvider}
      WHERE ${modelsByProvider.id} > ${snapshotId}
      LIMIT 1
    `);
    if (newerSnapshots.length > 0) return { updated: 0, superseded: true };

    // Take the chunk's row locks in organization UUID order before the UPDATE writes. The
    // gateway profile publisher and directory disconnect lock the same rows in this order, and
    // an UPDATE acquiring them in plan order could hold a higher id while waiting for a lower
    // one and deadlock with either. The UPDATE below then only touches rows already held.
    await tx.execute(sql`
      SELECT ${organizations.id}
      FROM ${organizations}
      WHERE ${inArray(organizations.id, chunkIds)}
      ORDER BY ${organizations.id}
      FOR UPDATE
    `);
    const { rows } = await tx.execute<{ id: string }>(sql`
      WITH ${paramsCte}
      UPDATE ${organizations}
      SET settings = ${update.settingsUpdate},
          updated_at = now()
      FROM params
      WHERE ${inArray(organizations.id, chunkIds)}
        AND ${update.owned}
        AND ${update.needsWrite(cleanup)}
        AND NOT EXISTS (SELECT 1 FROM ${modelsByProvider} WHERE ${modelsByProvider.id} > ${snapshotId})
      RETURNING ${organizations.id} AS id
    `);
    return { updated: rows.length, superseded: false };
  });
}
