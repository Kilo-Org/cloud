import en from './locales/en.json';

type PushCatalog = Record<string, unknown>;

declare const require: (id: string) => PushCatalog;

type NodeModuleBuiltin = {
  createRequire: (filename: string | URL) => (id: string) => PushCatalog;
};

type ProcessWithBuiltinModule = {
  process?: { getBuiltinModule?: (id: string) => NodeModuleBuiltin };
};

// Node ESM and native TypeScript loaders have no module-scoped `require`, while
// Metro and bundled CJS keep their injected binding whose literal catalog paths
// the bundlers resolve. Resolve Node loads relative to this module instead of
// installing or reusing a process-wide fallback, which another module could own.
const nodeModule = (globalThis as ProcessWithBuiltinModule).process?.getBuiltinModule?.(
  'node:module'
);

// A module-scoped binding is the injected CommonJS/Metro require. In Node ESM
// a bare `require` can only be another module's process-wide fallback, which
// must not be reused here.
function hasModuleRequireBinding(): boolean {
  try {
    const binding: unknown = require;
    return binding !== (globalThis as { require?: unknown }).require;
  } catch {
    return false;
  }
}

const native =
  nodeModule && !hasModuleRequireBinding() ? nodeModule.createRequire(import.meta.url) : undefined;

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
  af: () => (native ? native('./locales/af.json') : require('./locales/af.json')),
  sq: () => (native ? native('./locales/sq.json') : require('./locales/sq.json')),
  am: () => (native ? native('./locales/am.json') : require('./locales/am.json')),
  ar: () => (native ? native('./locales/ar.json') : require('./locales/ar.json')),
  hy: () => (native ? native('./locales/hy.json') : require('./locales/hy.json')),
  az: () => (native ? native('./locales/az.json') : require('./locales/az.json')),
  eu: () => (native ? native('./locales/eu.json') : require('./locales/eu.json')),
  be: () => (native ? native('./locales/be.json') : require('./locales/be.json')),
  bn: () => (native ? native('./locales/bn.json') : require('./locales/bn.json')),
  bs: () => (native ? native('./locales/bs.json') : require('./locales/bs.json')),
  bg: () => (native ? native('./locales/bg.json') : require('./locales/bg.json')),
  my: () => (native ? native('./locales/my.json') : require('./locales/my.json')),
  ca: () => (native ? native('./locales/ca.json') : require('./locales/ca.json')),
  'zh-Hans': () => (native ? native('./locales/zh-Hans.json') : require('./locales/zh-Hans.json')),
  'zh-Hant': () => (native ? native('./locales/zh-Hant.json') : require('./locales/zh-Hant.json')),
  hr: () => (native ? native('./locales/hr.json') : require('./locales/hr.json')),
  cs: () => (native ? native('./locales/cs.json') : require('./locales/cs.json')),
  da: () => (native ? native('./locales/da.json') : require('./locales/da.json')),
  nl: () => (native ? native('./locales/nl.json') : require('./locales/nl.json')),
  en,
  et: () => (native ? native('./locales/et.json') : require('./locales/et.json')),
  fil: () => (native ? native('./locales/fil.json') : require('./locales/fil.json')),
  fi: () => (native ? native('./locales/fi.json') : require('./locales/fi.json')),
  fr: () => (native ? native('./locales/fr.json') : require('./locales/fr.json')),
  gl: () => (native ? native('./locales/gl.json') : require('./locales/gl.json')),
  ka: () => (native ? native('./locales/ka.json') : require('./locales/ka.json')),
  de: () => (native ? native('./locales/de.json') : require('./locales/de.json')),
  el: () => (native ? native('./locales/el.json') : require('./locales/el.json')),
  gu: () => (native ? native('./locales/gu.json') : require('./locales/gu.json')),
  ht: () => (native ? native('./locales/ht.json') : require('./locales/ht.json')),
  ha: () => (native ? native('./locales/ha.json') : require('./locales/ha.json')),
  he: () => (native ? native('./locales/he.json') : require('./locales/he.json')),
  hi: () => (native ? native('./locales/hi.json') : require('./locales/hi.json')),
  hu: () => (native ? native('./locales/hu.json') : require('./locales/hu.json')),
  is: () => (native ? native('./locales/is.json') : require('./locales/is.json')),
  ig: () => (native ? native('./locales/ig.json') : require('./locales/ig.json')),
  id: () => (native ? native('./locales/id.json') : require('./locales/id.json')),
  ga: () => (native ? native('./locales/ga.json') : require('./locales/ga.json')),
  it: () => (native ? native('./locales/it.json') : require('./locales/it.json')),
  ja: () => (native ? native('./locales/ja.json') : require('./locales/ja.json')),
  kn: () => (native ? native('./locales/kn.json') : require('./locales/kn.json')),
  kk: () => (native ? native('./locales/kk.json') : require('./locales/kk.json')),
  km: () => (native ? native('./locales/km.json') : require('./locales/km.json')),
  ko: () => (native ? native('./locales/ko.json') : require('./locales/ko.json')),
  ckb: () => (native ? native('./locales/ckb.json') : require('./locales/ckb.json')),
  lo: () => (native ? native('./locales/lo.json') : require('./locales/lo.json')),
  lv: () => (native ? native('./locales/lv.json') : require('./locales/lv.json')),
  lt: () => (native ? native('./locales/lt.json') : require('./locales/lt.json')),
  mk: () => (native ? native('./locales/mk.json') : require('./locales/mk.json')),
  mg: () => (native ? native('./locales/mg.json') : require('./locales/mg.json')),
  ms: () => (native ? native('./locales/ms.json') : require('./locales/ms.json')),
  ml: () => (native ? native('./locales/ml.json') : require('./locales/ml.json')),
  mt: () => (native ? native('./locales/mt.json') : require('./locales/mt.json')),
  mi: () => (native ? native('./locales/mi.json') : require('./locales/mi.json')),
  mr: () => (native ? native('./locales/mr.json') : require('./locales/mr.json')),
  mn: () => (native ? native('./locales/mn.json') : require('./locales/mn.json')),
  ne: () => (native ? native('./locales/ne.json') : require('./locales/ne.json')),
  nb: () => (native ? native('./locales/nb.json') : require('./locales/nb.json')),
  or: () => (native ? native('./locales/or.json') : require('./locales/or.json')),
  om: () => (native ? native('./locales/om.json') : require('./locales/om.json')),
  ps: () => (native ? native('./locales/ps.json') : require('./locales/ps.json')),
  fa: () => (native ? native('./locales/fa.json') : require('./locales/fa.json')),
  pl: () => (native ? native('./locales/pl.json') : require('./locales/pl.json')),
  pt: () => (native ? native('./locales/pt.json') : require('./locales/pt.json')),
  'pt-BR': () => (native ? native('./locales/pt-BR.json') : require('./locales/pt-BR.json')),
  pa: () => (native ? native('./locales/pa.json') : require('./locales/pa.json')),
  ro: () => (native ? native('./locales/ro.json') : require('./locales/ro.json')),
  ru: () => (native ? native('./locales/ru.json') : require('./locales/ru.json')),
  sr: () => (native ? native('./locales/sr.json') : require('./locales/sr.json')),
  si: () => (native ? native('./locales/si.json') : require('./locales/si.json')),
  sk: () => (native ? native('./locales/sk.json') : require('./locales/sk.json')),
  sl: () => (native ? native('./locales/sl.json') : require('./locales/sl.json')),
  so: () => (native ? native('./locales/so.json') : require('./locales/so.json')),
  es: () => (native ? native('./locales/es.json') : require('./locales/es.json')),
  sw: () => (native ? native('./locales/sw.json') : require('./locales/sw.json')),
  sv: () => (native ? native('./locales/sv.json') : require('./locales/sv.json')),
  ta: () => (native ? native('./locales/ta.json') : require('./locales/ta.json')),
  te: () => (native ? native('./locales/te.json') : require('./locales/te.json')),
  th: () => (native ? native('./locales/th.json') : require('./locales/th.json')),
  tr: () => (native ? native('./locales/tr.json') : require('./locales/tr.json')),
  uk: () => (native ? native('./locales/uk.json') : require('./locales/uk.json')),
  ur: () => (native ? native('./locales/ur.json') : require('./locales/ur.json')),
  uz: () => (native ? native('./locales/uz.json') : require('./locales/uz.json')),
  vi: () => (native ? native('./locales/vi.json') : require('./locales/vi.json')),
  cy: () => (native ? native('./locales/cy.json') : require('./locales/cy.json')),
  yo: () => (native ? native('./locales/yo.json') : require('./locales/yo.json')),
  zu: () => (native ? native('./locales/zu.json') : require('./locales/zu.json')),
} satisfies Record<string, PushCatalog | (() => PushCatalog)>;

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
