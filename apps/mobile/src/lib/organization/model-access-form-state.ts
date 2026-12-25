import { modelAllowListChanges } from '@kilocode/app-shared/organizations/model-access';
import * as z from 'zod';
import {
  canonicalProviders,
  initialDraft,
  type ModelAccessDraft,
  setModelsAllowed,
} from '@/lib/organization/model-access';

export type FormState = Readonly<{
  syncedKey: string;
  baseline: ModelAccessDraft;
  draft: ModelAccessDraft;
}>;

// Persist only explicit choices. Requiring modelChanges rejects older snapshots
// containing modelDenyList, whose implicit enabled set cannot be reconstructed.
const editsSchema = z.object({
  providerAllowList: z.array(z.string()).optional(),
  modelChanges: z.object({ enable: z.array(z.string()), disable: z.array(z.string()) }),
});
export type ModelAccessEdits = z.infer<typeof editsSchema>;

export function isModelAccessFormDraft(value: unknown): value is ModelAccessEdits {
  return editsSchema.safeParse(value).success;
}

export function formEdits({
  baseline,
  draft,
}: Pick<FormState, 'baseline' | 'draft'>): ModelAccessEdits {
  const providersChanged =
    draft.providerAllowList.join('\n') !== baseline.providerAllowList.join('\n');
  return {
    ...(providersChanged ? { providerAllowList: [...draft.providerAllowList] } : {}),
    modelChanges: modelAllowListChanges(baseline, draft) ?? {
      enable: [],
      disable: [],
    },
  };
}

/**
 * The screen-level notice the form shows above the tab control, by its copy key,
 * or null when both lists have the data they need. A first-loading catalog is
 * not missing data: the notice stays hidden until the query settles, unless a
 * previous failure owns the loading state while its retry runs. One notice
 * covers both missing-data states: the catalog failed to load, or it loaded
 * without naming any provider.
 */
export function providerDataNotice(params: {
  catalogUnavailable: boolean;
  /** Whether the gateway catalog is still loading, so nothing is missing yet. */
  catalogIsPending: boolean;
  /** Whether the gateway catalog named no provider, so the rows hold only saved slugs. */
  catalogProvidersEmpty: boolean;
  providersEmpty: boolean;
}): string | null {
  if (params.catalogUnavailable) {
    return 'organizationModelAccess.catalogUnavailable';
  }
  if (params.catalogIsPending) {
    return null;
  }
  return params.providersEmpty || params.catalogProvidersEmpty
    ? 'organizationModelAccess.providersUnavailable'
    : null;
}

/** Include edited ids during a catalog gap so both the legacy fallback and
 * pending auto-enables still have a baseline to replay local choices against. */
export function rebaseForm(
  source: {
    syncedKey: string;
    settings: Parameters<typeof initialDraft>[0];
    providers: readonly string[];
    modelIds: readonly string[];
  },
  edits: ModelAccessEdits
): FormState {
  const { enable, disable } = edits.modelChanges;
  const baseline = initialDraft(source.settings, source.providers, [
    ...source.modelIds,
    ...enable,
    ...disable,
  ]);
  const providers =
    edits.providerAllowList === undefined
      ? baseline.providerAllowList
      : canonicalProviders(edits.providerAllowList);
  const enabled = setModelsAllowed(baseline, enable, true);
  const draft = setModelsAllowed(enabled, disable, false);
  return {
    syncedKey: source.syncedKey,
    baseline,
    draft: { ...draft, providerAllowList: providers },
  };
}
