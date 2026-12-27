import * as z from 'zod';

// How Kilo clients may drive a browser for this organization's members: anything the
// member configured, the bundled Playwright browser only, or no browser tools at all.
// The single canonical list: packages/db builds its stored schema from this tuple and
// the audit detail validator derives its browser-policy tags from it.
export const ORGANIZATION_BROWSER_CONTROL_MODES = ['allow', 'playwright_only', 'off'] as const;

export type OrganizationBrowserControl = (typeof ORGANIZATION_BROWSER_CONTROL_MODES)[number];

export const MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS = 200;
const MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH = 2048;

const OrganizationBrowserControlSchema = z.enum(ORGANIZATION_BROWSER_CONTROL_MODES);

function parseHttpOrigin(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.pathname !== '/') {
    return null;
  }
  return url;
}

/**
 * The canonical origin for an allow-list entry, or null when the value is not a
 * bare http(s) origin. Clients grant `<class>:<origin>`, so a path or query in a
 * stored value would silently grant nothing usable.
 */
export function normalizeOrganizationBrowserOrigin(value: string): string | null {
  return parseHttpOrigin(value.trim())?.origin ?? null;
}

const OrganizationBrowserAllowedOriginSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)
  .refine(
    value => normalizeOrganizationBrowserOrigin(value) !== null,
    'Expected an http or https origin such as https://example.com'
  );

type OrganizationBrowserPolicy = {
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
};

const DEFAULT_ORGANIZATION_BROWSER_POLICY: OrganizationBrowserPolicy = {
  browserControl: 'allow',
  browserAllowedOrigins: [],
};

type OrganizationBrowserPolicyReport = {
  policy: OrganizationBrowserPolicy;
  /**
   * `unreadable` means a control mode is stored but no client can parse it, so the
   * policy is enforced as `off`. Settings surfaces use this to show the enforced
   * value and offer to repair it instead of re-sending the invalid one.
   */
  storedControl: 'absent' | 'readable' | 'unreadable';
};

type BrowserPolicyOrganization = { settings?: unknown };

function readField(settings: unknown, key: string): unknown {
  if (typeof settings !== 'object' || settings === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(settings, key)?.value;
}

/**
 * An absent control mode means the organization never set a policy, so the client
 * default applies. A stored but unreadable value fails closed: a policy nobody can
 * read must not grant browser access the organization may not have intended.
 */
function readControl(value: unknown): {
  browserControl: OrganizationBrowserControl;
  storedControl: OrganizationBrowserPolicyReport['storedControl'];
} {
  if (value === undefined) {
    return {
      browserControl: DEFAULT_ORGANIZATION_BROWSER_POLICY.browserControl,
      storedControl: 'absent',
    };
  }
  const parsed = OrganizationBrowserControlSchema.safeParse(value);
  return parsed.success
    ? { browserControl: parsed.data, storedControl: 'readable' }
    : { browserControl: 'off', storedControl: 'unreadable' };
}

/**
 * Origins are independent grants, so one unreadable entry drops only itself; the
 * rest of the list still applies. A missing or non-array value grants nothing. The
 * list stops at the stored maximum, which is also what a settings save accepts.
 */
function readOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const origins = new Set<string>();
  for (const entry of value) {
    if (origins.size >= MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
      break;
    }
    const parsed = OrganizationBrowserAllowedOriginSchema.safeParse(entry);
    if (!parsed.success) {
      continue;
    }
    const origin = normalizeOrganizationBrowserOrigin(parsed.data);
    if (origin !== null) {
      origins.add(origin);
    }
  }
  return [...origins];
}

/**
 * The policy every client applies, plus how the stored control mode read. The
 * settings column is jsonb, so each field is parsed on its own rather than as one
 * object: a damaged origin must not erase a readable control mode, and vice versa.
 */
export function inspectOrganizationBrowserPolicy(
  organization: BrowserPolicyOrganization
): OrganizationBrowserPolicyReport {
  const control = readControl(readField(organization.settings, 'browserControl'));
  return {
    policy: {
      browserControl: control.browserControl,
      browserAllowedOrigins: readOrigins(readField(organization.settings, 'browserAllowedOrigins')),
    },
    storedControl: control.storedControl,
  };
}

type OrganizationBrowserOriginLinesResult =
  | { kind: 'ok'; origins: string[] }
  | { kind: 'invalid'; entries: string[] }
  | { kind: 'too-many' };

/**
 * Parse the settings textarea's one-origin-per-line input into the normalized,
 * de-duplicated list the update procedure accepts. Invalid entries are returned
 * verbatim so the form can name them; an unreadable stored policy is repaired by
 * saving the parsed valid list.
 */
export function parseOrganizationBrowserOriginLines(
  text: string
): OrganizationBrowserOriginLinesResult {
  const entries = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  const invalid = entries.filter(
    entry => !OrganizationBrowserAllowedOriginSchema.safeParse(entry).success
  );
  if (invalid.length > 0) {
    return { kind: 'invalid', entries: invalid };
  }

  const origins = new Set<string>();
  for (const entry of entries) {
    const origin = normalizeOrganizationBrowserOrigin(entry);
    if (origin !== null) {
      origins.add(origin);
    }
  }
  if (origins.size > MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
    return { kind: 'too-many' };
  }

  return { kind: 'ok', origins: [...origins] };
}
