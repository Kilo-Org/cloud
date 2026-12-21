import { desc, sql, type SQL } from 'drizzle-orm';
import { hasExplicitDenyAll } from '@kilocode/app-shared/organizations/model-access';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { modelsByProvider } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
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
 * Model-id changes are handled atomically at publication. An unchanged catalog needs no
 * organization settings scan. A new model needs no settings write in either steady state.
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
    if (request.kind === 'allow') {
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
      // Denial history can change while an older form is open. Only an explicit approval
      // can grant access; an old deny-only save can still revoke it.
      if (request.kind === 'changes') {
        for (const id of normalizedSet(request.enable)) if (catalog.has(id)) allowed.add(id);
      }
      const disabled = request.kind === 'deny' ? request.modelDenyList : request.disable;
      for (const id of normalizedSet(disabled)) {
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

/** Read before taking the organization row lock. Publication cannot change the snapshot or
 * archive a denial between this read and the policy edit. */
export async function readModelCatalogForEdit(
  tx: DrizzleTransaction
): Promise<ReadonlySet<string> | null> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`
  );
  const [row] = await tx
    .select({ data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row ? getCatalogModelIds(row.data) : null;
}

/**
 * Advisory lock key hashed from a stable identifier. The provider sync publishes each snapshot
 * under it exclusively, which also serializes overlapping syncs. Policy edits take the same
 * lock in shared mode before locking an organization.
 */
const SNAPSHOT_PUBLICATION_LOCK_KEY = 'sync-providers:snapshot';

/** Taken exclusively by the transaction that publishes a `models_by_provider` snapshot. */
export async function lockSnapshotPublication(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SNAPSHOT_PUBLICATION_LOCK_KEY}))`);
}

/** Catalog ids are normalized. Normalize stored variants too, and match JS toSorted() for ASCII ids. */
function catalogExcept(catalog: SQL, excluded: SQL) {
  return sql`coalesce((
    SELECT jsonb_agg(model.id ORDER BY model.id COLLATE "C")
    FROM (
      SELECT id FROM jsonb_array_elements_text(${catalog}) AS catalog_model(id)
      EXCEPT
      SELECT split_part(known.id, ':', 1)
      FROM jsonb_array_elements_text(${excluded}) AS known(id)
    ) AS model
  ), '[]'::jsonb)`;
}

/**
 * Once a model disappears we can no longer derive its denial from catalog minus approvals.
 * Remember it before publishing the gap. A returning id needs no write; the next admin edit
 * compacts the history. Freeze a missing pin against the previous catalog (or the first
 * snapshot on bootstrap). A restored or upgraded organization may still have an unpinned
 * catalog copy. Release that copy on the next catalog change, preserving explicit deny-all.
 */
export async function preserveModelAccessOnCatalogChange(
  tx: DrizzleTransaction,
  previous: ReadonlySet<string> | null,
  current: ReadonlySet<string>
): Promise<void> {
  const removed = previous?.difference(current) ?? new Set<string>();
  if (!removed.size && previous?.size === current.size) return;
  const pinned = sql`org.settings->>'disable_new_models' = 'true'`;
  const hasList = sql`jsonb_typeof(org.settings->'model_allow_list') IS NOT DISTINCT FROM 'array'`;
  const denials = sql`CASE WHEN jsonb_typeof(org.settings->'model_deny_list') = 'array'
    THEN org.settings->'model_deny_list' ELSE '[]'::jsonb END`;
  const baseline = catalogExcept(sql`params.previous_catalog`, denials);
  const forgotten = removed.size ? sql`forgotten_row.forgotten` : sql`'[]'::jsonb`;
  const forgottenJoin = removed.size
    ? sql`
      LEFT JOIN LATERAL (
        SELECT ${catalogExcept(
          sql`params.removed_catalog`,
          sql`(org.settings->'model_allow_list') || (${denials})`
        )} AS forgotten
        WHERE ${pinned} AND ${hasList}
      ) AS forgotten_row ON true`
    : sql``;
  const pinnedNeedsUpdate = removed.size
    ? sql`NOT ${hasList} OR ${forgotten} <> '[]'::jsonb`
    : sql`NOT ${hasList}`;
  const explicitDenyAllInherits = sql`jsonb_array_length(${denials}) > 0 AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(params.current_catalog) AS catalog_model(id)
    WHERE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(${denials}) AS known(id)
      WHERE split_part(known.id, ':', 1) = catalog_model.id
    )
  )`;
  const removedCatalogParam = removed.size
    ? sql`, ${JSON.stringify([...removed])}::jsonb AS removed_catalog`
    : sql``;
  await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
  await tx.execute(sql`
    WITH params AS MATERIALIZED (
      SELECT ${JSON.stringify([...(previous ?? current)])}::jsonb AS previous_catalog,
        ${JSON.stringify([...current])}::jsonb AS current_catalog${removedCatalogParam}
    ),
    changes AS MATERIALIZED (
      SELECT org.id, CASE WHEN ${pinned} THEN
        CASE WHEN ${hasList} THEN jsonb_set(org.settings, '{model_deny_list}', (${denials}) || ${forgotten})
          ELSE jsonb_set(org.settings, '{model_allow_list}', ${baseline}) END
        ELSE org.settings - 'model_allow_list' END AS settings
      FROM organizations AS org
      CROSS JOIN params${forgottenJoin}
      WHERE org.plan = 'enterprise' AND org.deleted_at IS NULL
        AND CASE WHEN ${pinned} THEN ${pinnedNeedsUpdate}
          WHEN org.settings->'model_allow_list' = '[]'::jsonb THEN ${explicitDenyAllInherits}
          ELSE ${hasList} END
      ORDER BY org.id FOR NO KEY UPDATE OF org
    )
    UPDATE organizations AS org
    SET settings = changes.settings, updated_at = now()
    FROM changes WHERE org.id = changes.id
  `);
}
