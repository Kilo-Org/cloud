/**
 * Single source of truth for Kilo web path → mobile app group-href mapping.
 * Consumed by AASA, assetlinks.json, Android intentFilters, and the runtime
 * URL translator — one table, four consumers.
 *
 * Pattern syntax: literal segments plus `*`, where `*` matches exactly ONE
 * path segment ([^/]+) and is captured for substitution into the target as
 * `<n>` (nth capture, 1-based). A trailing `**` matches ONE-OR-MORE tail
 * segments, joined by `/` into a single capture — GitLab project paths nest
 * to any depth, so the provider rows need it. No regex.
 */

export type UniversalLinkRoute = {
  /** Web path pattern on app.kilo.ai (literal segments + `*`). */
  readonly webPath: string;
  /** Expo Router group href target; `<n>` = nth wildcard capture. */
  readonly appPath: string;
  /**
   * Segment values that must NOT match this row's wildcard position(s).
   * For multi-wildcard rows the exclusion applies to the final-segment
   * wildcard (the rightmost `*`).
   */
  readonly exclusions?: readonly string[];
  /**
   * Emit an AASA `exclude` for `<webPath>/*` immediately before this row.
   * Apple's `*` is a greedy glob that crosses `/`, so `<webPath>` alone also
   * matches deeper paths on iOS — where the association file applies to every
   * installed app version at once. Set this on a row whose version of "one
   * wildcard segment" must stay exact, and put every deeper path the app DOES
   * handle earlier in this table: AASA's first match wins, so those rows still
   * associate, and everything below them falls through to the exclusion.
   * Android has no counterpart: no `pathPattern` can say "exactly one
   * segment", so the row declares `omitAndroidPathPattern` instead and the
   * runtime matcher compares segments. A `pathPattern` cannot express
   * exclusions either, so a literal page under the row reaches the app only
   * through its own row above (the organization create pages do).
   */
  readonly excludeDeeperAasaPaths?: boolean;
  /**
   * Omit this row from the Android `pathPattern` list. Android's `pathPattern`
   * is a simple glob: `.` is any character and `*` is zero or more of the
   * preceding one. It has no character classes, so no pattern can match
   * exactly one segment without also matching deeper paths. A row that must
   * stay one segment therefore declares no Android filter here; Android keeps
   * that page in the browser.
   */
  readonly omitAndroidPathPattern?: boolean;
};

export const UNIVERSAL_LINK_ROUTES: readonly UniversalLinkRoute[] = [
  { webPath: '/home', appPath: '/(app)/(tabs)/(0_home)' },
  { webPath: '/profile', appPath: '/(app)/(tabs)/(3_profile)' },
  { webPath: '/profile/preferences', appPath: '/(app)/(tabs)/(3_profile)/preferences' },
  // The app's own account screens. Every one of these is a literal path: the
  // web pages below them (`/integrations/linear`, `/subscriptions/kilo-pass/
  // refer`, …) have no screen of their own in the app, and a literal row
  // matches exactly, so those sub-paths stay in the browser on both platforms
  // without an exclusion.
  { webPath: '/credits', appPath: '/(app)/(tabs)/(3_profile)/credit-history' },
  { webPath: '/usage', appPath: '/(app)/usage' },
  { webPath: '/invoices', appPath: '/(app)/(tabs)/(3_profile)/invoices' },
  { webPath: '/data-exports', appPath: '/(app)/(tabs)/(3_profile)/data-export' },
  { webPath: '/byok', appPath: '/(app)/(tabs)/(3_profile)/provider-keys' },
  { webPath: '/integrations', appPath: '/(app)/(tabs)/(3_profile)/integrations' },
  // Kilo Pass management is a modal screen in the app, so it is its own row,
  // not a tab.
  { webPath: '/subscriptions/kilo-pass', appPath: '/(app)/kilo-pass' },
  { webPath: '/cloud/sessions', appPath: '/(app)/(tabs)/(2_agents)' },
  { webPath: '/cloud/sessions/*', appPath: '/(app)/agent-chat/<1>' },
  {
    webPath: '/security-agent',
    appPath: '/(app)/security-agent/personal',
  },
  {
    webPath: '/security-agent/findings',
    appPath: '/(app)/security-agent/personal/findings',
  },
  // The security agent's settings page. Literal, so its sibling web pages
  // (`/security-agent/audit-report`) keep opening in the browser.
  { webPath: '/security-agent/config', appPath: '/(app)/security-agent/personal/settings' },
  {
    webPath: '/code-reviews',
    appPath: '/(app)/code-reviewer/personal',
  },
  {
    webPath: '/code-reviews/*',
    appPath: '/(app)/code-reviewer/personal/reviews/<1>',
    exclusions: ['review-md'],
  },
  {
    webPath: '/organizations/*/security-agent',
    appPath: '/(app)/security-agent/<1>',
  },
  {
    webPath: '/organizations/*/security-agent/findings',
    appPath: '/(app)/security-agent/<1>/findings',
  },
  {
    webPath: '/organizations/*/security-agent/config',
    appPath: '/(app)/security-agent/<1>/settings',
  },
  {
    webPath: '/organizations/*/code-reviews',
    appPath: '/(app)/code-reviewer/<1>',
  },
  {
    webPath: '/organizations/*/code-reviews/*',
    appPath: '/(app)/code-reviewer/<1>/reviews/<2>',
    exclusions: ['review-md'],
  },
  {
    webPath: '/organizations/*/overview',
    appPath: '/(app)/(tabs)/(3_profile)/organization/<1>',
  },
  // The organization screens that live behind the app's org settings but read a
  // scope of their own: the integrations hub already takes an `?org=` scope,
  // and the usage screen takes the same one through its route. The web's org
  // invoices live on `/organizations/<id>/payment-details`, a page of several
  // cards (balance, top-up, purchase history, invoices) that no single app
  // screen shows, so that page stays in the browser.
  {
    webPath: '/organizations/*/integrations',
    appPath: '/(app)/(tabs)/(3_profile)/integrations?org=<1>',
  },
  {
    webPath: '/organizations/*/usage-details',
    appPath: '/(app)/(tabs)/(3_profile)/organization/usage?org=<1>',
  },
  // The organization create form. The app has its own screen for it (it asks
  // the same name and plan), so the two web paths that mean "create one" open
  // it instead of a page. They are literal rows ahead of the bare organization
  // row: the bare row's wildcard would otherwise read `new` as an organization
  // id. On Android these two literal rows are the `pathPattern` filters for
  // those paths, so they are what opens the create screen there.
  { webPath: '/organizations/new', appPath: '/(app)/(tabs)/(3_profile)/organization/create' },
  { webPath: '/organizations/create', appPath: '/(app)/(tabs)/(3_profile)/organization/create' },
  // The bare organization route: the web dashboard, and where an accepted
  // invitation lands (`apps/web` redirects to `/organizations/<id>`). Exactly
  // one segment — every deeper `/organizations/<id>/…` page without a row of
  // its own above (SSO, guardrails, request logs, payment details, …) is
  // web-only, so those links stay in the browser. The row is one segment for
  // the runtime matcher and for iOS; on iOS `*` crosses `/`, hence
  // `excludeDeeperAasaPaths`. Android's `pathPattern` is a simple glob (`.`
  // any character, `*` zero or more of the preceding character) with no
  // character classes, so no Android filter can say "exactly one segment": the
  // row emits no Android filter, `/organizations/<id>` opens in the browser on
  // Android, the literal create rows above carry their own filters, and every
  // app-owned nested organization row keeps its filter. The exclusions stay so
  // a deeper `/organizations/new/…` page still falls through to the browser
  // instead of opening an organization screen for the id `new`.
  {
    webPath: '/organizations/*',
    appPath: '/(app)/(tabs)/(3_profile)/organization/<1>',
    exclusions: ['new', 'create'],
    excludeDeeperAasaPaths: true,
    omitAndroidPathPattern: true,
  },
  // Provider rows BEFORE the GitHub row: `/pr-review/gitlab/x/123` has the
  // same segment count as a GitHub PR path, and the literal platform segment
  // must win over the GitHub wildcards. The GitHub row stays byte-identical
  // to the one that shipped before multi-provider review.
  {
    webPath: '/pr-review/gitlab/**',
    appPath: '/(app)/pr-review/gitlab/<1>',
  },
  {
    webPath: '/pr-review/bitbucket/**',
    appPath: '/(app)/pr-review/bitbucket/<1>',
  },
  { webPath: '/pr-review/*/*/*', appPath: '/(app)/pr-review/<1>/<2>/<3>' },
  // A public session share. The token is one opaque capability segment, and the
  // app shows it read-only. Appended last so no earlier row's capture changes.
  { webPath: '/s/*', appPath: '/(app)/shared/<1>' },
] as const;

/** Canonical Kilo web host shared by URL parsing and link generation. */
export const KILO_WEB_HOST = 'app.kilo.ai';

/** Canonical Kilo web origin shared by URL parsing and link generation. */
export const KILO_WEB_ORIGIN = `https://${KILO_WEB_HOST}`;

type ParsedKiloWebUrl = {
  /** Normalised web pathname; same result as `parseKiloWebPath`. */
  readonly webPath: string;
  /** Raw query substring (after `?`, before `#`), or `null` when absent. */
  readonly query: string | null;
};

/**
 * Full URL → normalised web pathname plus the raw query in one split.
 * Host/scheme guard lives here only. Returns `null` for anything that is not
 * ours. Never throws.
 *
 * Prefer plain string parsing — Hermes does not guarantee full WHATWG URL.
 */
export function parseKiloWebUrl(raw: string): ParsedKiloWebUrl | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }

  const trimmed = raw.trim();
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd <= 0) {
    return null;
  }

  const scheme = trimmed.slice(0, schemeEnd).toLowerCase();
  const afterScheme = trimmed.slice(schemeEnd + 3);

  const queryStart = afterScheme.indexOf('?');
  const hashStart = afterScheme.indexOf('#');
  const pathEnd = Math.min(
    queryStart >= 0 ? queryStart : afterScheme.length,
    hashStart >= 0 ? hashStart : afterScheme.length
  );
  const pathPart = afterScheme.slice(0, pathEnd);

  let webPath: string | null;
  if (scheme === 'https' || scheme === 'http') {
    webPath = parseHttpsPath(pathPart);
  } else if (scheme === 'kiloapp') {
    webPath = parseKiloappPath(pathPart);
  } else {
    return null;
  }

  if (webPath === null) {
    return null;
  }

  // A fragment before the query owns everything after it: a `?` inside the
  // fragment is fragment text, not a query parameter.
  const queryEnd = hashStart >= 0 ? hashStart : afterScheme.length;
  const query =
    queryStart >= 0 && queryStart < queryEnd ? afterScheme.slice(queryStart + 1, queryEnd) : null;
  return { webPath, query };
}

/**
 * Full URL → normalised web pathname. Host/scheme guard lives here only.
 * Returns `null` for anything that is not ours. Never throws.
 */
export function parseKiloWebPath(raw: string): string | null {
  return parseKiloWebUrl(raw)?.webPath ?? null;
}

function parseHttpsPath(authorityAndPath: string): string | null {
  // authorityAndPath is "host[:port]/path..."
  if (authorityAndPath.length === 0) {
    return null;
  }

  const slash = authorityAndPath.indexOf('/');
  const authority = slash < 0 ? authorityAndPath : authorityAndPath.slice(0, slash);
  const pathPart = slash < 0 ? '' : authorityAndPath.slice(slash);

  // `https://app.kilo.ai:pass@evil.com/x` puts a foreign host after the first
  // `:` — an authority carrying userinfo is never ours.
  if (authority.includes('@')) {
    return null;
  }

  // Strip optional port for host comparison; a port is digits only.
  const colon = authority.indexOf(':');
  const host = (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
  if (colon >= 0 && !/^\d{1,5}$/.test(authority.slice(colon + 1))) {
    return null;
  }

  if (host !== KILO_WEB_HOST) {
    return null;
  }

  return normalisePathname(pathPart.length === 0 ? '/' : pathPart);
}

/**
 * kiloapp:// forms (OS delivery varies):
 * - kiloapp:///profile          (empty host) → /profile
 * - kiloapp://profile           (host = first segment) → /profile
 * - kiloapp://app.kilo.ai/profile → /profile
 * - kiloapp://code-reviews/abc  (non-app host) → /code-reviews/abc
 */
function parseKiloappPath(authorityAndPath: string): string | null {
  // Empty everything: "kiloapp://" → authorityAndPath === ""
  if (authorityAndPath.length === 0) {
    return null;
  }

  // Triple-slash form leaves a leading "/" (empty host): "/profile" or "/"
  if (authorityAndPath.startsWith('/')) {
    return normalisePathname(authorityAndPath);
  }

  const slash = authorityAndPath.indexOf('/');
  const hostPart = slash < 0 ? authorityAndPath : authorityAndPath.slice(0, slash);
  const pathPart = slash < 0 ? '' : authorityAndPath.slice(slash);

  if (hostPart.length === 0) {
    return normalisePathname(pathPart.length === 0 ? '/' : pathPart);
  }

  if (hostPart.toLowerCase() === KILO_WEB_HOST) {
    return normalisePathname(pathPart.length === 0 ? '/' : pathPart);
  }

  const combined = `/${hostPart}${pathPart}`;
  return normalisePathname(combined);
}

/** Strip exactly one trailing `/` (except bare `/`). */
function normalisePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

/**
 * Pure table lookup on an already-normalised pathname.
 * `null` = unmapped or excluded.
 */
export function webPathToAppPath(webPath: string): string | null {
  for (const route of UNIVERSAL_LINK_ROUTES) {
    const captures = matchPattern(route.webPath, webPath);
    if (captures === null) {
      continue;
    }

    if (route.exclusions && route.exclusions.length > 0) {
      const finalCapture = captures[captures.length - 1];
      if (finalCapture !== undefined && route.exclusions.includes(finalCapture)) {
        return null;
      }
    }

    return substituteCaptures(route.appPath, captures);
  }

  return null;
}

/**
 * Match `pattern` against `path`. Both are absolute pathnames.
 * `*` matches exactly one non-empty segment. A trailing `**` matches
 * one-or-more tail segments, captured as one `/`-joined value.
 * Returns captures or null.
 */
function matchPattern(pattern: string, path: string): string[] | null {
  const patternSegments = splitSegments(pattern);
  const pathSegments = splitSegments(path);
  const hasTail = patternSegments.at(-1) === '**';
  const fixed = hasTail ? patternSegments.slice(0, -1) : patternSegments;

  if (hasTail ? pathSegments.length < fixed.length + 1 : pathSegments.length !== fixed.length) {
    return null;
  }

  const captures: string[] = [];

  for (const [i, pSeg] of fixed.entries()) {
    const pathSeg = pathSegments[i];
    if (pathSeg === undefined) {
      // Unreachable: the length checks above bound the loop.
      return null;
    }

    if (pSeg === '*') {
      if (pathSeg.length === 0) {
        return null;
      }
      captures.push(pathSeg);
      continue;
    }

    if (pSeg !== pathSeg) {
      return null;
    }
  }

  if (hasTail) {
    captures.push(pathSegments.slice(fixed.length).join('/'));
  }

  return captures;
}

function splitSegments(pathname: string): string[] {
  // "/a/b" → ["a","b"]; "/" → []; "" → []
  if (pathname === '/' || pathname === '') {
    return [];
  }
  const stripped = pathname.startsWith('/') ? pathname.slice(1) : pathname;
  // Do not collapse empty segments from double slashes — leave them so
  // "/profile//" (after one trailing-slash strip → "/profile/") fails to match.
  return stripped.split('/');
}

/**
 * Single pass over the template: already-inserted capture text is never
 * rescanned, so a captured segment — external input — always lands verbatim.
 * A per-capture `replaceAll` loop would both run ECMA-262 GetSubstitution on
 * `$` patterns in the capture and re-replace a literal `<n>` inserted by an
 * earlier pass.
 */
function substituteCaptures(appPath: string, captures: string[]): string {
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < appPath.length) {
    const open = appPath.indexOf('<', cursor);
    if (open < 0) {
      break;
    }
    const close = appPath.indexOf('>', open);
    if (close < 0) {
      break;
    }

    const token = appPath.slice(open + 1, close);
    const n = Number.parseInt(token, 10);
    const capture = String(n) === token && n >= 1 ? captures[n - 1] : undefined;
    if (capture === undefined) {
      // Not a known placeholder — keep the text verbatim and move past it.
      parts.push(appPath.slice(cursor, close + 1));
      cursor = close + 1;
      continue;
    }

    parts.push(appPath.slice(cursor, open), capture);
    cursor = close + 1;
  }

  parts.push(appPath.slice(cursor));
  return parts.join('');
}

/**
 * Parsed URL → Expo Router group href (or null). Shared with resume-link so
 * routing and resume links cannot drift.
 */
export function resolveIncomingUrlFromParsed(
  parsed: { readonly webPath: string } | null
): string | null {
  return parsed === null ? null : webPathToAppPath(parsed.webPath);
}

/** Single entry point: raw URL → Expo Router group href (or null). */
export function resolveIncomingUrl(raw: string): string | null {
  return resolveIncomingUrlFromParsed(parseKiloWebUrl(raw));
}

export type AasaComponent = {
  '/': string;
  exclude?: boolean;
};

/**
 * Compile the table to Apple AASA `components` entries.
 * Exclusion components are emitted immediately BEFORE their row.
 */
export function aasaComponents(): AasaComponent[] {
  const components: AasaComponent[] = [];

  for (const route of UNIVERSAL_LINK_ROUTES) {
    if (route.exclusions) {
      for (const exclusion of route.exclusions) {
        components.push({
          '/': patternWithFinalWildcardReplaced(route.webPath, exclusion),
          exclude: true,
        });
      }
    }
    if (route.excludeDeeperAasaPaths) {
      components.push({ '/': `${route.webPath}/*`, exclude: true });
    }
    components.push({ '/': route.webPath });
  }

  return components;
}

/** Replace the rightmost `*` in a pattern with a concrete segment value. */
function patternWithFinalWildcardReplaced(pattern: string, value: string): string {
  const idx = pattern.lastIndexOf('*');
  if (idx < 0) {
    return pattern;
  }
  return pattern.slice(0, idx) + value + pattern.slice(idx + 1);
}

/**
 * Compile the table to Android `pathPattern` strings.
 * Each `*` or `**` segment becomes `.*`. `pathPattern` is a simple glob, not a
 * regular expression: `.` matches any one character and `*` means zero or more
 * of the preceding character, so `.*` crosses `/` and one filter covers the
 * whole subtree. A row that must stay one segment declares
 * `omitAndroidPathPattern` and contributes nothing. Android cannot express
 * exclusions either — the runtime matcher (`webPathToAppPath` /
 * `resolveIncomingUrl`) is the exclusion enforcement.
 */
export function androidPathPatterns(): string[] {
  return UNIVERSAL_LINK_ROUTES.filter(route => route.omitAndroidPathPattern !== true).map(route =>
    route.webPath
      .split('/')
      .map(seg => (seg === '*' || seg === '**' ? '.*' : seg))
      .join('/')
  );
}
