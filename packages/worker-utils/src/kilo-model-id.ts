export const KILO_MODEL_PREFIX = 'kilo/';

/** Gateway id rules shared by request billing and the auto-routing Worker. */
export function isBuiltInFreeModelId(model: string): boolean {
  return (
    model === 'kilo-auto/free' ||
    model === 'openrouter/free' ||
    model.endsWith(':free') ||
    model.endsWith('-free') ||
    model.startsWith('stealth/')
  );
}

export function unprefixKiloGatewayModelId(model: string): string | undefined {
  if (!model.startsWith(KILO_MODEL_PREFIX)) return undefined;
  const unprefixedModel = model.slice(KILO_MODEL_PREFIX.length);
  return unprefixedModel.includes('/') ? unprefixedModel : undefined;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function slugifyTrimmed(value: string): string {
  return slugify(value).replace(/^-|-$/g, '');
}

export function deriveModelStatsIdentity(model: string) {
  const modelCreator = model.includes('/') ? model.split('/')[0] : 'unknown';
  return {
    slug: slugifyTrimmed(model),
    modelCreator,
    creatorSlug: slugify(modelCreator),
  };
}
