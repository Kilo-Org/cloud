/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns -- the stored browser policy is untyped JSON decoded at this boundary */
import { ORGANIZATION_BROWSER_CONTROL_MODES } from '@kilocode/app-shared/organizations';

/** The browser access modes every Kilo client applies. */
export type OrganizationBrowserControl = (typeof ORGANIZATION_BROWSER_CONTROL_MODES)[number];

/** The stored maximum the settings save and every client enforce. */
export const MAX_BROWSER_ALLOWED_ORIGINS = 200;
export const MAX_BROWSER_ORIGIN_LENGTH = 2048;

type BrowserControlPolicy = Readonly<{
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
  controlUnreadable: boolean;
}>;

type BrowserOriginParseResult =
  | Readonly<{ ok: true; origins: string[] }>
  | Readonly<{ ok: false; reason: 'invalid-origin'; entries: string[] }>
  | Readonly<{ ok: false; reason: 'too-many-origins'; max: number }>;

const DEFAULT_BROWSER_CONTROL: OrganizationBrowserControl = 'allow';

function isBrowserControl(value: unknown): value is OrganizationBrowserControl {
  return (
    typeof value === 'string' && ORGANIZATION_BROWSER_CONTROL_MODES.some(mode => mode === value)
  );
}

function readField(settings: unknown, key: string): unknown {
  if (typeof settings !== 'object' || settings === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(settings, key)?.value;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The canonical origin for an allow-list entry, or null when the value is not a
 * bare http(s) origin. Clients grant `<class>:<origin>`, so a path or query in a
 * stored value would silently grant nothing usable.
 */
export function normalizeBrowserOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BROWSER_ORIGIN_LENGTH) {
    return null;
  }
  const url = parseUrl(trimmed);
  if (url === null) {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  if (
    url.href !== `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}` ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return null;
  }
  if (url.pathname !== '/') {
    return null;
  }
  return url.origin;
}

function readOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const origins = new Set<string>();
  for (const entry of value) {
    if (origins.size >= MAX_BROWSER_ALLOWED_ORIGINS) {
      break;
    }
    if (typeof entry === 'string') {
      const origin = normalizeBrowserOrigin(entry);
      if (origin !== null) {
        origins.add(origin);
      }
    }
  }
  return [...origins];
}

/**
 * The enforced policy plus whether a stored control mode could be read. The
 * settings column is untyped JSON, so the control and origins are read
 * separately: a damaged origin drops only itself, and an unreadable control
 * fails closed to `off` while flagging the setting for repair.
 */
export function inspectBrowserControlPolicy(settings: unknown): BrowserControlPolicy {
  const storedControl = readField(settings, 'browserControl');
  let browserControl: OrganizationBrowserControl = DEFAULT_BROWSER_CONTROL;
  let controlUnreadable = false;
  if (storedControl !== undefined) {
    if (isBrowserControl(storedControl)) {
      browserControl = storedControl;
    } else {
      browserControl = 'off';
      controlUnreadable = true;
    }
  }
  return {
    browserControl,
    browserAllowedOrigins: readOrigins(readField(settings, 'browserAllowedOrigins')),
    controlUnreadable,
  };
}

/**
 * Parse the editor's one-origin-per-line text. Invalid entries are named
 * together; duplicate spellings collapse to one normalized origin, and the
 * stored entry limit is enforced before saving.
 */
export function parseBrowserOriginLines(text: string): BrowserOriginParseResult {
  const entries = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  const invalid = entries.filter(entry => normalizeBrowserOrigin(entry) === null);
  if (invalid.length > 0) {
    return { ok: false, reason: 'invalid-origin', entries: invalid };
  }

  const origins = new Set<string>();
  for (const entry of entries) {
    const origin = normalizeBrowserOrigin(entry);
    if (origin !== null) {
      origins.add(origin);
    }
  }
  if (origins.size > MAX_BROWSER_ALLOWED_ORIGINS) {
    return { ok: false, reason: 'too-many-origins', max: MAX_BROWSER_ALLOWED_ORIGINS };
  }

  return { ok: true, origins: [...origins] };
}
