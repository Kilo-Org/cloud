import type { CloudflareDeployGrant } from '../policy/schema';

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

export function normalizeDeployGrantCoverage(
  grant: CloudflareDeployGrant
): NormalizedDeployGrantCoverage {
  return {
    permissionGroups: [...grant.permissionGroups]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((group): [string, string, string] => [group.id, group.scope, group.name]),
    zones: [...grant.zones].sort(),
    intendedScripts: [...grant.intendedScripts].sort(),
    intendedRoutes: [...grant.intendedRoutes].sort(),
    ...(grant.scriptTags === undefined
      ? {}
      : {
          scriptTags: Object.entries(grant.scriptTags)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, tag]): [string, string] => [script, tag]),
        }),
    allowAllScripts: grant.allowAllScripts === true,
    ...(grant.intendedRoutesByScript === undefined
      ? {}
      : {
          intendedRoutesByScript: Object.entries(grant.intendedRoutesByScript)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, patterns]): [string, string[]] => [script, [...patterns].sort()]),
        }),
    ...(grant.permissionGroupsByScript === undefined
      ? {}
      : {
          permissionGroupsByScript: Object.entries(grant.permissionGroupsByScript)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, groupIds]): [string, string[]] => [script, [...groupIds].sort()]),
        }),
    ...(grant.zonesByScript === undefined
      ? {}
      : {
          zonesByScript: Object.entries(grant.zonesByScript)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, zoneIds]): [string, string[]] => [script, [...zoneIds].sort()]),
        }),
  };
}

/**
 * The optional suffix both fingerprint paths append after the grant's base lists, shared so the
 * coverage hash and the policy snapshot hash cannot drift apart. Must stay byte-stable.
 */
export function deployGrantCoverageTail(coverage: NormalizedDeployGrantCoverage): string {
  const tags =
    coverage.scriptTags === undefined ? '' : `:tags:${JSON.stringify(coverage.scriptTags)}`;
  const routesByScript =
    coverage.intendedRoutesByScript === undefined
      ? ''
      : `:routesByScript:${JSON.stringify(coverage.intendedRoutesByScript)}`;
  const groupsByScript =
    coverage.permissionGroupsByScript === undefined
      ? ''
      : `:groupsByScript:${JSON.stringify(coverage.permissionGroupsByScript)}`;
  const zonesByScript =
    coverage.zonesByScript === undefined
      ? ''
      : `:zonesByScript:${JSON.stringify(coverage.zonesByScript)}`;
  const allScripts = coverage.allowAllScripts ? ':allScripts' : '';
  return `${tags}${allScripts}${routesByScript}${groupsByScript}${zonesByScript}`;
}

type SerializedDeployGrantCoverage = {
  /** `id:scope:name` triplets joined by `+`, as the policy snapshot key spells them. */
  groupsKey: string;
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
    groupsKey: coverage.permissionGroups
      .map(([id, scope, name]) => `${id}:${scope}:${name}`)
      .join('+'),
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
  const perRun = grant.maxPerRun === undefined ? '' : `:run${grant.maxPerRun}`;
  return `${grant.grant}:${grant.permissionSet}:${grant.ttlSeconds}:${grant.maxActive}:${grant.maxPerHour}:${coverage.groupsKey}:${coverage.zonesKey}:${coverage.scriptsJson}:${coverage.routesJson}${perRun}${coverage.tail}`;
}
