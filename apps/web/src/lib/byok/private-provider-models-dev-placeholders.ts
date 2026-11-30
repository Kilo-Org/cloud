/**
 * `${NAME}` templates in the base URLs of a private provider proposed from models.dev, for values
 * that only the user knows, such as an AWS region. Free of server-only imports so client code can
 * use it.
 */

export type ModelsDevPlaceholder = { name: string; default_value?: string };

export const MODELS_DEV_PLACEHOLDER_DEFAULTS: Readonly<Record<string, string>> = {
  AWS_REGION: 'us-east-1',
  GOOGLE_VERTEX_LOCATION: 'global',
  GOOGLE_VERTEX_ENDPOINT: 'aiplatform.googleapis.com',
  GOOGLE_VERTEX_MISTRAL_LOCATION: 'us-central1',
};

const PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The distinct placeholders of the given base URLs, in order of first appearance. */
export function listModelsDevPlaceholders(
  baseUrls: Iterable<string | undefined>
): ModelsDevPlaceholder[] {
  const placeholders = new Map<string, ModelsDevPlaceholder>();
  for (const baseUrl of baseUrls) {
    if (!baseUrl) continue;
    for (const [, name] of baseUrl.matchAll(PLACEHOLDER_PATTERN)) {
      if (placeholders.has(name)) continue;
      const default_value = MODELS_DEV_PLACEHOLDER_DEFAULTS[name];
      placeholders.set(name, default_value === undefined ? { name } : { name, default_value });
    }
  }
  return [...placeholders.values()];
}

function substitute(baseUrl: string, values: Readonly<Record<string, string>>): string {
  return baseUrl.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name].trim() : '';
    return value === '' ? match : value;
  });
}

/**
 * The proposal's definition with `${NAME}` replaced by `values[NAME]` in the provider's and the
 * models' base URLs. A placeholder without a value stays in the URL.
 */
export function applyModelsDevPlaceholders<
  Definition extends { base_url: string; models: ReadonlyArray<{ base_url?: string }> },
>(proposal: { definition: Definition }, values: Readonly<Record<string, string>>): Definition {
  const { definition } = proposal;
  return {
    ...definition,
    base_url: substitute(definition.base_url, values),
    models: definition.models.map(model =>
      model.base_url === undefined
        ? model
        : { ...model, base_url: substitute(model.base_url, values) }
    ),
  };
}
