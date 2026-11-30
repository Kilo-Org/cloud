import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { mutateOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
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
 * Writers keep it in step with the deny list:
 * - `updateAllowLists` recomputes it from the current snapshot whenever it writes the deny list.
 * - The provider sync adds models that are new to the catalog unless they are denied, which
 *   includes the models it denies for an organization with `disable_new_models`, and drops models
 *   that left the catalog (`updateModelAllowListForCatalogChange`).
 * - `backfillModelAllowLists` recomputes it for every enterprise organization.
 * An absent list means not initialized yet; the next sync with catalog changes initializes it.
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

async function readCurrentSnapshotId(executor: Executor): Promise<number | null> {
  const [row] = await executor
    .select({ id: modelsByProvider.id })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Reads the current snapshot from the primary. A writer that recomputes an organization's list
 * reads it after taking the organization row lock: the sync commits a snapshot before it locks
 * the organizations it updates, so either its update is already visible together with the new
 * snapshot, or it waits for the lock and applies its additions on top of this write.
 */
export async function readCurrentModelCatalog(executor: Executor): Promise<ModelCatalog | null> {
  const [row] = await executor
    .select({ id: modelsByProvider.id, data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return row ? { snapshotId: row.id, modelIds: getCatalogModelIds(row.data) } : null;
}

export type ModelAllowListBackfillResult = {
  snapshotId: number | null;
  scannedCount: number;
  changedCount: number;
};

const BACKFILL_PAGE_SIZE = 500;

/**
 * Recomputes `model_allow_list` from the current snapshot and deny list for every enterprise
 * organization that is not deleted. Idempotent: an organization whose list already matches is
 * not written. Without `execute` it only counts the organizations it would change.
 */
export async function backfillModelAllowLists(options: {
  execute: boolean;
  onProgress?: (organizationId: string, changed: boolean) => void;
}): Promise<ModelAllowListBackfillResult> {
  const initialCatalog = await readCurrentModelCatalog(db);
  if (!initialCatalog) {
    return { snapshotId: null, scannedCount: 0, changedCount: 0 };
  }
  let catalog: ModelCatalog = initialCatalog;

  let scannedCount = 0;
  let changedCount = 0;
  let afterId: string | null = null;
  for (;;) {
    const page: Array<Pick<typeof organizations.$inferSelect, 'id' | 'settings'>> = await db
      .select({ id: organizations.id, settings: organizations.settings })
      .from(organizations)
      .where(
        and(
          eq(organizations.plan, 'enterprise'),
          isNull(organizations.deleted_at),
          afterId === null ? undefined : gt(organizations.id, afterId)
        )
      )
      .orderBy(asc(organizations.id))
      .limit(BACKFILL_PAGE_SIZE);
    if (page.length === 0) break;
    afterId = page[page.length - 1].id;

    for (const organization of page) {
      scannedCount++;
      const unlockedNext = computeModelAllowList(
        catalog.modelIds,
        organization.settings.model_deny_list
      );
      if (modelAllowListsEqual(organization.settings.model_allow_list, unlockedNext)) {
        options.onProgress?.(organization.id, false);
        continue;
      }
      if (!options.execute) {
        changedCount++;
        options.onProgress?.(organization.id, true);
        continue;
      }

      let changed = false;
      await db.transaction(async tx => {
        await mutateOrganizationSettings(
          organization.id,
          async locked => {
            if (locked.plan !== 'enterprise' || locked.deleted_at !== null) {
              return locked.settings;
            }
            // A sync that committed a newer snapshot meanwhile may already have updated this
            // organization, so recompute from that snapshot rather than overwrite its additions.
            if ((await readCurrentSnapshotId(tx)) !== catalog.snapshotId) {
              catalog = (await readCurrentModelCatalog(tx)) ?? catalog;
            }
            const next = computeModelAllowList(catalog.modelIds, locked.settings.model_deny_list);
            if (modelAllowListsEqual(locked.settings.model_allow_list, next)) {
              return locked.settings;
            }
            changed = true;
            return { ...locked.settings, model_allow_list: next };
          },
          tx
        );
      });
      if (changed) changedCount++;
      options.onProgress?.(organization.id, changed);
    }
  }

  return { snapshotId: catalog.snapshotId, scannedCount, changedCount };
}
