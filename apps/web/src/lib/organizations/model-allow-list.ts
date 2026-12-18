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
 * Enterprise organizations that accept new models inherit the catalog minus `model_deny_list`.
 * They do not need a copy of the catalog in settings. A stored `model_allow_list` is authoritative,
 * including [] (deny all). Provider and group restrictions apply independently.
 *
 * With `disable_new_models`, pin approved ids, not a copy of the denied complement. A model
 * can disappear from one snapshot and return in the next. Keep its approval: the gateway
 * independently checks availability. Remember disappeared denials so switching back to
 * inheritance during that gap cannot grant access. Only the allow list decides pinned access.
 *
 * Sync audits availability changes, initializes missing legacy pins and retires redundant
 * catalog copies. A new model needs no settings write in either mode.
 */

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

/** A pinned list determines every current decision. Only off-catalog denials need storage. */
export function pinnedModelLists(
  catalog: ReadonlySet<string>,
  approvals: Iterable<string>,
  denials: Iterable<string>
) {
  const allowed = normalizedSet([...approvals]);
  const history = [...normalizedSet([...denials])].filter(
    id => !catalog.has(id) && !allowed.has(id)
  );
  return { modelAllowList: [...allowed].toSorted(), modelDenyList: history };
}

export function settingsWithModelLists(
  settings: OrganizationSettings,
  lists: { modelAllowList: string[]; modelDenyList: string[] }
): OrganizationSettings {
  const next: OrganizationSettings = {
    ...settings,
    model_allow_list: lists.modelAllowList,
    model_deny_list: lists.modelDenyList,
  };
  if (!settings.disable_new_models && lists.modelAllowList.length) delete next.model_allow_list;
  if (settings.disable_new_models && !lists.modelDenyList.length) delete next.model_deny_list;
  return next;
}

/** Reconstruct the complement once, when the admin resumes automatic admission. */
export function inheritedModelSettings(
  settings: OrganizationSettings,
  catalog: ReadonlySet<string>,
  approvals: readonly string[]
): OrganizationSettings {
  const allowed = normalizedSet(approvals);
  const denied = normalizedSet(settings.model_deny_list);
  for (const id of catalog) denied.add(id);
  const next: OrganizationSettings = {
    ...settings,
    model_deny_list: [...denied.difference(allowed)].toSorted(),
  };
  delete next.model_allow_list;
  if (!next.model_deny_list?.length) delete next.model_deny_list;
  return next;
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

/** Apply deltas to the locked row; never infer approvals from the absence of a denial. */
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
  if (settings.disable_new_models) {
    const allowed = normalizedSet(current);
    const history = normalizedSet(storedDenyList);
    if (request.kind === 'changes') {
      for (const id of normalizedSet(request.enable)) {
        if (catalog.has(id)) allowed.add(id);
      }
      for (const id of normalizedSet(request.disable)) {
        allowed.delete(id);
        history.add(id);
      }
    } else if (request.kind === 'allow') {
      // A full replacement explicitly names approvals, but cannot pre-approve unknown ids.
      const requested = normalizedSet(request.modelAllowList);
      for (const id of allowed) {
        if (!requested.has(id)) {
          allowed.delete(id);
          history.add(id);
        }
      }
      for (const id of requested) if (catalog.has(id)) allowed.add(id);
    } else {
      // Older clients only know recorded denials. Omitting a model the client never saw
      // must not approve it, even if a new snapshot was published while the form was open.
      const denied = normalizedSet(request.modelDenyList);
      for (const id of history) if (catalog.has(id) && !denied.has(id)) allowed.add(id);
      for (const id of denied) {
        allowed.delete(id);
        history.add(id);
      }
    }
    return pinnedModelLists(catalog, allowed, history);
  }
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
  return { modelAllowList: computeModelAllowList(catalog, modelDenyList), modelDenyList };
}

/** Normalized model ids without duplicates, in their first-seen order. */
function dedupeModelIds(modelIds: readonly string[]): string[] {
  return [...normalizedSet(modelIds)];
}

async function readCurrentSnapshotId(): Promise<number | null> {
  const [row] = await db
    .select({ id: modelsByProvider.id })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row?.id ?? null;
}

/** Read before taking the organization row lock. Publication cannot change the snapshot or
 * archive a denial between this read and the policy edit. */
export async function readModelCatalogForEdit(
  tx: DrizzleTransaction
): Promise<ReadonlySet<string> | null> {
  await lockModelCatalogForEdit(tx);
  const [row] = await tx
    .select({ data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row ? getCatalogModelIds(row.data) : null;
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

/** Take before locking an organization so a policy edit sees both the catalog and its history. */
async function lockModelCatalogForEdit(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`
  );
}

/** Catalog ids are normalized. Normalize stored variants too, and match JS toSorted() for ASCII ids. */
function catalogExcept(catalog: SQL, excluded: SQL) {
  return sql`coalesce((
    SELECT jsonb_agg(model.id ORDER BY model.id COLLATE "C")
    FROM jsonb_array_elements_text(${catalog}) AS model(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${excluded}) AS known(id)
      WHERE split_part(known.id, ':', 1) = model.id
    )
  ), '[]'::jsonb)`;
}

/**
 * Once a model disappears we can no longer derive its denial from catalog minus approvals.
 * Remember it before publishing the gap. A returning id needs no write; the next admin edit
 * compacts the history. A legacy org without a pin must freeze its previous access before a
 * new model goes live, even if the later cleanup runs out of time.
 */
export async function preservePinnedModelAccess(
  tx: DrizzleTransaction,
  previous: ReadonlySet<string>,
  current: ReadonlySet<string>
): Promise<void> {
  const removed = previous.difference(current);
  if (!removed.size && previous.size === current.size) return;
  const missingPin = sql`jsonb_typeof(org.settings->'model_allow_list') IS DISTINCT FROM 'array'`;
  const denials = sql`CASE WHEN jsonb_typeof(org.settings->'model_deny_list') = 'array'
    THEN org.settings->'model_deny_list' ELSE '[]'::jsonb END`;
  const baseline = catalogExcept(sql`${JSON.stringify([...previous])}::jsonb`, denials);
  const forgotten = catalogExcept(
    sql`${JSON.stringify([...removed])}::jsonb`,
    sql`(org.settings->'model_allow_list') || (${denials})`
  );
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`));
  await tx.execute(sql`
    WITH history AS MATERIALIZED (
      SELECT org.id, CASE WHEN ${missingPin} THEN jsonb_build_object('model_allow_list', ${baseline})
        ELSE jsonb_build_object('model_deny_list', (${denials}) || ${forgotten}) END AS patch
      FROM organizations AS org
      WHERE org.plan = 'enterprise' AND org.deleted_at IS NULL
        AND org.settings->>'disable_new_models' = 'true'
        AND (${missingPin} OR ${forgotten} <> '[]'::jsonb)
      ORDER BY org.id FOR NO KEY UPDATE OF org
    )
    UPDATE organizations AS org
    SET settings = org.settings || history.patch, updated_at = now()
    FROM history WHERE org.id = history.id
  `);
}

// Spread cleanup of already-current catalog copies over syncs.
export const MODEL_ALLOW_LIST_RECONCILE_BATCH_SIZE = 100;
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

/** Initialize missing pins from the previous baseline; never regenerate an existing pin. */
function reconcileSql(settings: SQL) {
  const modelDenyList = sql`${settings}->'model_deny_list'`;
  const storedModelAllowList = sql`${settings}->'model_allow_list'`;
  const disablesNewModels = sql`coalesce(${settings}->>'disable_new_models' = 'true', false)`;
  const modelDenyArray = sql`(CASE WHEN jsonb_typeof(${modelDenyList}) = 'array' THEN ${modelDenyList} ELSE '[]'::jsonb END)`;
  const inherited = catalogExcept(sql`params.catalog`, modelDenyArray);

  return {
    owned: sql`(
      ${organizations.plan} = 'enterprise'
      AND ${organizations.deleted_at} IS NULL
    )`,
    // Only pace cleanup of current copies. Stale lists must catch up with the changes this
    // sync audited. An empty list without individual denials is explicit deny-all.
    needsWrite: (cleanup: boolean) => sql`(CASE WHEN ${disablesNewModels} THEN
      jsonb_typeof(${storedModelAllowList}) IS DISTINCT FROM 'array'
      WHEN ${storedModelAllowList} = '[]'::jsonb THEN
        jsonb_array_length(${modelDenyArray}) > 0 AND ${inherited} <> '[]'::jsonb
      WHEN jsonb_typeof(${storedModelAllowList}) = 'array' THEN
        ${cleanup} OR ${storedModelAllowList} IS DISTINCT FROM ${inherited}
      ELSE false
    END)`,
    settingsUpdate: sql`CASE WHEN NOT ${disablesNewModels} THEN ${settings} - 'model_allow_list'
      ELSE ${settings} || jsonb_build_object('model_allow_list', ${catalogExcept(sql`params.policy_catalog`, modelDenyArray)})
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
 * Retires redundant catalog copies and initializes missing pinned lists for non-deleted enterprise
 * organizations. A missing pin excludes the models new this cycle.
 *
 * It selects repairs first, then optional cleanup, ordered by id within each group. It writes each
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
    const currentSnapshotId = await readCurrentSnapshotId();
    if (currentSnapshotId !== null && currentSnapshotId > snapshotId) {
      return { updatedCount, status: 'superseded' };
    }

    const includeCleanup = batch === 0;
    const { rows: candidates }: { rows: Array<{ id: string; repair: boolean }> } =
      await db.execute(sql`
      WITH ${paramsCte}
      SELECT ${organizations.id} AS id, ${includeCleanup ? scan.needsWrite(false) : sql`true`} AS repair
      FROM ${organizations}
      CROSS JOIN params
      CROSS JOIN LATERAL (
        SELECT ${organizations.settings} || '{}'::jsonb AS settings OFFSET 0
      ) AS detoasted
      WHERE ${scan.owned}
        AND ${scan.needsWrite(includeCleanup)}
        ${afterId === null ? sql`` : sql`AND ${organizations.id} > ${afterId}`}
      ORDER BY repair DESC, ${organizations.id}
      LIMIT ${batchSize}
    `);
    if (candidates.length === 0) return { updatedCount, status: 'complete' };
    // Never share a transaction with optional cleanup: a locked copy must not roll back
    // a repair, even when the deadline leaves us only one chunk.
    const repairCount = candidates.filter(candidate => candidate.repair).length;
    const candidateIds = candidates.map(candidate => candidate.id);
    let timeoutStatus: 'lock_timeout' | 'statement_timeout' | null = null;
    for (let offset = 0; offset < candidateIds.length;) {
      if ((batch > 0 || offset > 0) && Date.now() >= deadline) {
        return { updatedCount, status: 'budget_exhausted' };
      }
      const cleanup = offset >= repairCount;
      const end = Math.min(
        offset + MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
        cleanup ? candidateIds.length : repairCount
      );
      const chunkIds = candidateIds.slice(offset, end);
      offset = end;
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
    // Seeing even one cleanup row means there are no further repairs to page through.
    if (repairCount < batchSize) return { updatedCount, status: 'complete' };
    afterId = candidates[candidates.length - 1].id;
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
    await lockModelCatalogForEdit(tx);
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
