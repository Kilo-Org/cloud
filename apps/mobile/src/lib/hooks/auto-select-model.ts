import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { type ReconciledModelPreference } from '@/lib/hooks/agent-model-preference';
import { type ModelOption } from '@/lib/hooks/use-available-models';

const DEV_DEFAULT_MODEL_ID = KILO_AUTO_MODEL_TIERS.efficient.id;

function pickVariant(model: ModelOption, preferredVariant: string | undefined): string {
  if (preferredVariant && model.variants.includes(preferredVariant)) {
    return preferredVariant;
  }
  return model.variants[0] ?? '';
}

type AutoSelectPreference = Pick<ReconciledModelPreference, 'selection' | 'source'>;

export type AutoSelectInput = {
  models: ModelOption[];
  preference: AutoSelectPreference;
  orgDefaultModel: string | undefined;
  isDev: boolean;
};

/**
 * Which input decided the pick. `org-default-failed` reporting and the
 * catalogue fallback both need to tell "the organization default decided"
 * from "nothing did, so the first row did".
 */
export type AutoSelectedModel = {
  model: string;
  variant: string;
  source: 'last-selected' | 'stored' | 'dev-default' | 'org-default' | 'catalog-first';
};

/**
 * Pick the new-session model. The reconciled persisted preference is restored
 * first so the user's last picked model/effort combo comes back, with the
 * server canonical choice before the legacy local fallback. When neither is
 * available in the catalog, dev builds fall back to `kilo-auto/efficient`,
 * then the org default, then the first catalog entry.
 */
export function pickAutoSelectedModel(input: AutoSelectInput): AutoSelectedModel | null {
  const { models, preference, orgDefaultModel, isDev } = input;
  const selection = preference.selection;
  if (selection) {
    const preferred = models.find(model => model.id === selection.model);
    if (preferred) {
      return {
        model: preferred.id,
        variant: selection.variant,
        source: preference.source === 'server' ? 'last-selected' : 'stored',
      };
    }
  }
  const devDefaultMatch = isDev ? models.find(m => m.id === DEV_DEFAULT_MODEL_ID) : undefined;
  if (devDefaultMatch) {
    return {
      model: devDefaultMatch.id,
      variant: pickVariant(devDefaultMatch, undefined),
      source: 'dev-default',
    };
  }
  const orgDefaultMatch = orgDefaultModel ? models.find(m => m.id === orgDefaultModel) : undefined;
  const fallback = orgDefaultMatch ?? models[0];
  if (fallback) {
    return {
      model: fallback.id,
      variant: pickVariant(fallback, undefined),
      source: orgDefaultMatch ? 'org-default' : 'catalog-first',
    };
  }
  return null;
}
