import en from './locales/en.json';

type PushCatalog = Record<string, unknown>;

type NodeModuleBuiltin = {
  createRequire: (filename: string | URL) => (id: string) => unknown;
};

type ProcessWithBuiltinModule = {
  process?: { getBuiltinModule?: (id: string) => NodeModuleBuiltin };
};

// Node ESM and native TypeScript loaders have no module-scoped `require`, while
// Metro and bundled CJS keep their injected binding whose literal catalog paths
// the bundlers resolve. Install a module-relative fallback where needed.
const nodeModule = (globalThis as ProcessWithBuiltinModule).process?.getBuiltinModule?.(
  'node:module'
);

function hasRequireBinding(): boolean {
  try {
    const binding: unknown = require;
    return binding !== undefined;
  } catch {
    return false;
  }
}

if (nodeModule && !hasRequireBinding()) {
  (globalThis as { require?: (id: string) => unknown }).require = nodeModule.createRequire(
    import.meta.url
  );
}

/**
 * The push locale registry: one entry per catalog file, keyed by the locale tag
 * a stored device token carries. Catalog lookup and `resolvePushLocale` read
 * this one map, so a catalog is registered for translation exactly when it can
 * be resolved, and a supported tag always has its messages behind it. English
 * stays a static import for the always-available fallback; every other catalog
 * is a synchronous literal-`require` loader evaluated only when that locale is
 * translated. Three tags carry a hyphen that an import name cannot, so those
 * keep an explicit key.
 *
 * `tools/i18n/check-catalogs.mjs` fails when this map, the `./locales` imports
 * or loaders, and the catalog files disagree. It also reads the trees that
 * render these catalogs — this package and the workers under `services` — so a
 * key `translatePush` names must exist here, a key no source names is reported
 * once, and a value still written in English is reported for the language that
 * carries it.
 */
const pushCatalogs = {
  af: () => require('./locales/af.json') as PushCatalog,
  sq: () => require('./locales/sq.json') as PushCatalog,
  am: () => require('./locales/am.json') as PushCatalog,
  ar: () => require('./locales/ar.json') as PushCatalog,
  hy: () => require('./locales/hy.json') as PushCatalog,
  az: () => require('./locales/az.json') as PushCatalog,
  eu: () => require('./locales/eu.json') as PushCatalog,
  be: () => require('./locales/be.json') as PushCatalog,
  bn: () => require('./locales/bn.json') as PushCatalog,
  bs: () => require('./locales/bs.json') as PushCatalog,
  bg: () => require('./locales/bg.json') as PushCatalog,
  my: () => require('./locales/my.json') as PushCatalog,
  ca: () => require('./locales/ca.json') as PushCatalog,
  'zh-Hans': () => require('./locales/zh-Hans.json') as PushCatalog,
  'zh-Hant': () => require('./locales/zh-Hant.json') as PushCatalog,
  hr: () => require('./locales/hr.json') as PushCatalog,
  cs: () => require('./locales/cs.json') as PushCatalog,
  da: () => require('./locales/da.json') as PushCatalog,
  nl: () => require('./locales/nl.json') as PushCatalog,
  en,
  et: () => require('./locales/et.json') as PushCatalog,
  fil: () => require('./locales/fil.json') as PushCatalog,
  fi: () => require('./locales/fi.json') as PushCatalog,
  fr: () => require('./locales/fr.json') as PushCatalog,
  gl: () => require('./locales/gl.json') as PushCatalog,
  ka: () => require('./locales/ka.json') as PushCatalog,
  de: () => require('./locales/de.json') as PushCatalog,
  el: () => require('./locales/el.json') as PushCatalog,
  gu: () => require('./locales/gu.json') as PushCatalog,
  ht: () => require('./locales/ht.json') as PushCatalog,
  ha: () => require('./locales/ha.json') as PushCatalog,
  he: () => require('./locales/he.json') as PushCatalog,
  hi: () => require('./locales/hi.json') as PushCatalog,
  hu: () => require('./locales/hu.json') as PushCatalog,
  is: () => require('./locales/is.json') as PushCatalog,
  ig: () => require('./locales/ig.json') as PushCatalog,
  id: () => require('./locales/id.json') as PushCatalog,
  ga: () => require('./locales/ga.json') as PushCatalog,
  it: () => require('./locales/it.json') as PushCatalog,
  ja: () => require('./locales/ja.json') as PushCatalog,
  kn: () => require('./locales/kn.json') as PushCatalog,
  kk: () => require('./locales/kk.json') as PushCatalog,
  km: () => require('./locales/km.json') as PushCatalog,
  ko: () => require('./locales/ko.json') as PushCatalog,
  ckb: () => require('./locales/ckb.json') as PushCatalog,
  lo: () => require('./locales/lo.json') as PushCatalog,
  lv: () => require('./locales/lv.json') as PushCatalog,
  lt: () => require('./locales/lt.json') as PushCatalog,
  mk: () => require('./locales/mk.json') as PushCatalog,
  mg: () => require('./locales/mg.json') as PushCatalog,
  ms: () => require('./locales/ms.json') as PushCatalog,
  ml: () => require('./locales/ml.json') as PushCatalog,
  mt: () => require('./locales/mt.json') as PushCatalog,
  mi: () => require('./locales/mi.json') as PushCatalog,
  mr: () => require('./locales/mr.json') as PushCatalog,
  mn: () => require('./locales/mn.json') as PushCatalog,
  ne: () => require('./locales/ne.json') as PushCatalog,
  nb: () => require('./locales/nb.json') as PushCatalog,
  or: () => require('./locales/or.json') as PushCatalog,
  om: () => require('./locales/om.json') as PushCatalog,
  ps: () => require('./locales/ps.json') as PushCatalog,
  fa: () => require('./locales/fa.json') as PushCatalog,
  pl: () => require('./locales/pl.json') as PushCatalog,
  pt: () => require('./locales/pt.json') as PushCatalog,
  'pt-BR': () => require('./locales/pt-BR.json') as PushCatalog,
  pa: () => require('./locales/pa.json') as PushCatalog,
  ro: () => require('./locales/ro.json') as PushCatalog,
  ru: () => require('./locales/ru.json') as PushCatalog,
  sr: () => require('./locales/sr.json') as PushCatalog,
  si: () => require('./locales/si.json') as PushCatalog,
  sk: () => require('./locales/sk.json') as PushCatalog,
  sl: () => require('./locales/sl.json') as PushCatalog,
  so: () => require('./locales/so.json') as PushCatalog,
  es: () => require('./locales/es.json') as PushCatalog,
  sw: () => require('./locales/sw.json') as PushCatalog,
  sv: () => require('./locales/sv.json') as PushCatalog,
  ta: () => require('./locales/ta.json') as PushCatalog,
  te: () => require('./locales/te.json') as PushCatalog,
  th: () => require('./locales/th.json') as PushCatalog,
  tr: () => require('./locales/tr.json') as PushCatalog,
  uk: () => require('./locales/uk.json') as PushCatalog,
  ur: () => require('./locales/ur.json') as PushCatalog,
  uz: () => require('./locales/uz.json') as PushCatalog,
  vi: () => require('./locales/vi.json') as PushCatalog,
  cy: () => require('./locales/cy.json') as PushCatalog,
  yo: () => require('./locales/yo.json') as PushCatalog,
  zu: () => require('./locales/zu.json') as PushCatalog,
};

/** The locale tags a push catalog is registered under: every tag the resolver can return. */
export type PushLocale = keyof typeof pushCatalogs;

function isPushLocale(locale: string): locale is PushLocale {
  return Object.hasOwn(pushCatalogs, locale);
}

export function resolvePushLocale(locale: string | null | undefined): PushLocale {
  if (locale != null && isPushLocale(locale)) return locale;
  return 'en';
}

function catalogOf(locale: PushLocale): unknown {
  const entry = pushCatalogs[locale];
  return typeof entry === 'function' ? entry() : entry;
}

function lookupCatalogEntry(catalog: unknown, key: string): string | undefined {
  let entry: unknown = catalog;
  for (const segment of key.split('.')) {
    if (entry === null || typeof entry !== 'object' || !Object.hasOwn(entry, segment)) {
      return undefined;
    }
    entry = (entry as Record<string, unknown>)[segment];
  }
  return typeof entry === 'string' ? entry : undefined;
}

function interpolatePushTemplate(
  template: string,
  params: Record<string, string> | undefined
): string {
  if (params === undefined) return template;
  return template.replace(/\{\{(\s*[^{}\s]+\s*)\}\}/g, (match, rawName: string) => {
    const name = rawName.trim();
    if (!Object.hasOwn(params, name)) return match;
    const value = params[name];
    return typeof value === 'string' ? value : match;
  });
}

/**
 * Translate a catalog key for a push locale.
 * An unknown key returns `fallback`, the English copy the caller owns.
 */
export function translatePush(
  locale: string | null | undefined,
  key: string,
  params: Record<string, string> | undefined,
  fallback: string
): string {
  const lng = resolvePushLocale(locale);
  const template =
    lookupCatalogEntry(catalogOf(lng), key) ??
    (lng === 'en' ? undefined : lookupCatalogEntry(catalogOf('en'), key));
  if (template === undefined) return fallback;
  return interpolatePushTemplate(template, params);
}
