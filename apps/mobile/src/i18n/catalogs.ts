import { type ResourceKey } from 'i18next';

import { type SupportedLanguage } from './languages.ts';

type NodeModuleBuiltin = {
  createRequire: (filename: string | URL) => (id: string) => ResourceKey;
};

type ProcessWithBuiltinModule = {
  process?: { getBuiltinModule?: (id: string) => NodeModuleBuiltin };
};

// `app.config.ts` imports the Focus-filter catalog builder under Node's native
// TypeScript ESM loader, where module-scoped `require` is unavailable. Install a
// module-relative fallback there; Metro and Node CJS keep their injected
// `require`, whose literal catalog specifiers the resolver above depends on.
const nodeModule = (globalThis as ProcessWithBuiltinModule).process?.getBuiltinModule?.(
  'node:module'
);

function hasRequireBinding(): boolean {
  try {
    // CommonJS and Metro bundles expose `require` as a module-scoped binding;
    // Node's ESM loader omits it, so reading it throws a ReferenceError there.
    const binding: unknown = require;
    return binding !== undefined;
  } catch {
    return false;
  }
}

if (nodeModule && !hasRequireBinding()) {
  (globalThis as { require?: (id: string) => ResourceKey }).require = nodeModule.createRequire(
    import.meta.url
  );
}

/**
 * One loader per language. `require` is deliberate: a static `import` would
 * parse all 87 catalogs at startup.
 *
 * Metro redirects non-English `./locales/<tag>.json` requires from this module
 * to bundled `.txt` assets (see `metro.config.js`), so the main JS bundle keeps
 * only English and each catalog is read from disk on demand. Node/Vitest still
 * resolves these requires to the JSON source files, preserving the synchronous
 * loader contract.
 */
export const CATALOG_LOADERS = {
  af: () => require('./locales/af.json') as ResourceKey,
  sq: () => require('./locales/sq.json') as ResourceKey,
  am: () => require('./locales/am.json') as ResourceKey,
  ar: () => require('./locales/ar.json') as ResourceKey,
  hy: () => require('./locales/hy.json') as ResourceKey,
  az: () => require('./locales/az.json') as ResourceKey,
  eu: () => require('./locales/eu.json') as ResourceKey,
  be: () => require('./locales/be.json') as ResourceKey,
  bn: () => require('./locales/bn.json') as ResourceKey,
  bs: () => require('./locales/bs.json') as ResourceKey,
  bg: () => require('./locales/bg.json') as ResourceKey,
  my: () => require('./locales/my.json') as ResourceKey,
  ca: () => require('./locales/ca.json') as ResourceKey,
  'zh-Hans': () => require('./locales/zh-Hans.json') as ResourceKey,
  'zh-Hant': () => require('./locales/zh-Hant.json') as ResourceKey,
  hr: () => require('./locales/hr.json') as ResourceKey,
  cs: () => require('./locales/cs.json') as ResourceKey,
  da: () => require('./locales/da.json') as ResourceKey,
  nl: () => require('./locales/nl.json') as ResourceKey,
  en: () => require('./locales/en.json') as ResourceKey,
  et: () => require('./locales/et.json') as ResourceKey,
  fil: () => require('./locales/fil.json') as ResourceKey,
  fi: () => require('./locales/fi.json') as ResourceKey,
  fr: () => require('./locales/fr.json') as ResourceKey,
  gl: () => require('./locales/gl.json') as ResourceKey,
  ka: () => require('./locales/ka.json') as ResourceKey,
  de: () => require('./locales/de.json') as ResourceKey,
  el: () => require('./locales/el.json') as ResourceKey,
  gu: () => require('./locales/gu.json') as ResourceKey,
  ht: () => require('./locales/ht.json') as ResourceKey,
  ha: () => require('./locales/ha.json') as ResourceKey,
  he: () => require('./locales/he.json') as ResourceKey,
  hi: () => require('./locales/hi.json') as ResourceKey,
  hu: () => require('./locales/hu.json') as ResourceKey,
  is: () => require('./locales/is.json') as ResourceKey,
  ig: () => require('./locales/ig.json') as ResourceKey,
  id: () => require('./locales/id.json') as ResourceKey,
  ga: () => require('./locales/ga.json') as ResourceKey,
  it: () => require('./locales/it.json') as ResourceKey,
  ja: () => require('./locales/ja.json') as ResourceKey,
  kn: () => require('./locales/kn.json') as ResourceKey,
  kk: () => require('./locales/kk.json') as ResourceKey,
  km: () => require('./locales/km.json') as ResourceKey,
  ko: () => require('./locales/ko.json') as ResourceKey,
  ckb: () => require('./locales/ckb.json') as ResourceKey,
  lo: () => require('./locales/lo.json') as ResourceKey,
  lv: () => require('./locales/lv.json') as ResourceKey,
  lt: () => require('./locales/lt.json') as ResourceKey,
  mk: () => require('./locales/mk.json') as ResourceKey,
  mg: () => require('./locales/mg.json') as ResourceKey,
  ms: () => require('./locales/ms.json') as ResourceKey,
  ml: () => require('./locales/ml.json') as ResourceKey,
  mt: () => require('./locales/mt.json') as ResourceKey,
  mi: () => require('./locales/mi.json') as ResourceKey,
  mr: () => require('./locales/mr.json') as ResourceKey,
  mn: () => require('./locales/mn.json') as ResourceKey,
  ne: () => require('./locales/ne.json') as ResourceKey,
  nb: () => require('./locales/nb.json') as ResourceKey,
  or: () => require('./locales/or.json') as ResourceKey,
  om: () => require('./locales/om.json') as ResourceKey,
  ps: () => require('./locales/ps.json') as ResourceKey,
  fa: () => require('./locales/fa.json') as ResourceKey,
  pl: () => require('./locales/pl.json') as ResourceKey,
  pt: () => require('./locales/pt.json') as ResourceKey,
  'pt-BR': () => require('./locales/pt-BR.json') as ResourceKey,
  pa: () => require('./locales/pa.json') as ResourceKey,
  ro: () => require('./locales/ro.json') as ResourceKey,
  ru: () => require('./locales/ru.json') as ResourceKey,
  sr: () => require('./locales/sr.json') as ResourceKey,
  si: () => require('./locales/si.json') as ResourceKey,
  sk: () => require('./locales/sk.json') as ResourceKey,
  sl: () => require('./locales/sl.json') as ResourceKey,
  so: () => require('./locales/so.json') as ResourceKey,
  es: () => require('./locales/es.json') as ResourceKey,
  sw: () => require('./locales/sw.json') as ResourceKey,
  sv: () => require('./locales/sv.json') as ResourceKey,
  ta: () => require('./locales/ta.json') as ResourceKey,
  te: () => require('./locales/te.json') as ResourceKey,
  th: () => require('./locales/th.json') as ResourceKey,
  tr: () => require('./locales/tr.json') as ResourceKey,
  uk: () => require('./locales/uk.json') as ResourceKey,
  ur: () => require('./locales/ur.json') as ResourceKey,
  uz: () => require('./locales/uz.json') as ResourceKey,
  vi: () => require('./locales/vi.json') as ResourceKey,
  cy: () => require('./locales/cy.json') as ResourceKey,
  yo: () => require('./locales/yo.json') as ResourceKey,
  zu: () => require('./locales/zu.json') as ResourceKey,
} satisfies Record<SupportedLanguage, () => ResourceKey>;
