import type { CloudflareDeployGrant } from '../policy/schema';

type PermissionGroup = CloudflareDeployGrant['permissionGroups'][number];

/**
 * Every field of a deploy grant classified by whether it carries privilege a minted token holds.
 * `coverage` fields move both the minted-token fingerprint and the policy snapshot key; `snapshot`
 * fields carry only policy identity, limits or lifetime and move only the policy snapshot key.
 * The schema is the canonical source: adding a field to `CloudflareDeployGrantSchema` fails type
 * checking here until it is classified.
 */
export const DEPLOY_GRANT_FIELD_ROLE = {
  grant: 'snapshot',
  permissionSet: 'snapshot',
  permissionGroups: 'coverage',
  zones: 'coverage',
  intendedScripts: 'coverage',
  scriptTags: 'coverage',
  permissionGroupsByScript: 'coverage',
  zonesByScript: 'coverage',
  allowAllScripts: 'coverage',
  intendedRoutes: 'coverage',
  intendedRoutesByScript: 'coverage',
  ttlSeconds: 'snapshot',
  maxActive: 'snapshot',
  maxPerHour: 'snapshot',
  maxPerRun: 'snapshot',
} as const satisfies Record<keyof CloudflareDeployGrant, 'coverage' | 'snapshot'>;

type FieldKeysWithRole<R extends 'coverage' | 'snapshot'> = {
  [K in keyof typeof DEPLOY_GRANT_FIELD_ROLE]: (typeof DEPLOY_GRANT_FIELD_ROLE)[K] extends R
    ? K
    : never;
}[keyof typeof DEPLOY_GRANT_FIELD_ROLE];
export type CoverageField = FieldKeysWithRole<'coverage'>;
export type SnapshotField = Exclude<keyof CloudflareDeployGrant, CoverageField>;

type BaseCoverageField = 'permissionGroups' | 'zones' | 'intendedScripts' | 'intendedRoutes';
type TailCoverageField = Exclude<CoverageField, BaseCoverageField>;

/**
 * The privilege-bearing fields of a deploy grant, in the canonical order both the policy snapshot
 * hash and the minted-token fingerprint derive from. Limits, lifetime and the permission-set name
 * carry no privilege a minted token holds, so they stay out. Declaration order is not coverage:
 * every list is sorted.
 */
export type NormalizedDeployGrantCoverage = {
  permissionGroups: [id: string, scope: string, name: string][];
  zones: string[];
  intendedScripts: string[];
  intendedRoutes: string[];
  scriptTags?: [script: string, tag: string][];
  allowAllScripts: boolean;
  intendedRoutesByScript?: [script: string, patterns: string[]][];
  permissionGroupsByScript?: [script: string, groupIds: string[]][];
  zonesByScript?: [script: string, zoneIds: string[]][];
};

function sortScriptLists<T>(record: Readonly<Record<string, readonly T[]>>): [string, T[]][] {
  return Object.entries(record)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([script, values]): [string, T[]] => [script, [...values].sort()]);
}

function normalizePermissionGroup(group: PermissionGroup): [string, string, string] {
  const fields: Record<keyof PermissionGroup, string> = {
    id: group.id,
    name: group.name,
    scope: group.scope,
  };
  return [fields.id, fields.scope, fields.name];
}

type KeysMatch<A extends PropertyKey, B extends PropertyKey> =
  Exclude<A, B> extends never ? (Exclude<B, A> extends never ? true : false) : false;

const COVERAGE_NORMALIZERS = {
  permissionGroups: grant =>
    [...grant.permissionGroups]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(normalizePermissionGroup),
  zones: grant => [...grant.zones].sort(),
  intendedScripts: grant => [...grant.intendedScripts].sort(),
  intendedRoutes: grant => [...grant.intendedRoutes].sort(),
  scriptTags: grant =>
    grant.scriptTags === undefined
      ? undefined
      : Object.entries(grant.scriptTags)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([script, tag]): [string, string] => [script, tag]),
  allowAllScripts: grant => grant.allowAllScripts === true,
  intendedRoutesByScript: grant =>
    grant.intendedRoutesByScript === undefined
      ? undefined
      : sortScriptLists(grant.intendedRoutesByScript),
  permissionGroupsByScript: grant =>
    grant.permissionGroupsByScript === undefined
      ? undefined
      : sortScriptLists(grant.permissionGroupsByScript),
  zonesByScript: grant =>
    grant.zonesByScript === undefined ? undefined : sortScriptLists(grant.zonesByScript),
} satisfies KeysMatch<CoverageField, keyof NormalizedDeployGrantCoverage> extends true
  ? {
      [K in CoverageField & keyof NormalizedDeployGrantCoverage]: (
        grant: CloudflareDeployGrant
      ) => NormalizedDeployGrantCoverage[K];
    }
  : never;

export function normalizeDeployGrantCoverage(
  grant: CloudflareDeployGrant
): NormalizedDeployGrantCoverage {
  const entries: [string, unknown][] = [];
  for (const [field, normalize] of Object.entries(COVERAGE_NORMALIZERS)) {
    const value = normalize(grant);
    if (value !== undefined) entries.push([field, value]);
  }
  return Object.fromEntries(entries) as NormalizedDeployGrantCoverage;
}

const TAIL_FIELD_FORMAT = {
  scriptTags: coverage =>
    coverage.scriptTags === undefined ? '' : `:tags:${JSON.stringify(coverage.scriptTags)}`,
  allowAllScripts: coverage => (coverage.allowAllScripts ? ':allScripts' : ''),
  intendedRoutesByScript: coverage =>
    coverage.intendedRoutesByScript === undefined
      ? ''
      : `:routesByScript:${JSON.stringify(coverage.intendedRoutesByScript)}`,
  permissionGroupsByScript: coverage =>
    coverage.permissionGroupsByScript === undefined
      ? ''
      : `:groupsByScript:${JSON.stringify(coverage.permissionGroupsByScript)}`,
  zonesByScript: coverage =>
    coverage.zonesByScript === undefined
      ? ''
      : `:zonesByScript:${JSON.stringify(coverage.zonesByScript)}`,
} satisfies {
  [K in TailCoverageField]: (coverage: NormalizedDeployGrantCoverage) => string;
};

/**
 * The optional suffix both fingerprint paths append after the grant's base lists, shared so the
 * coverage hash and the policy snapshot hash cannot drift apart. Must stay byte-stable.
 */
export function deployGrantCoverageTail(coverage: NormalizedDeployGrantCoverage): string {
  return Object.values(TAIL_FIELD_FORMAT)
    .map(format => format(coverage))
    .join('');
}

const SNAPSHOT_PREFIX_FORMAT = {
  grant: grant => grant.grant,
  permissionSet: grant => grant.permissionSet,
  ttlSeconds: grant => String(grant.ttlSeconds),
  maxActive: grant => String(grant.maxActive),
  maxPerHour: grant => String(grant.maxPerHour),
} satisfies Partial<Record<SnapshotField, (grant: CloudflareDeployGrant) => string>>;

type SnapshotSuffixField = Exclude<SnapshotField, keyof typeof SNAPSHOT_PREFIX_FORMAT>;

const SNAPSHOT_SUFFIX_FORMAT = {
  maxPerRun: grant => (grant.maxPerRun === undefined ? '' : `:run${grant.maxPerRun}`),
} satisfies {
  [K in SnapshotSuffixField]: (grant: CloudflareDeployGrant) => string;
};

type SerializedDeployGrantCoverage = {
  zonesKey: string;
  /** JSON tuples, never a delimiter join: a group name may embed `+id:scope:name` text. */
  groupsJson: string;
  zonesJson: string;
  scriptsJson: string;
  routesJson: string;
  tail: string;
};

/**
 * The one serializer for a grant's coverage fields. Both the minted-token fingerprint and the
 * policy snapshot key render its output, so adding or removing a coverage field moves both hashes
 * together. Must stay byte-stable.
 */
function serializeDeployGrantCoverage(grant: CloudflareDeployGrant): SerializedDeployGrantCoverage {
  const coverage = normalizeDeployGrantCoverage(grant);
  return {
    zonesKey: coverage.zones.join('+'),
    groupsJson: JSON.stringify(coverage.permissionGroups),
    zonesJson: JSON.stringify(coverage.zones),
    scriptsJson: JSON.stringify(coverage.intendedScripts),
    routesJson: JSON.stringify(coverage.intendedRoutes),
    tail: deployGrantCoverageTail(coverage),
  };
}

/**
 * The canonical text whose SHA-256 fingerprints a grant's compiled coverage. Must stay
 * byte-stable for stored fingerprints.
 */
export function deployGrantCoverageSource(grant: CloudflareDeployGrant): string {
  const coverage = serializeDeployGrantCoverage(grant);
  return `${coverage.groupsJson}:${coverage.zonesJson}:${coverage.scriptsJson}:${coverage.routesJson}${coverage.tail}`;
}

/**
 * The deploy-grant entry in a policy snapshot's dynamic keys. Carries the non-privilege fields
 * alongside the shared coverage serialization, and must stay byte-stable for stored snapshots.
 */
export function deployGrantSnapshotKey(grant: CloudflareDeployGrant): string {
  const coverage = serializeDeployGrantCoverage(grant);
  const prefix = Object.values(SNAPSHOT_PREFIX_FORMAT)
    .map(format => format(grant))
    .join(':');
  const suffix = Object.values(SNAPSHOT_SUFFIX_FORMAT)
    .map(format => format(grant))
    .join('');
  return `${prefix}:${coverage.groupsJson}:${coverage.zonesKey}:${coverage.scriptsJson}:${coverage.routesJson}${suffix}${coverage.tail}`;
}
