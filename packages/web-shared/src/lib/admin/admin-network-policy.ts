import { isIP } from 'node:net';
import * as z from 'zod';

/**
 * The admin network allowlist: one environment value, one parser, one set of
 * edge path patterns. The in-app guard (`admin-network.ts`), the Vercel
 * Firewall rule script and the pre-build deployment check all read from here,
 * so the layers cannot disagree on what the list means or which paths it
 * protects.
 *
 * Kept free of `server-only` and process environment reads so the scripts can
 * import it outside Next.js.
 */

export type AdminNetworkFamily = 'ipv4' | 'ipv6';

export type AdminNetworkEntry = {
  family: AdminNetworkFamily;
  address: string;
  /** Null for a single address. */
  prefix: number | null;
};

const IPV4_MAPPED_IPV6 = /^(?:::|(?:0{1,4}:){5})ffff:(.+)$/i;
const IPV4_MAPPED_HEX_TAIL = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

/**
 * The IPv4 address an IPv4-mapped IPv6 address (`::ffff:192.0.2.1`,
 * `::ffff:c000:201`) carries, or null for any other address.
 */
function ipv4FromMappedIpv6(address: string): string | null {
  const tail = IPV4_MAPPED_IPV6.exec(address)?.[1];
  if (tail === undefined) return null;
  if (isIP(tail) === 4) return tail;
  const hex = IPV4_MAPPED_HEX_TAIL.exec(tail);
  if (!hex) return null;
  const high = Number.parseInt(hex[1] ?? '', 16);
  const low = Number.parseInt(hex[2] ?? '', 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * Family and address to check a client address under. An IPv4-mapped IPv6
 * address is checked as the IPv4 address it carries, so an IPv4 entry covers
 * it. Null when the value is not an IP address.
 */
export function normalizeClientAddress(
  value: string
): { family: AdminNetworkFamily; address: string } | null {
  const version = isIP(value);
  if (version === 4) return { family: 'ipv4', address: value };
  if (version !== 6) return null;
  const mapped = ipv4FromMappedIpv6(value);
  return mapped === null ? { family: 'ipv6', address: value } : { family: 'ipv4', address: mapped };
}

const PREFIX_DIGITS = /^\d{1,3}$/;

/** The address as 8-bit (IPv4) or 16-bit (IPv6) units, most significant first. */
function addressUnits(family: AdminNetworkFamily, address: string): number[] {
  if (family === 'ipv4') return address.split('.').map(Number);
  const groups = (text: string | undefined) =>
    text === undefined || text === ''
      ? []
      : text.split(':').flatMap(group => {
          if (!group.includes('.')) return [Number.parseInt(group, 16)];
          const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const [headText, tailText] = address.split('::');
  const head = groups(headText);
  const tail = groups(tailText);
  return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function hasHostBits(family: AdminNetworkFamily, address: string, prefix: number): boolean {
  const unitBits = family === 'ipv4' ? 8 : 16;
  return addressUnits(family, address).some((unit, index) => {
    const networkBits = Math.min(Math.max(prefix - index * unitBits, 0), unitBits);
    return (unit & ((1 << (unitBits - networkBits)) - 1)) !== 0;
  });
}

type EntryParse = { ok: true; entry: AdminNetworkEntry } | { ok: false; message: string };

const NOT_AN_ADDRESS = 'not an IP address or CIDR range';

function parseEntry(text: string): EntryParse {
  const slash = text.indexOf('/');
  const addressText = slash === -1 ? text : text.slice(0, slash);
  const prefixText = slash === -1 ? null : text.slice(slash + 1);
  // A zone index (`fe80::1%eth0`) names a local interface, never a client.
  const address = addressText.includes('%') ? null : normalizeClientAddress(addressText);
  if (address === null) return { ok: false, message: NOT_AN_ADDRESS };
  if (prefixText === null) return { ok: true, entry: { ...address, prefix: null } };
  if (!PREFIX_DIGITS.test(prefixText)) return { ok: false, message: NOT_AN_ADDRESS };

  let prefix = Number(prefixText);
  if (address.family === 'ipv4' && isIP(addressText) === 6) {
    // A mapped IPv6 range covers IPv4 space only from /96 on.
    if (prefix < 96 || prefix > 128) return { ok: false, message: NOT_AN_ADDRESS };
    prefix -= 96;
  } else if (prefix > (address.family === 'ipv4' ? 32 : 128)) {
    return { ok: false, message: NOT_AN_ADDRESS };
  }
  // `192.0.2.10/24` usually means a typo in either half; refuse to guess.
  if (hasHostBits(address.family, address.address, prefix)) {
    return { ok: false, message: 'host bits set' };
  }
  return { ok: true, entry: { ...address, prefix } };
}

const adminNetworkEntrySchema = z
  .string()
  .trim()
  .transform((text, ctx) => {
    const parsed = parseEntry(text);
    if (!parsed.ok) {
      // The entry itself stays out of the message: the list is internal data
      // and this message reaches deployment logs.
      ctx.addIssue({ code: 'custom', message: parsed.message });
      return z.NEVER;
    }
    return parsed.entry;
  });

/**
 * `ADMIN_ALLOWED_NETWORKS`: comma-separated IPv4/IPv6 addresses and CIDR
 * ranges. One invalid or empty entry rejects the whole value, so a typo can
 * never silently narrow or widen the list.
 */
export const adminAllowedNetworksSchema = z
  .string()
  .transform(value => value.split(','))
  .pipe(z.array(adminNetworkEntrySchema));

export type AdminAllowedNetworksParse =
  | { kind: 'empty' }
  | { kind: 'invalid'; message: string }
  | { kind: 'valid'; entries: AdminNetworkEntry[] };

export function parseAdminAllowedNetworks(value: string | undefined): AdminAllowedNetworksParse {
  if (value === undefined || value.trim() === '') return { kind: 'empty' };
  const result = adminAllowedNetworksSchema.safeParse(value);
  if (result.success) return { kind: 'valid', entries: result.data };
  const message = result.error.issues
    .map(issue => {
      const index = issue.path[0];
      return typeof index === 'number' ? `entry ${index + 1}: ${issue.message}` : issue.message;
    })
    .join('; ');
  return { kind: 'invalid', message };
}

export type AdminAllowedNetworksDeploymentCheck =
  | { kind: 'skipped' }
  | { kind: 'valid' }
  | { kind: 'refused'; message: string };

/**
 * The check `apps/web` runs before `next build`, so a deployment without a
 * usable list fails its build instead of shipping a guard that refuses every
 * admin. Only a Vercel deployment build is checked (`VERCEL` set, `VERCEL_ENV`
 * `production` or `preview`; staging is a preview target): local, CI and
 * `vercel build` development builds legitimately have no list. The message
 * names the variable and entry positions only, never an entry, because build
 * logs are widely readable.
 */
export function checkAdminAllowedNetworksForDeployment(
  env: Readonly<Record<string, string | undefined>>
): AdminAllowedNetworksDeploymentCheck {
  if (!env.VERCEL || (env.VERCEL_ENV !== 'production' && env.VERCEL_ENV !== 'preview')) {
    return { kind: 'skipped' };
  }
  const parsed = parseAdminAllowedNetworks(env.ADMIN_ALLOWED_NETWORKS);
  if (parsed.kind === 'empty') {
    return {
      kind: 'refused',
      message: `ADMIN_ALLOWED_NETWORKS is unset or empty for the ${env.VERCEL_ENV} environment; every admin request would be refused.`,
    };
  }
  if (parsed.kind === 'invalid') {
    return {
      kind: 'refused',
      message: `ADMIN_ALLOWED_NETWORKS is invalid (${parsed.message}); every admin request would be refused.`,
    };
  }
  return { kind: 'valid' };
}

export function formatAdminNetworkEntry(entry: AdminNetworkEntry): string {
  return entry.prefix === null ? entry.address : `${entry.address}/${entry.prefix}`;
}

/**
 * tRPC namespaces in which every procedure requires Kilo admin, matched by
 * prefix. A namespace that mixes in organization-member or owner procedures
 * must never be listed: the edge would refuse their batches off the corporate
 * network.
 */
export const ADMIN_ONLY_TRPC_NAMESPACES = [
  'admin.',
  'organizations.admin.',
  'codeIndexing.admin.',
  'codingPlans.admin',
  'debug.',
] as const;

/**
 * Kilo-admin procedures inside mixed namespaces, matched by exact name. Each
 * is called only by a Kilo admin, from admin UI or an admin-only control, and
 * never batched with a non-admin call. `privileged-inventory.test.ts` checks
 * both lists against the router in both directions.
 */
export const ADMIN_ONLY_TRPC_PROCEDURES = [
  'organizations.reviewAgent.triggerBitbucketCodeReview',
  'organizations.seatPurchases',
  'organizations.sso.addSsoDomain',
  'organizations.sso.createConfig',
  'organizations.sso.deleteConfig',
  'organizations.sso.generateAdminPortalLink',
  'organizations.sso.removeSsoDomain',
  'organizations.updatePlan',
  'organizations.updateSeatsRequired',
  'test.adminHello',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ADMIN_PAGE_PATH_PATTERN = '^/admin(?:/|$)';

// A tRPC batch joins procedure names with commas in one path segment
// (`/api/trpc/user.getMe,admin.users.list`); a client may percent-encode them.
// The batch prefix stops at `?` so a query string can never name a procedure.
// The fetch adapter trims one trailing slash, so a name may carry one before
// the query string or the path end.
const ADMIN_TRPC_PATH_PATTERN =
  '^/api/trpc/(?:[^/?]*(?:,|%2[cC]))?' +
  `(?:${ADMIN_ONLY_TRPC_NAMESPACES.map(escapeRegExp).join('|')}` +
  `|(?:${ADMIN_ONLY_TRPC_PROCEDURES.map(escapeRegExp).join('|')})(?:,|%2[cC]|/?\\?|/?$))`;

/** PCRE patterns for the Vercel Firewall `path` condition (op `re`). */
export const ADMIN_EDGE_PATH_PATTERNS = [ADMIN_PAGE_PATH_PATTERN, ADMIN_TRPC_PATH_PATTERN] as const;

// Vercel Firewall operators are case-insensitive; the in-app matcher agrees.
const ADMIN_EDGE_PATH_REGEXES = ADMIN_EDGE_PATH_PATTERNS.map(pattern => new RegExp(pattern, 'i'));
const ADMIN_PAGE_PATH_REGEX = ADMIN_EDGE_PATH_REGEXES[0];

const ADMIN_TRPC_PATH_PREFIX = '/api/trpc/';
// Vercel Firewall operators are case-insensitive and the membership check
// lowercases the request path, so the catalogue is compared in one case.
const ADMIN_TRPC_NAMESPACE_PREFIXES = ADMIN_ONLY_TRPC_NAMESPACES.map(namespace =>
  namespace.toLowerCase()
);
const ADMIN_TRPC_PROCEDURE_NAMES = ADMIN_ONLY_TRPC_PROCEDURES.map(procedure =>
  procedure.toLowerCase()
);

/**
 * Whether a decoded request path names an admin tRPC member. The client joins
 * procedure names with commas and the server trims a trailing slash from the
 * path it serves, so a member is the text between commas with its trailing
 * slashes removed. An encoded `?` or `/` inside a member decodes into the same
 * separators here, so no spelling can hide a member from the guard.
 */
export function isAdminTrpcPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (!lower.startsWith(ADMIN_TRPC_PATH_PREFIX)) return false;
  // A `?` reaching this function is path data (the wire query is stripped
  // before decoding), so the whole remainder names batch members.
  const segment = lower.slice(ADMIN_TRPC_PATH_PREFIX.length);
  return (
    segment
      .replace(/\/+$/, '')
      // A client may percent-encode the batch separator; both spellings name a
      // member boundary.
      .split(/,|%2c/)
      .some(member => {
        const name = member.replace(/\/+$/, '');
        return (
          ADMIN_TRPC_NAMESPACE_PREFIXES.some(namespace => name.startsWith(namespace)) ||
          ADMIN_TRPC_PROCEDURE_NAMES.some(procedure => name === procedure)
        );
      })
  );
}

/** Whether a decoded path names the admin console or one of its REST routes. */
export function isAdminPagePath(pathname: string): boolean {
  return ADMIN_PAGE_PATH_REGEX.test(pathname);
}

// A firewall pattern is matched against the path as sent, and the firewall
// cannot decode it. `/%61dmin/api/users` therefore misses the rule while the
// app router decodes it to `/admin/api/users`. Everything below decodes the
// path here instead, so the app's own guard can refuse what the edge rule
// misses.
const MAX_PERCENT_DECODE_ROUNDS = 8;
const MALFORMED_PERCENT = /%(?![0-9a-fA-F]{2})/;

// Next matches [id] before decoding it. Keep the slash in a legacy OAuth ID
// escaped so the proxy's x-pathname also has one segment for [id]. Require
// literal route segments everywhere else, including after the ID.
const LEGACY_OAUTH_USER_PATH =
  /^\/admin\/(?:api\/)?users\/oauth%2[Ff](?:google|github|gitlab)(?:%3[Aa]|:)[\w-]+(?:\/[\w-]+)*\/?$/;

/**
 * The path a request names once the runtime decodes it, or `malformed` for a
 * `%` the wire may not carry. Percent-encoding is decoded repeatedly, because
 * a proxy in front of the app may decode once before the app decodes again
 * (`%2561dmin` -> `%61dmin` -> `admin`). A `%` produced by decoding is a
 * literal, not a new sequence: decoding stops there rather than reporting a
 * malformed path. Backslashes and repeated separators are normalized the way
 * routing normalizes them.
 */
export type AdminPathCanonicalization =
  | { kind: 'canonical'; pathname: string; encoded: boolean }
  | { kind: 'malformed' };

export function canonicalAdminPath(rawPathname: string): AdminPathCanonicalization {
  if (MALFORMED_PERCENT.test(rawPathname)) return { kind: 'malformed' };
  if (LEGACY_OAUTH_USER_PATH.test(rawPathname)) {
    return { kind: 'canonical', pathname: rawPathname, encoded: false };
  }
  let pathname = rawPathname;
  let decodedOnce = false;
  for (let round = 0; round < MAX_PERCENT_DECODE_ROUNDS; round++) {
    if (!pathname.includes('%') || MALFORMED_PERCENT.test(pathname)) break;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      // Only the wire's own decode is authoritative. A later round is
      // speculative: `%25FF` decodes once to the literal `%FF`, which the
      // runtime serves as an ordinary path, so the failure ends decoding
      // instead of refusing the request.
      if (decodedOnce) break;
      return { kind: 'malformed' };
    }
    if (decoded === pathname) break;
    pathname = decoded;
    decodedOnce = true;
  }
  const normalized = pathname.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return { kind: 'canonical', pathname: normalized, encoded: normalized !== rawPathname };
}

/**
 * How an admin edge path arrives. `plain-admin` matches as sent, so the
 * firewall rule already covers it. `encoded-admin` only becomes an admin path
 * after decoding, so the firewall missed it and the proxy must refuse it.
 */
export type AdminEdgePathReachability =
  | { kind: 'plain-admin' }
  | { kind: 'encoded-admin' }
  | { kind: 'other' }
  | { kind: 'malformed' };

/** The wire pathname without its query string. */
function withoutQuery(pathname: string): string {
  const index = pathname.indexOf('?');
  return index === -1 ? pathname : pathname.slice(0, index);
}

/**
 * Whether a path reaches an admin surface, however it is spelled. Only the
 * wire's own `?` starts a query string; a `?` produced by decoding a `%3F` is
 * procedure-name data, so decoding happens after the query is removed.
 */
export function classifyAdminEdgePath(rawPathname: string): AdminEdgePathReachability {
  const wirePathname = withoutQuery(rawPathname);
  const canonical = canonicalAdminPath(wirePathname);
  if (canonical.kind === 'malformed') return { kind: 'malformed' };
  const wireIsAdmin = isAdminPagePath(wirePathname) || isAdminTrpcPath(wirePathname);
  const canonicalIsAdmin =
    isAdminPagePath(canonical.pathname) || isAdminTrpcPath(canonical.pathname);
  if (!wireIsAdmin && !canonicalIsAdmin) return { kind: 'other' };
  if (canonical.pathname === wirePathname) return { kind: 'plain-admin' };
  // A spelling whose canonical form differs only in the separators it names
  // (`/admin//api/…`, `/admin/api/%2e%2e/…`, a backslash or an encoded `/`)
  // would miss the privileged inventory's exact route match and fall back
  // to a weaker step-up class, so the edge refuses it even though its plain
  // `/admin` prefix already matched the firewall rule. A spelling the
  // firewall pattern matched as sent whose decoding changes no separator
  // (a tRPC batch member carrying `%3F`, an encoded letter in a segment) is
  // no evasion: it stays plain, and the proxy stamps its canonical form
  // for the inventory match downstream.
  const altersSeparators = /\/{2,}|\\|%(?:2f|5c|2e)/i.test(wirePathname);
  return !wireIsAdmin || altersSeparators ? { kind: 'encoded-admin' } : { kind: 'plain-admin' };
}

/**
 * A malformed path with only its valid `%XX` escapes decoded, repeatedly, and its separators
 * normalized, so one bad `%` elsewhere cannot hide an encoded admin prefix.
 */
function decodeValidEscapes(pathname: string): string {
  let decoded = pathname;
  for (let round = 0; round < MAX_PERCENT_DECODE_ROUNDS; round++) {
    const next = decoded.replace(/%([0-9a-fA-F]{2})/g, (_escape, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

function startsWithAdminPrefix(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return lower === '/admin' || lower.startsWith('/admin/') || lower.startsWith('/api/trpc');
}

/**
 * Whether a request path could name an admin surface. The proxy refuses a
 * malformed path only when it starts here; the app router answers every other
 * malformed path itself.
 */
export function isAdminEdgePrefix(rawPathname: string): boolean {
  const wirePathname = withoutQuery(rawPathname);
  if (startsWithAdminPrefix(wirePathname) || wirePathname.toLowerCase().startsWith('/admin%')) {
    return true;
  }
  const canonical = canonicalAdminPath(wirePathname);
  if (canonical.kind === 'malformed') {
    return startsWithAdminPrefix(decodeValidEscapes(wirePathname));
  }
  if (canonical.pathname === wirePathname) return false;
  return (
    isAdminPagePath(canonical.pathname) || canonical.pathname.toLowerCase().startsWith('/api/trpc')
  );
}

/** Whether a path reaches an admin surface, however it is spelled. */
export function isAdminEdgePath(pathname: string): boolean {
  const reachability = classifyAdminEdgePath(pathname);
  return reachability.kind === 'plain-admin' || reachability.kind === 'encoded-admin';
}

export const ADMIN_NETWORK_FIREWALL_RULE_NAME = 'Admin network allowlist';

/**
 * The Vercel Firewall custom rule for `vercel firewall rules add --json`:
 * deny a request to an admin path from an address outside the list. Groups
 * are OR'd and the conditions inside a group are AND'd.
 */
export function adminNetworkFirewallRule(entries: readonly AdminNetworkEntry[]) {
  const outsideAllowlist = {
    type: 'ip_address',
    op: 'ninc',
    value: entries.map(formatAdminNetworkEntry),
  } as const;
  return {
    name: ADMIN_NETWORK_FIREWALL_RULE_NAME,
    description: 'Deny admin paths outside ADMIN_ALLOWED_NETWORKS',
    active: true,
    conditionGroup: ADMIN_EDGE_PATH_PATTERNS.map(pattern => ({
      conditions: [{ type: 'path', op: 're', value: pattern } as const, outsideAllowlist],
    })),
    action: { mitigate: { action: 'deny' } },
  } as const;
}
