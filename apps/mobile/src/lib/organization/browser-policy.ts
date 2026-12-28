import { ORGANIZATION_BROWSER_CONTROL_MODES } from '@kilocode/app-shared/organizations';
import * as z from 'zod';

import { parseHttpUrlAuthority } from '@/lib/url-authority';
import { canonicalizeHttpUrlHost } from '@/lib/url-host-canonical';

export type OrganizationBrowserControl = (typeof ORGANIZATION_BROWSER_CONTROL_MODES)[number];

export const MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS = 200;
export const MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH = 2048;

type OrganizationBrowserPolicy = {
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
};

type OrganizationBrowserPolicyReport = {
  policy: OrganizationBrowserPolicy;
  /**
   * `unreadable` means a control mode is stored but no client can parse it, so the
   * policy is enforced as `off`. The form uses this to show the enforced value and
   * offer to repair it instead of re-sending the invalid one.
   */
  storedControl: 'absent' | 'readable' | 'unreadable';
};

type BrowserOriginsParseResult =
  | { kind: 'ok'; origins: string[] }
  | { kind: 'invalid'; entries: string[] }
  | { kind: 'too-many'; max: number };

const controlSchema = z.enum(ORGANIZATION_BROWSER_CONTROL_MODES);

const originEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)
  .refine(
    value => normalizeOrganizationBrowserOrigin(value) !== null,
    'Expected an http or https origin such as https://example.com'
  );

const settingsFieldsSchema = z.object({
  browserControl: z.unknown().optional(),
  browserAllowedOrigins: z.unknown().optional(),
});

const originListSchema = z.array(z.unknown());

function defaultPolicy(): OrganizationBrowserPolicy {
  return { browserControl: 'allow', browserAllowedOrigins: [] };
}

function parseHttpOrigin(value: string): string | null {
  const authority = parseHttpUrlAuthority(value);
  if (authority === null || authority.hasUserInfo) {
    return null;
  }
  const schemeEnd = value.indexOf('://');
  const remainder = value.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#]/);
  const path = authorityEnd === -1 ? '' : remainder.slice(authorityEnd);
  if (path !== '' && path !== '/') {
    return null;
  }
  const host = canonicalizeHttpUrlHost(authority);
  if (host === null) {
    return null;
  }
  return `${authority.protocol}://${host}`;
}

/**
 * The canonical origin for an allow-list entry, or null when the value is not a
 * bare http(s) origin. Clients grant `<class>:<origin>`, so a path or query in a
 * stored value would silently grant nothing usable.
 */
export function normalizeOrganizationBrowserOrigin(value: string): string | null {
  return parseHttpOrigin(value.trim());
}

/**
 * An absent control mode means the organization never set a policy, so the
 * client default applies. A stored but unreadable value fails closed: a policy
 * nobody can read must not grant browser access the organization may not have
 * intended.
 */
type StoredControlReport = {
  browserControl: OrganizationBrowserControl;
  storedControl: OrganizationBrowserPolicyReport['storedControl'];
};

function readControl(value: unknown): StoredControlReport {
  if (value === undefined) {
    return {
      browserControl: defaultPolicy().browserControl,
      storedControl: 'absent',
    };
  }
  const parsed = controlSchema.safeParse(value);
  return parsed.success
    ? { browserControl: parsed.data, storedControl: 'readable' }
    : { browserControl: 'off', storedControl: 'unreadable' };
}

/**
 * Origins are independent grants, so one unreadable entry drops only itself; the
 * rest of the list still applies. A missing or non-array value grants nothing.
 * The list stops at the stored maximum, which is also what a settings save
 * accepts.
 */
function readOrigins(value: unknown): string[] {
  const parsed = originListSchema.safeParse(value);
  if (!parsed.success) {
    return [];
  }
  const origins = new Set<string>();
  for (const entry of parsed.data) {
    if (origins.size >= MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
      break;
    }
    const valid = originEntrySchema.safeParse(entry);
    if (valid.success) {
      const origin = normalizeOrganizationBrowserOrigin(valid.data);
      if (origin !== null) {
        origins.add(origin);
      }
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
  settings: unknown
): OrganizationBrowserPolicyReport {
  const fields = settingsFieldsSchema.safeParse(settings);
  const control = readControl(fields.success ? fields.data.browserControl : undefined);
  return {
    policy: {
      browserControl: control.browserControl,
      browserAllowedOrigins: readOrigins(
        fields.success ? fields.data.browserAllowedOrigins : undefined
      ),
    },
    storedControl: control.storedControl,
  };
}

/**
 * Parse the allow-list editor's one-origin-per-line text with the same contract
 * the server accepts: trimmed non-empty lines, a bare http or https origin, at
 * most the stored maximum, deduplicated after normalization.
 */
export function parseOrganizationBrowserOrigins(text: string): BrowserOriginsParseResult {
  const entries = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  const invalid: string[] = [];
  const origins = new Set<string>();
  for (const entry of entries) {
    const parsed = originEntrySchema.safeParse(entry);
    if (!parsed.success) {
      invalid.push(entry);
    } else {
      const origin = normalizeOrganizationBrowserOrigin(parsed.data);
      if (origin !== null) {
        origins.add(origin);
      }
    }
  }
  if (invalid.length > 0) {
    return { kind: 'invalid', entries: invalid };
  }
  if (origins.size > MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
    return { kind: 'too-many', max: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS };
  }
  return { kind: 'ok', origins: [...origins] };
}
