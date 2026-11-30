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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The values of a template's placeholders in a URL, or null when the URL does not match the
 * template or gives a placeholder that appears twice two different values.
 */
function matchTemplate(template: string, url: string): Record<string, string> | null {
  const names: string[] = [];
  let pattern = '';
  let last = 0;
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    pattern += escapeRegExp(template.slice(last, match.index));
    pattern += '([^/?#]+)';
    names.push(match[1]);
    last = match.index + match[0].length;
  }
  if (names.length === 0) return null;
  pattern += escapeRegExp(template.slice(last));
  const matched = new RegExp(`^${pattern}$`).exec(url);
  if (!matched) return null;
  const values: Record<string, string> = {};
  for (const [index, name] of names.entries()) {
    const value = matched[index + 1];
    if (Object.hasOwn(values, name) && values[name] !== value) return null;
    values[name] = value;
  }
  return values;
}

/**
 * The starting values for a proposal's placeholders. Each base URL template of the proposal is
 * matched against the base URLs the form already has, `${NAME}` standing for one or more characters
 * other than `/`, `?` and `#`. A name takes the value of the first consistent match, in the order
 * of the templates and then of the URLs; otherwise its default, or an empty value.
 */
export function prefillModelsDevPlaceholders(
  placeholders: readonly ModelsDevPlaceholder[],
  templates: Iterable<string | undefined>,
  formBaseUrls: Iterable<string | undefined>
): Record<string, string> {
  const urls = [...formBaseUrls].map(url => url?.trim()).filter((url): url is string => !!url);
  const found: Record<string, string> = {};
  for (const template of templates) {
    if (!template) continue;
    for (const url of urls) {
      const values = matchTemplate(template, url);
      if (!values) continue;
      for (const [name, value] of Object.entries(values)) {
        if (!Object.hasOwn(found, name)) found[name] = value;
      }
    }
  }
  return Object.fromEntries(
    placeholders.map(placeholder => [
      placeholder.name,
      Object.hasOwn(found, placeholder.name)
        ? found[placeholder.name]
        : (placeholder.default_value ?? ''),
    ])
  );
}
