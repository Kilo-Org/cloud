import { KILOCODE_KILO_PROVIDER_PREFIX } from '@kilocode/app-shared/organizations/model-access';

export const KILO_MODEL_PREFIX = KILOCODE_KILO_PROVIDER_PREFIX;

export function unprefixKiloGatewayModelId(model: string): string | undefined {
  if (!model.startsWith(KILO_MODEL_PREFIX)) return undefined;
  const unprefixedModel = model.slice(KILO_MODEL_PREFIX.length);
  return unprefixedModel.includes('/') ? unprefixedModel : undefined;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

export function deriveModelStatsIdentity(model: string) {
  const modelCreator = model.includes('/') ? model.split('/')[0] : 'unknown';
  return {
    slug: slugify(model).replace(/^-|-$/g, ''),
    modelCreator,
    creatorSlug: slugify(modelCreator),
  };
}
