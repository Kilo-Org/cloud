import {
  CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS,
  CloudflareDeployScriptSchema,
  CloudflareTokenIdSchema,
  StsEnvironmentSchema,
  type AuditEvent,
  type DeployTokenLimitedReason,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.deploy-token/migrations';
import {
  deployTokenMintFailedEvent,
  deployTokenMintedEvent,
  deployTokenReapedEvent,
  deployTokenRevokedEvent,
  deployTokenScriptCheckFailedEvent,
  deployTokenUnexpectedDomainEvent,
  deployTokenUnexpectedRouteEvent,
  deployTokenUnexpectedScriptEvent,
  type DeployTokenAuditCaller,
  type DeployTokenDeleteCause,
  type DeployTokenDeletionResult,
} from '../audit/events';
import { AlarmTracker, AuditLog, isStalePastAlarm } from '../audit/log';
import {
  CloudflareTokens,
  cloudflareTime,
  type CloudflareTokenPolicy,
  type ListedCustomDomain,
  type ListedRoute,
  type ListedScript,
  type ListedToken,
  type ReturnedTokenPolicy,
} from '../cloudflare/client';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  DEPLOY_TOKEN_CREATE_MAX_RETRIES,
  DEPLOY_TOKEN_CREATE_RETRY_DELAY_MS,
  DEPLOY_TOKEN_CREATE_RETRY_MIN_BUDGET_MS,
  DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_CAP_MS,
  DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS,
  DEPLOY_TOKEN_DELETES_PER_ALARM,
  DEPLOY_TOKEN_DELETE_RETRY_CAP_MS,
  DEPLOY_TOKEN_DELETE_RETRY_MS,
  DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS,
  DEPLOY_TOKEN_MINT_BUDGET_MS,
  DEPLOY_TOKEN_PRUNE_INTERVAL_MS,
  DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_REVOKE_CHECK_MS,
  DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK,
  DEPLOY_TOKEN_ROW_RETENTION_MS,
  DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
  DEPLOY_TOKEN_SWEEP_PAGES_PER_ALARM,
  DEPLOY_TOKEN_SWEEP_PAGE_SIZE,
  DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS,
  DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS,
  MINTING_FOLDER,
  RELAY_RETRY_MS,
  type CloudflareDeployPins,
} from '../constants';
import * as schema from '../db/deploy-token-schema';
import { sha256Base64Url } from '../crypto/hash';
import { deployGrantCoverageSource } from '../deploy-tokens/grant-coverage';
import { selectDeployTokenScriptTags } from '../deploy-tokens/script-selection';
import { readConfig, type Env, type StsConfig } from '../env';
import { InfisicalClient } from '../infisical/client';
import { MintingSecretCache } from '../infisical/minting-secret-cache';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { policyIndex } from '../policy';
import { mintPolicyIdentityDigest, policyIdentityDigest, type PolicyIndex } from '../policy/load';
import { runWithRpcTraceContext, type RpcTraceContext } from '../trace';
import {
  CloudflareDeployGrantSchema,
  cloudflareDeployGrant,
  isPinnedInfraPlanPolicy,
  type CloudflareDeployGrant,
} from '../policy/schema';
import {
  AlarmRuns,
  consumeGithubOidcJti,
  ensureSchemaVersion,
  GithubHttpCallerSchema,
  errorName,
  retryAfterSeconds,
  runKey,
} from './common';
import { doCapabilityRefused } from './capability-auth';

export { deployGrantCoverageSource };

export type DeployTokenDatabase = DrizzleSqliteDODatabase<typeof schema>;
type DeployTokenRow = typeof schema.deployToken.$inferSelect;
type DeployTokenSweepRetryRow = typeof schema.deployTokenSweepRetry.$inferSelect;

const HOUR_MS = 60 * 60 * 1000;
/** Below Durable Object SQLite's 100 bound-parameter limit, with room for other bindings. */
const DEPLOY_TOKEN_LOOKUP_CHUNK_SIZE = 90;

/** What STS asks the deploy-token object for, after its policy check allowed the grant. */
export type DeployTokenMintRequest = {
  environment: string;
  policyIdentityDigest?: string;
  caller: DeployTokenAuditCaller;
  /** The policy's `cloudflare-deploy` entry, as loaded. */
  grant: CloudflareDeployGrant;
  /** The one Worker this job deploys, when it asks for a per-Worker scoped token. */
  script?: string;
  /** Single-use OIDC `jti` from the verified GitHub token, when present. */
  attestationJti?: string;
  /** Verified OIDC token `exp` (epoch seconds), used to bound the replay tombstone lifetime. */
  attestationExp?: number;
  /** When STS called this object (epoch milliseconds): the creation budget runs from here. */
  requestedAt: number;
};

const DeployTokenMintRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  policyIdentityDigest: z.string().length(43).optional(),
  caller: GithubHttpCallerSchema,
  grant: CloudflareDeployGrantSchema,
  script: CloudflareDeployScriptSchema.optional(),
  attestationJti: z.string().min(1).max(256).optional(),
  attestationExp: z.number().positive().optional(),
  requestedAt: z.number().int().positive(),
});

export type DeployTokenMintResult =
  /** Handed to the caller; its `deploy_token.minted` row is committed. */
  | { status: 'minted'; token: string; tokenId: string; expiresAt: number; ttlSeconds: number }
  | { status: 'limited'; reason: DeployTokenLimitedReason; retryAfterSeconds: number }
  /**
   * Not retryable: this STS's setup is incomplete (setup step 3 did not pin the forbidden ids),
   * the workload holds no compiled deploy grant in this object's own policy index, the
   * request names a Worker its grant does not map to a script tag, or the OIDC `jti` was replayed.
   */
  | {
      status: 'refused';
      reason: 'not_configured' | 'grant_not_allowed' | 'script_not_allowed' | 'identity_rejected';
    }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type DeployTokenRevokeRequest = {
  environment: string;
  caller: DeployTokenAuditCaller;
  tokenId: string;
};

const DeployTokenRevokeRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  caller: GithubHttpCallerSchema,
  tokenId: CloudflareTokenIdSchema,
});

export type DeployTokenRevokeOutcome =
  | { status: 'revoked' }
  /** The caller hears `not_found` in every case; the reason is for its denial row. */
  | { status: 'not_found'; reason: 'not_owner' | 'other_run' | 'unknown_token' }
  | { status: 'unavailable'; retryAfterSeconds: number };

/** Why one deletion attempt could not reach Cloudflare, or Cloudflare refused it. */
type FailedAttempt = { detail: string; credentialRefused: boolean; retryAfterMs: number | null };

/** One zone's route diff for a window check, computed once for both the audit and persistence. */
type ZoneRouteDiff = {
  zone: string;
  since: number | undefined;
  existing: Map<string, typeof schema.deployTokenRoute.$inferSelect>;
  /** Added or changed routes, in listed order: what persistence upserts and the audit reports. */
  changed: ListedRoute[];
  removed: string[];
};

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
} as const;

/** Every token STS mints in `environment` carries this name prefix; the sweep matches on it. */
export function deployTokenNamePrefix(environment: string): string {
  return `sts-${environment}-`;
}

/**
 * The alarm time for row-expiry pruning: the earliest due time rounded up to the prune
 * cadence, so rows ending seconds apart share one prune alarm instead of one each.
 */
export function coalescedRowPruneAt(earliest: number): number {
  return Math.ceil(earliest / DEPLOY_TOKEN_PRUNE_INTERVAL_MS) * DEPLOY_TOKEN_PRUNE_INTERVAL_MS;
}

/** The effective groups and zones for a named script, or the base grant for an unscoped mint. */
function deployTokenScope(grant: CloudflareDeployGrant, script: string | undefined) {
  const { permissionGroupsByScript, zonesByScript } = grant;
  const groupIds =
    script !== undefined &&
    permissionGroupsByScript !== undefined &&
    Object.hasOwn(permissionGroupsByScript, script)
      ? permissionGroupsByScript[script]
      : undefined;
  const groups =
    groupIds === undefined
      ? grant.permissionGroups
      : grant.permissionGroups.filter(group => groupIds.includes(group.id));
  const zones = !groups.some(group => group.scope === 'zone')
    ? []
    : script !== undefined && zonesByScript !== undefined && Object.hasOwn(zonesByScript, script)
      ? zonesByScript[script]
      : grant.zones;
  return { groups, zones };
}

/**
 * The policies a token of `grant` carries: the account-scoped groups on the account, the
 * zone-scoped groups on each effective zone (https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/).
 * With `scriptTags`, the Worker role applies only to the selected nested resources,
 * and the account policy omits Workers Scripts Write.
 */
export function deployTokenPolicies(
  accountId: string,
  grant: CloudflareDeployGrant,
  options: { scriptTags?: readonly string[]; pins: CloudflareDeployPins; script?: string }
): CloudflareTokenPolicy[] {
  const { scriptTags, pins, script } = options;
  const { groups, zones } = deployTokenScope(grant, script);
  const policies: CloudflareTokenPolicy[] = [];
  const account = groups.filter(
    group =>
      group.scope === 'account' &&
      (scriptTags === undefined || group.id !== pins.scriptsWriteGroupId)
  );
  if (account.length > 0) {
    policies.push({
      effect: 'allow',
      permission_groups: account.map(group => ({ id: group.id })),
      resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
    });
  }
  if (scriptTags !== undefined) {
    const role =
      grant.permissionGroups.find(group => group.scope === 'worker') ?? pins.perWorkerScriptsGroup;
    policies.push({
      effect: 'allow',
      permission_groups: [{ id: role.id }],
      resources: {
        [`com.cloudflare.api.account.${accountId}`]: Object.fromEntries<'*'>(
          scriptTags.map(tag => [`com.cloudflare.edge.worker.script.${tag}`, '*'])
        ),
      },
    });
  }
  const zone = groups.filter(group => group.scope === 'zone');
  if (zone.length > 0) {
    policies.push({
      effect: 'allow',
      permission_groups: zone.map(group => ({ id: group.id })),
      resources: Object.fromEntries(
        zones.map(id => [`com.cloudflare.api.account.zone.${id}`, '*' as const])
      ),
    });
  }
  return policies;
}

/**
 * Canonical text of one token policy for equality and fingerprinting: effect, sorted permission
 * group ids and resources sorted by full key with nested per-Worker resources sorted key by key.
 * The legacy mode preserves the pre-consolidation first-character resource-key order so a token
 * fingerprinted by an instance before this deploy keeps matching during rollout.
 */
function canonicalTokenPolicy(
  effect: string,
  ids: readonly string[],
  resources: Record<string, string | Record<string, string>>,
  options?: { legacyResourceKeyOrder?: boolean }
): string {
  return JSON.stringify([
    effect,
    [...ids].sort(),
    Object.entries(resources)
      .map(([name, value]) => [
        name,
        typeof value === 'string'
          ? value
          : Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
      ])
      .sort(
        options?.legacyResourceKeyOrder
          ? ([left], [right]) => String(left[0]).localeCompare(String(right[0]))
          : ([left], [right]) => String(left).localeCompare(String(right))
      ),
  ]);
}

/**
 * Why the policies Cloudflare returns for a created token are not exactly the ones STS sent, or
 * null when they are: the same policies with the same effect, permission-group ids and resources
 * (a nested per-Worker resource is canonicalized key by key, so a widened account-wide `*`
 * differs), and every returned group named exactly as `named` declares its id (a name Cloudflare
 * leaves out makes the list unreadable, `null`). `named` is the grant's groups plus the per-Worker
 * group of a scoped mint. The loader refuses a declared name that administers tokens or members
 * and `mint` refuses a pinned forbidden id before the call, so an exact match holds neither. Never
 * includes a token value.
 */
export function returnedGrantProblem(
  returned: ReturnedTokenPolicy[] | null,
  sent: CloudflareTokenPolicy[],
  named: readonly { id: string; name: string }[]
): string | null {
  if (returned === null) return 'the returned policies are unreadable or name no group';
  const asked = sent
    .map(policy =>
      canonicalTokenPolicy(
        policy.effect,
        policy.permission_groups.map(group => group.id),
        policy.resources
      )
    )
    .sort();
  const got = returned
    .map(policy =>
      canonicalTokenPolicy(
        policy.effect,
        policy.permissionGroups.map(group => group.id),
        policy.resources
      )
    )
    .sort();
  if (asked.length !== got.length || asked.some((entry, index) => entry !== got[index])) {
    return 'the returned effect, groups or resources differ from the ones sent';
  }
  const declared = new Map(named.map(group => [group.id, group.name]));
  for (const policy of returned) {
    for (const group of policy.permissionGroups) {
      if (declared.get(group.id) !== group.name) {
        return `group ${group.id} is not named as the policy declares it`;
      }
    }
  }
  return null;
}

/**
 * A row the alarm may delete once it ended a day ago: no deletion owed, not a live token, and a
 * handed-over token only after its window check ended.
 */
const prunable = and(
  sql`${schema.deployToken.deleteCause} IS NULL`,
  or(
    sql`${schema.deployToken.state} = 'failed'`,
    and(
      sql`${schema.deployToken.state} = 'deleted'`,
      sql`${schema.deployToken.windowCheck} IS NOT NULL`
    )
  )
);

/** Marks handed-over tokens past their expiry owed for deletion. */
export function expireDeployTokensQuery(db: DeployTokenDatabase, now: number) {
  return db
    .update(schema.deployToken)
    .set({ deleteCause: 'expired' })
    .where(
      and(
        sql`${schema.deployToken.state} = 'active'`,
        sql`${schema.deployToken.deleteCause} IS NULL`,
        lte(schema.deployToken.expiresAt, now)
      )
    );
}

/** Loads the active tokens the alarm marks owed when their workload grant was withdrawn. */
export function activeDeployTokensQuery(db: DeployTokenDatabase) {
  return db
    .select({
      slot: schema.deployToken.slot,
      workload: schema.deployToken.workload,
      permissionSet: schema.deployToken.permissionSet,
      intendedScripts: schema.deployToken.intendedScripts,
      grantFingerprint: schema.deployToken.grantFingerprint,
      policyIdentityDigest: schema.deployToken.policyIdentityDigest,
    })
    .from(schema.deployToken)
    .where(
      and(
        sql`${schema.deployToken.state} = 'active'`,
        sql`${schema.deployToken.deleteCause} IS NULL`
      )
    );
}

/** Loads pending creations past their budget for interrupted-creation recovery. */
export function interruptedCreationsQuery(db: DeployTokenDatabase, now: number) {
  return db
    .select()
    .from(schema.deployToken)
    .where(
      and(sql`${schema.deployToken.state} = 'pending'`, lt(schema.deployToken.expiresAt, now))
    );
}

/** Counts rows that hold a place in the environment's account token share. */
export function accountLimitQuery(db: DeployTokenDatabase, lostSince: number) {
  return db
    .select({ outstanding: sql<number>`count(*)` })
    .from(schema.deployToken)
    .where(
      // Each branch matches one partial index predicate literally. The min-integer bounds hold
      // for every SQLite integer, and splitting the nullable retry time lets MULTI-INDEX OR seek
      // each partial index without changing which rows are counted.
      or(
        and(
          sql`${schema.deployToken.state} = 'pending'`,
          sql`${schema.deployToken.expiresAt} >= -9223372036854775808`
        ),
        and(
          sql`${schema.deployToken.state} = 'active'`,
          sql`${schema.deployToken.deleteCause} IS NULL`,
          sql`${schema.deployToken.expiresAt} >= -9223372036854775808`
        ),
        and(
          sql`${schema.deployToken.deleteCause} IS NOT NULL`,
          sql`${schema.deployToken.deleteRetryAt} IS NULL`
        ),
        and(
          sql`${schema.deployToken.deleteCause} IS NOT NULL`,
          sql`${schema.deployToken.deleteRetryAt} >= -9223372036854775808`
        ),
        and(
          sql`${schema.deployToken.state} = 'failed'`,
          sql`${schema.deployToken.tokenId} IS NULL`,
          sql`${schema.deployToken.outcomeUnknown} = 1`,
          gt(schema.deployToken.createdAt, lostSince)
        )
      )
    );
}

/** Loads one workload's unexpired pending and active tokens for its active limit. */
export function activeWorkloadTokensQuery(db: DeployTokenDatabase, workload: string, now: number) {
  return db
    .select({ expiresAt: schema.deployToken.expiresAt })
    .from(schema.deployToken)
    .where(
      and(
        eq(schema.deployToken.workload, workload),
        inArray(schema.deployToken.state, ['pending', 'active']),
        gt(schema.deployToken.expiresAt, now)
      )
    );
}

/** Loads the owed deletions due by `dueBy`, least recently tried first. */
export function owedDeletionsQuery(db: DeployTokenDatabase, dueBy: number, limit: number) {
  return db
    .select()
    .from(schema.deployToken)
    .where(
      and(
        sql`${schema.deployToken.deleteCause} IS NOT NULL`,
        isNotNull(schema.deployToken.tokenId),
        inArray(schema.deployToken.state, ['active', 'failed']),
        or(isNull(schema.deployToken.deleteRetryAt), lte(schema.deployToken.deleteRetryAt, dueBy))
      )
    )
    .orderBy(asc(schema.deployToken.deleteRetryAt), asc(schema.deployToken.slot))
    .limit(limit);
}

/** Probes the partial index for a handed-over token whose window check is due. */
export function dueWindowCheckQuery(db: DeployTokenDatabase, now: number) {
  const { endedAt, expiresAt, windowCheckRetryAt } = schema.deployToken;
  return db
    .select({ slot: schema.deployToken.slot })
    .from(schema.deployToken)
    .where(
      and(
        sql`${schema.deployToken.state} IN ('active', 'deleted')`,
        isNull(schema.deployToken.windowCheck),
        sql`min(coalesce(${endedAt}, ${expiresAt}), ${expiresAt}) + ${DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS} <= ${now}`,
        sql`coalesce(${windowCheckRetryAt}, 0) <= ${now}`
      )
    )
    .limit(1);
}

/** Loads the earliest next window check time, or null when none is owed. */
export function nextWindowCheckQuery(db: DeployTokenDatabase) {
  const { endedAt, expiresAt, windowCheckRetryAt } = schema.deployToken;
  return db
    .select({
      at: sql<
        number | null
      >`min(max(min(coalesce(${endedAt}, ${expiresAt}), ${expiresAt}) + ${DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS}, coalesce(${windowCheckRetryAt}, 0)))`,
    })
    .from(schema.deployToken)
    .where(
      and(
        sql`${schema.deployToken.state} IN ('active', 'deleted')`,
        isNull(schema.deployToken.windowCheck)
      )
    );
}

/** Loads the earliest end of a prunable row, or null when none is prunable. */
export function nextRowPruneQuery(db: DeployTokenDatabase) {
  return db
    .select({
      end: sql<
        number | null
      >`min(coalesce(${schema.deployToken.endedAt}, ${schema.deployToken.expiresAt}))`,
    })
    .from(schema.deployToken)
    .where(prunable);
}

/** Deletes the prunable rows that ended before `cutoff`. */
export function pruneEndedDeployTokensQuery(db: DeployTokenDatabase, cutoff: number) {
  return db
    .delete(schema.deployToken)
    .where(
      and(
        prunable,
        lt(sql`coalesce(${schema.deployToken.endedAt}, ${schema.deployToken.expiresAt})`, cutoff)
      )
    );
}

/** Loads the pending rows that may have been interrupted. */
export function pendingCreationsQuery(db: DeployTokenDatabase) {
  return db
    .select({ slot: schema.deployToken.slot, deadline: schema.deployToken.expiresAt })
    .from(schema.deployToken)
    .where(sql`${schema.deployToken.state} = 'pending'`);
}

/** Loads the earliest expiry of a handed-over token not yet owed for deletion. */
export function nextExpiryQuery(db: DeployTokenDatabase) {
  return db
    .select({ at: sql<number | null>`min(${schema.deployToken.expiresAt})` })
    .from(schema.deployToken)
    .where(
      and(
        sql`${schema.deployToken.state} = 'active'`,
        sql`${schema.deployToken.deleteCause} IS NULL`
      )
    );
}

/** A handed-over token's live window, widened by the clock tolerance on each side. */
type LiveWindow = {
  row: DeployTokenRow;
  from: number;
  to: number;
  intended: ReadonlySet<string>;
  /** The zone route patterns the token's grant intends (`intendedRoutes`). */
  routes: ReadonlySet<string>;
  /**
   * The token's `(script, pattern)` route tuples (`intendedRoutesByScript`), or null for a grant
   * without them. A Map, so a Worker named `constructor` or `__proto__` reads no inherited member.
   */
  routesByScript: ReadonlyMap<string, ReadonlySet<string>> | null;
  zones: ReadonlySet<string>;
};

/** The end of the global upstream 429 hold, so a restart keeps honouring `Retry-After`. */
const CLOUDFLARE_HOLD_UNTIL_KEY = 'cloudflare_hold_until';
/** The end of the create-only 503 hold, so a restart keeps honouring `Retry-After`. */
const CLOUDFLARE_CREATE_HOLD_UNTIL_KEY = 'cloudflare_create_hold_until';

/**
 * Reads a persisted upstream hold. An expired, non-numeric, or non-finite value is treated as no
 * hold and removed so a stale entry cannot wedge the object.
 */
function readStoredHoldUntil(
  kv: { get(key: string): unknown; delete(key: string): void },
  key: string,
  now: number
): number {
  const value = kv.get(key);
  if (value === undefined) return 0;
  if (typeof value === 'number' && Number.isFinite(value) && value > now) return value;
  kv.delete(key);
  return 0;
}

/** The account's Worker script names at the previous complete window check, and when. */
const WINDOW_CHECK_SCRIPT_BASELINE_KEY = 'window_check_script_baseline';
/** The account's Custom Domains (`[hostname, service]` pairs) at the previous check, and when. */
const WINDOW_CHECK_CUSTOM_DOMAINS_KEY = 'window_check_custom_domains';
/**
 * Legacy KV sidecar keys written by earlier DO versions, one per slot and metadata field. The
 * alarm and cold start migrate any value for a NULL SQLite column and drain every legacy key;
 * mint never writes them.
 */
const SLOT_ROUTES_BY_SCRIPT_PREFIX = 'slot_routes_by_script:';
const SLOT_GRANT_FINGERPRINT_PREFIX = 'slot_grant_fingerprint:';
const SLOT_POLICY_IDENTITY_DIGEST_PREFIX = 'slot_identity_digest:';
const LEGACY_SIDECAR_PREFIXES = [
  SLOT_ROUTES_BY_SCRIPT_PREFIX,
  SLOT_GRANT_FINGERPRINT_PREFIX,
  SLOT_POLICY_IDENTITY_DIGEST_PREFIX,
] as const;
/** Page size for draining legacy sidecars; `kv.list` stops at its 1000-entry default otherwise. */
const LEGACY_SIDECAR_PAGE_SIZE = 1000;
/**
 * Written to a metadata column whose legacy KV sidecar held an unusable value, so the row fails
 * closed (revoked on mismatch, or expecting no route) instead of being grandfathered as a row
 * minted before the column existed. Neither valid routes JSON nor any fingerprint or digest.
 */
const UNUSABLE_LEGACY_SIDECAR = '!unusable-legacy-sidecar';

/**
 * The selected script tags a stored row's intended scripts resolve to under the current grant:
 * none without `scriptTags`, every tag for an allow-all mint over the grant's scripts, else the
 * one tag of the minted script. A row whose script the grant no longer maps falls back to every
 * tag, which cannot match the minted-policy fingerprint and so revokes it.
 */
function selectedTagsForRow(
  grant: CloudflareDeployGrant,
  intendedScripts: readonly string[]
): readonly string[] | undefined {
  if (grant.scriptTags === undefined) return undefined;
  const everyTag = Object.values(grant.scriptTags);
  const grantScripts = [...intendedScripts].sort();
  const sortedGrantScripts = [...grant.intendedScripts].sort();
  const allGrantScripts =
    grantScripts.length === sortedGrantScripts.length &&
    grantScripts.every((script, index) => script === sortedGrantScripts[index]);
  if (grant.allowAllScripts === true && allGrantScripts) return everyTag;
  if (intendedScripts.length === 1) {
    const [onlyScript] = intendedScripts;
    const tag = onlyScript === undefined ? undefined : grant.scriptTags[onlyScript];
    if (tag !== undefined) return [tag];
  }
  return everyTag;
}

/**
 * The script name a selected tag maps under, when it is reserved for another workload or name,
 * or `*` when the grant would mint account-wide Workers Scripts Write: `deployTokenPolicies` puts
 * `scriptsWriteGroupId` on resource `*` whenever no tags are selected, which can deploy every
 * reserved Worker, so that path fails closed for every workload. A grant without that group cannot
 * write scripts account-wide, so an unscoped mint of its other groups is no reserved-tag violation.
 */
function reservedScriptTagViolation(
  pins: CloudflareDeployPins,
  workload: string,
  grant: Pick<CloudflareDeployGrant, 'permissionGroups' | 'scriptTags'>,
  selectedTags: readonly string[] | undefined
): string | undefined {
  const { scriptTags } = grant;
  const hasAccountWideScripts = grant.permissionGroups.some(
    group => group.id === pins.scriptsWriteGroupId && group.scope === 'account'
  );
  if (hasAccountWideScripts && selectedTags === undefined) {
    return '*';
  }
  if (scriptTags === undefined || selectedTags === undefined) return undefined;
  for (const [name, tag] of Object.entries(scriptTags)) {
    if (!selectedTags.includes(tag)) continue;
    const reserved = Object.hasOwn(pins.reservedScriptTags, tag)
      ? pins.reservedScriptTags[tag]
      : undefined;
    if (
      reserved !== undefined &&
      (reserved.ownerWorkload !== workload || name !== reserved.script)
    ) {
      return name;
    }
    for (const [reservedTag, reservedScript] of Object.entries(pins.reservedScriptTags)) {
      if (reservedScript.script !== name) continue;
      if (reservedScript.ownerWorkload !== workload || tag !== reservedTag) return name;
    }
  }
  return undefined;
}

/**
 * The pre-consolidation grant that still declared the account-wide Workers Scripts Write group
 * next to `scriptTags`. Scoped mints already replaced that group with the per-Worker role, so
 * tokens minted before the declaration was dropped carry the same Cloudflare policies as tokens
 * minted after it; grandfathering this grant's fingerprint keeps an in-flight deploy alive across
 * rollout without accepting any narrower grant.
 */
function legacyScopedScriptsWriteGrant(
  grant: CloudflareDeployGrant,
  pins: CloudflareDeployPins
): CloudflareDeployGrant | undefined {
  if (grant.scriptTags === undefined) return undefined;
  if (grant.permissionGroups.some(group => group.id === pins.scriptsWriteGroupId)) return undefined;
  const group = pins.allowedGroups.find(
    candidate => candidate.id === pins.scriptsWriteGroupId && candidate.scope === 'account'
  );
  if (group === undefined) return undefined;
  return { ...grant, permissionGroups: [...grant.permissionGroups, group] };
}

/**
 * Canonical source of a minted token's full privilege fingerprint: the shared grant coverage plus
 * the account, the resolved script-tag selection and the canonical `deployTokenPolicies` output
 * for that scope (which carries the selected Worker role id and the
 * `scriptsWriteGroupId` account-group exclusion). Re-pinning either group to narrower
 * privileges changes this source for the tokens scoped to it, and only those.
 */
export function deployGrantFingerprintSource(
  grant: CloudflareDeployGrant,
  accountId: string | null,
  pins: CloudflareDeployPins,
  selectedTags: readonly string[] | undefined,
  /** The minted script, when the mint named one: its narrowed groups enter the policies. */
  script?: string,
  /** Opt-in to the pre-consolidation first-character resource-key order, for rollouts. */
  options?: { legacyResourceKeyOrder?: boolean }
): string {
  const policies = deployTokenPolicies(accountId ?? '', grant, {
    scriptTags: selectedTags,
    pins,
    script,
  })
    .map(policy =>
      canonicalTokenPolicy(
        policy.effect,
        policy.permission_groups.map(group => group.id),
        policy.resources,
        options
      )
    )
    .sort();
  return JSON.stringify([
    deployGrantCoverageSource(grant),
    accountId,
    selectedTags === undefined ? null : [...selectedTags].sort(),
    policies,
  ]);
}

const StringListSchema = z.array(z.string());
const RoutesByScriptSchema = z.record(z.string(), z.array(z.string()));

/** Legacy routes sidecar as canonical `intended_routes_by_script` text, or undefined if invalid. */
function legacyRoutesColumnValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    try {
      return RoutesByScriptSchema.safeParse(JSON.parse(value)).success ? value : undefined;
    } catch {
      return undefined;
    }
  }
  const parsed = RoutesByScriptSchema.safeParse(value);
  return parsed.success ? JSON.stringify(parsed.data) : undefined;
}
const ScriptBaselineSchema = z.object({ names: z.array(z.string()), listedAt: z.number() });
const SCRIPT_EVIDENCE_CURSOR_KEY = 'window_check_script_evidence_cursor';
const ROUTE_EVIDENCE_CURSOR_KEY = 'window_check_route_evidence_cursor';
const DOMAIN_EVIDENCE_CURSOR_KEY = 'window_check_domain_evidence_cursor';
const EVIDENCE_CURSOR_KEYS = [
  SCRIPT_EVIDENCE_CURSOR_KEY,
  ROUTE_EVIDENCE_CURSOR_KEY,
  DOMAIN_EVIDENCE_CURSOR_KEY,
] as const;
const EvidenceCursorSchema = z.object({
  signature: z.string(),
  offset: z.number().int().nonnegative(),
  /** Signature-mismatch restarts while paging this evidence; bounded by the window-check attempts. */
  resets: z.number().int().nonnegative().default(0),
});
const DomainSnapshotSchema = z.object({
  domains: z.array(z.tuple([z.string(), z.string()])),
  listedAt: z.number(),
});

/** Who a window-check row names: every token live at the change, with their owners and intents. */
function liveTokens(live: LiveWindow[]) {
  return {
    tokenIds: live.flatMap(window => (window.row.tokenId === null ? [] : [window.row.tokenId])),
    workloads: [...new Set(live.map(window => window.row.workload))],
    runIds: [...new Set(live.map(window => window.row.runId))],
    intendedScripts: [...new Set(live.flatMap(window => [...window.intended]))],
  };
}

/** Why one window check failed; it counts against each checked window's attempts. */
class WindowCheckFailure extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'WindowCheckFailure';
  }
}

/**
 * Route evidence continues on the next check: paging progress, not a failure. It must not count
 * against a window's attempts or earn the exponential failure backoff, or a window with more
 * paged rows than attempts × page size would be marked failed mid-evidence.
 */
class RouteEvidencePageIncomplete extends Error {
  constructor() {
    super('unexpected route evidence continues on the next check');
    this.name = 'RouteEvidencePageIncomplete';
  }
}

/**
 * One object per environment (design 6.1 job 3, 4.4): it mints Cloudflare account API tokens for
 * GitHub deploy jobs with the minting credential from `MINTING_FOLDER`, read as its own `minting`
 * manager identity (README "Cloudflare deploy tokens"), keeps one row per token
 * with its owner (never the token or the credential), enforces each workload's active and hourly
 * limits, deletes tokens on revoke and at expiry, and owns the `sts:<environment>:deploy-tokens`
 * audit stream. A token is returned only with its `deploy_token.minted` row committed; one STS
 * cannot hand over is deleted at once. A deletion Cloudflare cannot take is audited and retried by
 * the alarm until it succeeds, because an expired token still counts against the account's
 * 500-token cap. The minting credential lives in memory only. Deploys are a few hundred a day
 * (Kilo-Org/cloud's Worker deploys mint one token per job), so one
 * object serves the environment. A stub can call every prototype method, so everything but `mint`,
 * `revoke` and `alarm` is ECMAScript-private: no caller reaches the minting credential or creates a
 * token past `mint`'s limits.
 */
export class DeployTokenDO extends DurableObject<Env> {
  /** The Cloudflare pins every mint is checked against; a test sets its own. */
  static cloudflareDeployPins: CloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
  /** Test-only policy index for synthetic workloads; production reads the compiled index. */
  static policyIndexOverride: PolicyIndex | null = null;

  readonly #config: StsConfig;
  readonly #db: DeployTokenDatabase;
  readonly #audit: AuditLog;
  readonly #alarm: AlarmTracker;
  readonly #stream: string;
  /** The `/ci/minting` read's client, logged in as the minting identity. */
  readonly #manager: InfisicalClient;
  readonly #alarmRuns = new AlarmRuns();
  /** Deletions in flight, by token id: concurrent ones (callers and the alarm) share one call. */
  readonly #deleting = new Map<string, Promise<DeployTokenDeletionResult>>();
  /** The slots of the creations this instance is running; a `pending` row outside it was cut off. */
  readonly #creating = new Set<number>();
  /** The minting credential, read through the manager at most once per cache period. */
  readonly #credential = new MintingSecretCache<string>(async () => {
    const read = await this.#manager.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET);
    if (read.status === 'ok') return { status: 'ok', value: read.value };
    if (read.status === 'missing') {
      return {
        status: 'missing',
        detail: `${CLOUDFLARE_MINTING_TOKEN_SECRET} is missing in ${MINTING_FOLDER}`,
      };
    }
    return { status: 'unavailable', detail: read.detail };
  });
  /** No Cloudflare call before this time: Cloudflare answered 429 with `Retry-After`. */
  #cloudflareHoldUntil = 0;
  /** No Cloudflare token create before this time: a create answered 503 with `Retry-After`. */
  #cloudflareCreateHoldUntil = 0;
  /**
   * The stored credential hold (`deploy_token_credential_hold`): after Cloudflare refused the
   * minting credential, the alarm makes no Cloudflare call and reads no credential before `until`.
   */
  #credentialHold = { until: 0, holdMs: 0 };
  /** True while this instance is running the alarm handler. */
  #servicingAlarm = false;
  /** True when a scheduling failure left work without a durable alarm to recover. */
  #alarmRecoveryNeeded = false;
  /** When the last alarm handler completed, for preserving the owed-deletion retry throttle. */
  #lastAlarmCompletedAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#stream = `sts:${config.environment}:deploy-tokens`;
    this.#manager = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
    );
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
      this.#backfillLegacySidecars();
      const hold = this.#db
        .select()
        .from(schema.deployTokenCredentialHold)
        .where(eq(schema.deployTokenCredentialHold.id, 1))
        .get();
      if (hold !== undefined) this.#credentialHold = { until: hold.until, holdMs: hold.holdMs };
      const now = Date.now();
      this.#cloudflareHoldUntil = readStoredHoldUntil(
        this.ctx.storage.kv,
        CLOUDFLARE_HOLD_UNTIL_KEY,
        now
      );
      this.#cloudflareCreateHoldUntil = readStoredHoldUntil(
        this.ctx.storage.kv,
        CLOUDFLARE_CREATE_HOLD_UNTIL_KEY,
        now
      );
      if (!this.#servicingAlarm && !(await this.#hasLiveAlarm(now))) {
        await this.#tryScheduleAlarm(now, false);
      }
    });
  }

  /**
   * Mints one token. The budget runs from when STS called this object. The pending row taken
   * before the Cloudflare call holds the workload's slot, so concurrent requests cannot pass the
   * limits together. A Cloudflare HTTP 5xx, timeout, or transport error is retried at most once in
   * a fresh slot while the failed slot stays recorded as `outcomeUnknown` (counted against limits
   * and swept); unreadable 200 and 3xx answers are never retried.
   */
  async mint(
    raw: DeployTokenMintRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<DeployTokenMintResult> {
    if (
      await doCapabilityRefused(
        this.env,
        'DeployTokenDO',
        'mint',
        this.#config.environment,
        capability
      )
    ) {
      return UNAVAILABLE;
    }
    if (this.#alarmRecoveryNeeded && !this.#servicingAlarm) {
      const now = Date.now();
      await this.#tryScheduleAlarm(now, false, this.#withinAfterAlarmWindow(now));
    }
    return await runWithRpcTraceContext(traceContext, () => this.#mint(raw));
  }

  async #mint(raw: DeployTokenMintRequest): Promise<DeployTokenMintResult> {
    const input = DeployTokenMintRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;
    const accountId = this.#config.cloudflareDeployAccountId;
    if (accountId === null) {
      console.warn('sts: deploy token refused: CF_DEPLOY_ACCOUNT_ID is empty in this environment');
      return UNAVAILABLE;
    }
    const pins = (this.constructor as typeof DeployTokenDO).cloudflareDeployPins;
    if (
      pins.forbiddenGroupIds.length === 0 ||
      pins.allowedGroups.length === 0 ||
      Object.keys(pins.reservedScriptTags).length === 0
    ) {
      // Setup step 5 set the account before step 3 pinned the groups.
      console.error(
        'sts: deploy token refused: CF_DEPLOY_ACCOUNT_ID is set but CLOUDFLARE_DEPLOY_PINS has no forbidden or allowed groups, or no reserved script tags'
      );
      return { status: 'refused', reason: 'not_configured' };
    }
    const { caller } = input;
    // This object's own compiled policy is the only grant source: a version-skewed HTTP isolate
    // (or a direct stub caller) can never widen it with a stale permission set, a Worker since
    // removed from `intendedScripts`, or a grant for a workload this deployment no longer knows.
    // There is no fallback to the caller-supplied grant.
    const index = (this.constructor as typeof DeployTokenDO).policyIndexOverride ?? policyIndex;
    const bundledPolicy = index.get(input.environment, caller.workload);
    const grant = bundledPolicy === null ? undefined : cloudflareDeployGrant(bundledPolicy);
    if (bundledPolicy === null || grant === undefined) {
      console.error('sts: deploy token refused: no compiled deploy grant for this workload', {
        workload: caller.workload,
      });
      return { status: 'refused', reason: 'grant_not_allowed' };
    }
    const computedPolicyIdentityDigest = await policyIdentityDigest(bundledPolicy);
    if (
      input.policyIdentityDigest !== undefined &&
      input.policyIdentityDigest !== (await mintPolicyIdentityDigest(bundledPolicy))
    ) {
      return UNAVAILABLE;
    }
    const { script } = input;
    const selection = selectDeployTokenScriptTags(grant, script);
    if (!selection.ok) {
      console.error('sts: deploy token: script not allowed', { workload: caller.workload, script });
      return { status: 'refused', reason: selection.reason };
    }
    const { selectedTags } = selection;
    // The caller and this object can run different versions, and this object's compiled grant can
    // be the older, broader one. A mismatch mints nothing until both sides hold the same policy.
    if (deployGrantCoverageSource(input.grant) !== deployGrantCoverageSource(grant)) {
      console.warn('sts: deploy token refused: the caller holds a different compiled grant', {
        workload: caller.workload,
      });
      return UNAVAILABLE;
    }
    if (
      input.attestationJti !== undefined &&
      !consumeGithubOidcJti(
        this.ctx.storage,
        input.attestationJti,
        input.attestationExp,
        Date.now()
      )
    ) {
      return { status: 'refused', reason: 'identity_rejected' };
    }
    // Defense in depth past the loader: a reserved tag may only be minted by its dedicated
    // workload under its own script name, and account-wide Scripts Write only by the sole
    // allowlisted exceptions, whatever a (stale or direct) grant maps. This runs before any
    // manager or Cloudflare call.
    const reservedViolation = reservedScriptTagViolation(
      pins,
      caller.workload,
      grant,
      selectedTags
    );
    if (reservedViolation !== undefined) {
      console.error('sts: deploy token refused: a reserved script tag outside its owner', {
        workload: caller.workload,
        script: reservedViolation,
      });
      return { status: 'refused', reason: 'script_not_allowed' };
    }
    const callStartedAt = Date.now();
    // A Worker clock ahead of this one must not lengthen the budget.
    const deadline = Math.min(input.requestedAt, callStartedAt) + DEPLOY_TOKEN_MINT_BUDGET_MS;
    if (callStartedAt >= deadline) {
      console.error('sts: deploy token request reached the object after its budget; none is made', {
        workload: caller.workload,
      });
      return UNAVAILABLE;
    }
    const entryHoldUntil = this.#createHoldUntil();
    if (callStartedAt < entryHoldUntil) {
      return {
        status: 'unavailable',
        retryAfterSeconds: retryAfterSeconds(entryHoldUntil - callStartedAt),
      };
    }
    const { zones } = deployTokenScope(grant, script);
    const forbidden = grant.permissionGroups
      .map(group => group.id)
      .filter(id => pins.forbiddenGroupIds.includes(id));
    const outside = [
      ...grant.permissionGroups
        .filter(
          group =>
            !pins.allowedGroups.some(
              allowed =>
                allowed.id === group.id &&
                allowed.scope === group.scope &&
                allowed.name === group.name
            )
        )
        .map(group => group.id),
      ...grant.zones.filter(zone => !pins.allowedZones[this.#config.environment].includes(zone)),
      ...zones.filter(zone => !grant.zones.includes(zone)),
    ];
    if (forbidden.length > 0 || outside.length > 0) {
      // The loader refuses such a grant; this holds even for a grant that did not pass it.
      console.error('sts: deploy token refused: a group or zone outside the pins', {
        workload: caller.workload,
        forbidden,
        outside,
      });
      return UNAVAILABLE;
    }
    const routesByScript = (() => {
      const tuples = grant.intendedRoutesByScript;
      if (tuples === undefined) return null;
      return script === undefined
        ? tuples
        : Object.hasOwn(tuples, script)
          ? { [script]: tuples[script] }
          : {};
    })();
    const fingerprintSource = deployGrantFingerprintSource(
      grant,
      accountId,
      pins,
      selectedTags,
      script
    );
    const grantFingerprint = await sha256Base64Url(fingerprintSource);
    let lastResult: DeployTokenMintResult = UNAVAILABLE;
    for (let attempt = 0; attempt <= DEPLOY_TOKEN_CREATE_MAX_RETRIES; attempt += 1) {
      const attemptStartedAt = Date.now();
      if (attempt > 0) {
        if (deadline - attemptStartedAt < DEPLOY_TOKEN_CREATE_RETRY_MIN_BUDGET_MS) {
          return lastResult;
        }
        const retryHoldUntil = this.#createHoldUntil();
        if (attemptStartedAt < retryHoldUntil) {
          return {
            status: 'unavailable',
            retryAfterSeconds: retryAfterSeconds(retryHoldUntil - attemptStartedAt),
          };
        }
      }
      const limited =
        this.#accountLimit(attemptStartedAt) ??
        (grant.maxPerRun === undefined
          ? this.#limitFor(caller.workload, grant, attemptStartedAt)
          : this.#runLimitFor(caller, grant.maxPerRun, grant, attemptStartedAt));
      if (limited !== null) {
        if (!this.#servicingAlarm) {
          const now = Date.now();
          if (!(await this.#hasLiveAlarm(now))) {
            this.#alarm.clear();
            await this.#tryScheduleAlarm(now, false, this.#withinAfterAlarmWindow(now));
          }
        }
        return attempt === 0 ? limited : lastResult;
      }
      const { slot } = this.#db
        .insert(schema.deployToken)
        .values({
          workload: caller.workload,
          caller: JSON.stringify(caller),
          runId: caller.run.runId,
          permissionSet: grant.permissionSet,
          state: 'pending',
          windowCheck:
            bundledPolicy.identity.kind === 'github-oidc' &&
            isPinnedInfraPlanPolicy(bundledPolicy, bundledPolicy.identity)
              ? 'not_applicable'
              : null,
          createdAt: attemptStartedAt,
          expiresAt: deadline,
          intendedScripts: JSON.stringify(script === undefined ? grant.intendedScripts : [script]),
          intendedRoutes: JSON.stringify(grant.intendedRoutes),
          intendedRoutesByScript: routesByScript === null ? null : JSON.stringify(routesByScript),
          grantFingerprint,
          policyIdentityDigest: computedPolicyIdentityDigest,
          zones: JSON.stringify(zones),
        })
        .returning({ slot: schema.deployToken.slot })
        .get();
      this.#creating.add(slot);
      let outcome: { result: DeployTokenMintResult; retryDelayMs: number | null };
      try {
        this.#ensureSweepScheduled(attemptStartedAt);
        // Should this instance stop during the creation, the alarm finds the row past its budget.
        try {
          await this.#alarm.scheduleAt(deadline);
        } catch (error) {
          this.#alarmRecoveryNeeded = true;
          throw error;
        }
        outcome = await this.#create(
          slot,
          caller,
          grant,
          { script, selectedTags, zones },
          accountId,
          deadline
        );
      } finally {
        this.#creating.delete(slot);
      }
      lastResult = outcome.result;
      if (outcome.retryDelayMs === null || attempt >= DEPLOY_TOKEN_CREATE_MAX_RETRIES) {
        return outcome.result;
      }
      const wakeAt = Math.max(Date.now() + outcome.retryDelayMs, this.#createHoldUntil());
      if (deadline - wakeAt < DEPLOY_TOKEN_CREATE_RETRY_MIN_BUDGET_MS) {
        return outcome.result;
      }
      while (Date.now() < wakeAt) {
        const wait = Promise.withResolvers<void>();
        setTimeout(() => wait.resolve(), Math.max(1, wakeAt - Date.now()));
        await wait.promise;
      }
    }
    return UNAVAILABLE;
  }

  /** The creation behind `mint`, for the slot it took. */
  async #create(
    slot: number,
    caller: DeployTokenAuditCaller,
    grant: CloudflareDeployGrant,
    scope: { script?: string; selectedTags?: readonly string[]; zones: string[] },
    accountId: string,
    deadline: number
  ): Promise<{ result: DeployTokenMintResult; retryDelayMs: number | null }> {
    const credential = await this.#credential.get();
    if (credential.status !== 'ok') {
      console.error('sts: deploy token refused: no minting credential', {
        workload: caller.workload,
        detail: credential.detail,
      });
      // No Cloudflare call was made: this is not a creation, so it must not hold the slot the
      // caller's run limit counts. A transient manager or signer error must not spend the last one.
      return { result: await this.#releaseCreation(slot), retryDelayMs: null };
    }
    const pins = (this.constructor as typeof DeployTokenDO).cloudflareDeployPins;
    const name = this.#tokenName(caller.workload, caller.run.runId, slot);
    const policies = deployTokenPolicies(accountId, grant, {
      scriptTags: scope.selectedTags,
      pins,
      script: scope.script,
    });
    const notBefore = Date.now();
    const requestedExpiry = Date.parse(cloudflareTime(notBefore + grant.ttlSeconds * 1000));
    if (Date.now() >= deadline) {
      // The credential read may have spent the budget: make no token, and give the slot back.
      console.error('sts: deploy token budget ran out before the token was created', {
        workload: caller.workload,
      });
      return { result: await this.#releaseCreation(slot), retryDelayMs: null };
    }
    const holdUntil = this.#createHoldUntil();
    if (Date.now() < holdUntil) {
      return {
        result: await this.#releaseCreation(slot, holdUntil - Date.now()),
        retryDelayMs: null,
      };
    }
    const created = await new CloudflareTokens(accountId).create(credential.value, {
      name,
      policies,
      notBefore,
      expiresAt: requestedExpiry,
    });
    const finishedAt = Date.now();
    if (created.status === 'refused') {
      console.error('sts: Cloudflare refused the deploy token', {
        workload: caller.workload,
        status: created.httpStatus,
      });
      this.#noteFailure(created);
      await this.#auditMintFailed(caller, grant.permissionSet, slot, 'refused', created.httpStatus);
      return {
        result: await this.#failCreation(slot, created.retryAfterMs),
        retryDelayMs: null,
      };
    }
    if (created.status === 'unknown') {
      // A token may exist that nobody received: the sweep deletes it once it expired.
      console.error('sts: deploy token creation outcome unknown; the sweep checks for it', {
        workload: caller.workload,
        detail: created.detail,
      });
      this.#requestSweep(requestedExpiry + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS);
      this.#db
        .update(schema.deployToken)
        .set({ outcomeUnknown: true })
        .where(eq(schema.deployToken.slot, slot))
        .run();
      if (created.retryAfterMs !== null) {
        this.#setCloudflareCreateHoldUntil(Date.now() + created.retryAfterMs);
      }
      await this.#auditMintFailed(caller, grant.permissionSet, slot, 'unknown', null);
      const retryDelayMs = created.retryable
        ? Math.max(DEPLOY_TOKEN_CREATE_RETRY_DELAY_MS, created.retryAfterMs ?? 0)
        : null;

      return {
        result: await this.#failCreation(slot, created.retryAfterMs),
        retryDelayMs,
      };
    }
    if (created.status === 'unverified') {
      // Cloudflare made a token STS cannot check: delete it at once, as a grant it cannot verify.
      console.error('sts: deploy token answer names a token but cannot be read; it is deleted', {
        workload: caller.workload,
      });
      this.#endCredentialHold();
      return {
        result: await this.#deleteUnhanded(
          slot,
          created.tokenId,
          requestedExpiry,
          'grant_mismatch'
        ),
        retryDelayMs: null,
      };
    }
    this.#endCredentialHold();

    const { token } = created;
    let cause: DeployTokenDeleteCause | null = null;
    if (finishedAt > deadline) {
      cause = 'late';
    } else if (
      // Never later than asked: the job is told the requested lifetime.
      token.expiresAt > requestedExpiry ||
      requestedExpiry - token.expiresAt > DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS
    ) {
      cause = 'expiry_mismatch';
    } else {
      const problem = returnedGrantProblem(
        token.policies,
        policies,
        scope.selectedTags === undefined
          ? grant.permissionGroups
          : [...grant.permissionGroups, pins.perWorkerScriptsGroup]
      );
      if (problem !== null) {
        console.error('sts: Cloudflare returned another grant than the one asked for', {
          workload: caller.workload,
          problem,
        });
        cause = 'grant_mismatch';
      }
    }
    if (cause === null) {
      try {
        await this.#audit.append(
          this.#stream,
          deployTokenMintedEvent({
            environment: this.#config.environment,
            caller,
            permissionSet: grant.permissionSet,
            tokenId: token.id,
            tokenName: name,
            ttlSeconds: grant.ttlSeconds,
            expiresAt: token.expiresAt,
            // An unscoped mint keeps the YAML declaration order, so legacy audit rows stay
            // byte-compatible; a scoped one reports the groups its token carries.
            permissionGroups:
              scope.selectedTags === undefined
                ? grant.permissionGroups.map(group => group.id)
                : policies.flatMap(policy => policy.permission_groups.map(group => group.id)),
            zones: scope.zones,
            intendedScripts: grant.intendedScripts,
            ...(scope.script === undefined ? {} : { script: scope.script }),
          })
        );
        // The row is written; the token still goes back only while STS is waiting for it.
        if (Date.now() > deadline) cause = 'late';
      } catch (error) {
        console.error('sts: deploy token audit append failed; the token is deleted', {
          workload: caller.workload,
          reason: errorName(error),
        });
        cause = 'audit_failed';
      }
    }
    if (cause !== null) {
      console.error('sts: deploy token not handed over; it is deleted', {
        workload: caller.workload,
        cause,
      });
      return {
        result: await this.#deleteUnhanded(slot, token.id, token.expiresAt, cause),
        retryDelayMs: null,
      };
    }
    // In the same output gate as the audit row.
    this.#db
      .update(schema.deployToken)
      .set({ tokenId: token.id, state: 'active', expiresAt: token.expiresAt })
      .where(eq(schema.deployToken.slot, slot))
      .run();
    // The token is handed back now; the full alarm scan runs in `alarm()`, so this only
    // brings the alarm to the sooner of its expiry and the audit relay's delay.
    const handedOverAt = Date.now();
    await this.#tryScheduleAlarm(handedOverAt, false, this.#withinAfterAlarmWindow(handedOverAt));
    return {
      result: {
        status: 'minted',
        token: token.value,
        tokenId: token.id,
        expiresAt: token.expiresAt,
        ttlSeconds: grant.ttlSeconds,
      },
      retryDelayMs: null,
    };
  }

  /**
   * Deletes a token Cloudflare made that STS does not hand over, and answers `unavailable`; the
   * deletion stays owed on the row until Cloudflare takes it, and the alarm retries it.
   */
  async #deleteUnhanded(
    slot: number,
    tokenId: string,
    expiresAt: number,
    cause: DeployTokenDeleteCause
  ): Promise<DeployTokenMintResult> {
    this.#db
      .update(schema.deployToken)
      .set({ tokenId, state: 'failed', expiresAt, deleteCause: cause })
      .where(eq(schema.deployToken.slot, slot))
      .run();
    await this.#deleteOnce(tokenId);
    const now = Date.now();
    await this.#tryScheduleAlarm(now, false, this.#withinAfterAlarmWindow(now));
    return UNAVAILABLE;
  }

  /** The name of the token a creation asks Cloudflare for. */
  #tokenName(workload: string, runId: string, slot: number): string {
    return `${deployTokenNamePrefix(this.#config.environment)}${workload}-${runId}-${slot}`;
  }

  /** Writes `deploy_token.mint_failed`; a failed append is logged only, the creation has ended. */
  async #auditMintFailed(
    caller: DeployTokenAuditCaller,
    permissionSet: string,
    slot: number,
    outcome: 'unknown' | 'refused',
    httpStatus: number | null
  ): Promise<void> {
    try {
      await this.#audit.append(
        this.#stream,
        deployTokenMintFailedEvent({
          environment: this.#config.environment,
          caller,
          permissionSet,
          slot,
          tokenName: this.#tokenName(caller.workload, caller.run.runId, slot),
          outcome,
          httpStatus,
        })
      );
    } catch (error) {
      console.error('sts: deploy token mint_failed audit append failed', {
        workload: caller.workload,
        reason: errorName(error),
      });
    }
  }

  /**
   * Deletes one of the caller's own tokens. A token id STS never handed to this workload is
   * `not_found`, whoever holds it, and so is a token asked for by another run of the same workload.
   * A token of the caller's that is already deleted answers `revoked` without a Cloudflare call. A
   * revoke during a deletion of the token already in flight (the alarm's) joins it and answers
   * from its outcome. A deletion that failed is tried again no sooner than its row's retry time,
   * by the caller as by the alarm: until then the caller hears `unavailable` with the time left,
   * and no call is made.
   */
  async revoke(
    raw: DeployTokenRevokeRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<DeployTokenRevokeOutcome> {
    if (
      await doCapabilityRefused(
        this.env,
        'DeployTokenDO',
        'revoke',
        this.#config.environment,
        capability
      )
    ) {
      return UNAVAILABLE;
    }
    if (this.#alarmRecoveryNeeded && !this.#servicingAlarm) {
      const now = Date.now();
      await this.#tryScheduleAlarm(now, false, this.#withinAfterAlarmWindow(now));
    }
    return await runWithRpcTraceContext(traceContext, () => this.#revoke(raw));
  }

  async #revoke(raw: DeployTokenRevokeRequest): Promise<DeployTokenRevokeOutcome> {
    const input = DeployTokenRevokeRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;
    let row = this.#rowFor(input.tokenId);
    if (row === undefined || row.state === 'failed' || row.state === 'pending') {
      return { status: 'not_found', reason: 'unknown_token' };
    }
    if (row.workload !== input.caller.workload) return { status: 'not_found', reason: 'not_owner' };
    if (row.runId !== input.caller.run.runId) return { status: 'not_found', reason: 'other_run' };
    const inFlight = this.#deleting.get(input.tokenId);
    if (inFlight !== undefined) {
      // That attempt set the retry time before its call; its outcome is this revoke's.
      await inFlight;
      row = this.#rowFor(input.tokenId) ?? row;
    }
    if (row.state === 'deleted') return { status: 'revoked' };
    const now = Date.now();
    if (row.deleteRetryAt !== null && row.deleteRetryAt > now) {
      return {
        status: 'unavailable',
        retryAfterSeconds: retryAfterSeconds(row.deleteRetryAt - now),
      };
    }

    if (row.deleteCause === null) {
      // Owed from now on: the alarm retries it if Cloudflare cannot take it.
      this.#db
        .update(schema.deployToken)
        .set({ deleteCause: 'caller' })
        .where(eq(schema.deployToken.slot, row.slot))
        .run();
    }
    const result = await this.#deleteOnce(input.tokenId);
    const deletedAt = Date.now();
    await this.#tryScheduleAlarm(deletedAt, false, this.#withinAfterAlarmWindow(deletedAt));
    return result === 'delete_failed' ? UNAVAILABLE : { status: 'revoked' };
  }

  /**
   * Relays audit rows, marks expired tokens owed, ends creations an earlier instance of this object
   * left `pending`, runs the window check of tokens whose live window closed, retries owed
   * deletions (at most `DEPLOY_TOKEN_DELETES_PER_ALARM`, least recently tried first), then the
   * sweep's failed deletions that are due, runs the sweep when due with what is left of that
   * budget, and prunes ended rows. The window check runs before the deletions, so a hold the
   * deletions keep renewing cannot starve it. While the credential hold runs (Cloudflare answered
   * 401 to the minting credential, or 401 or 403 to a list), the alarm makes no Cloudflare call
   * and reads no credential.
   */
  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    this.#servicingAlarm = true;
    this.#alarmRecoveryNeeded = true;
    try {
      this.#alarm.clear();
      this.#backfillLegacySidecars();
      let failed = false;
      try {
        await this.#audit.relay(this.#stream);
      } catch (error) {
        failed = true;
        console.warn('sts: deploy-token audit relay failed; rows stay for the next alarm', {
          reason: errorName(error),
        });
      }
      let now = Date.now();
      expireDeployTokensQuery(this.#db, now).run();
      await this.#markWithdrawnGrants();
      await this.#endInterruptedCreations(now);
      await this.#checkWindowsIfDue(now);
      // Owed deletions run concurrently: at most `DEPLOY_TOKEN_DELETES_PER_ALARM` distinct
      // token ids, each deduplicated by `#deleting` in `#deleteOnce` and acting on its own
      // row. The batch starts only when no credential hold and no Cloudflare 429 wait
      // forbids a call; a 401 or 429 any deletion earns sets that wait, and the sweep
      // work below then makes no Cloudflare call this alarm, as before.
      const owed = this.#owedDeletions(Date.now(), DEPLOY_TOKEN_DELETES_PER_ALARM);
      const owedIds = owed.flatMap(row => (row.tokenId === null ? [] : [row.tokenId]));
      if (
        owedIds.length > 0 &&
        !this.#credentialHeld(Date.now()) &&
        Date.now() >= this.#cloudflareResumeAt()
      ) {
        await Promise.all(owedIds.map(tokenId => this.#deleteOnce(tokenId)));
      }
      // The sweep retries and the sweep itself also gate on `#cloudflareResumeAt()`, so a
      // hold any deletion just earned stops sweep work here too, with the sweep deferred
      // to the resume time by `#sweepIfDue` as before.
      const retried = await this.#retrySweepDeletions(DEPLOY_TOKEN_DELETES_PER_ALARM - owed.length);
      await this.#sweepIfDue(Date.now(), DEPLOY_TOKEN_DELETES_PER_ALARM - owed.length - retried);
      now = Date.now();
      this.#audit.pruneIfDue(now);
      pruneEndedDeployTokensQuery(this.#db, now - DEPLOY_TOKEN_ROW_RETENTION_MS).all();
      try {
        await this.#scheduleAlarm(Date.now(), failed, true);
        this.#alarmRecoveryNeeded = false;
      } catch (error) {
        this.#alarmRecoveryNeeded = true;
        throw error;
      }
    } finally {
      this.#lastAlarmCompletedAt = Date.now();
      this.#servicingAlarm = false;
    }
  }

  /**
   * Marks every still-live token whose workload's compiled grant is gone — or whose stored
   * permission set no longer matches the grant's, or whose grant's compiled privilege coverage
   * (groups, zones, script tags, …) no longer matches the fingerprint stored at mint — owed
   * for deletion. Withdrawing or narrowing a grant stops new mints in `mint`; this closes the
   * outstanding-token window on the next alarm instead of at each token's expiry. A row minted
   * before fingerprints existed holds none and is judged on the permission-set name alone.
   */
  async #markWithdrawnGrants(): Promise<void> {
    const rows = activeDeployTokensQuery(this.#db).all();
    if (rows.length === 0) return;
    const index = (this.constructor as typeof DeployTokenDO).policyIndexOverride ?? policyIndex;
    const pins = (this.constructor as typeof DeployTokenDO).cloudflareDeployPins;
    const grants = new Map<
      string,
      {
        permissionSet: string | null;
        grant: CloudflareDeployGrant | undefined;
        policy: ReturnType<PolicyIndex['get']>;
        identityDigest?: string;
        coverageHash?: string;
        fingerprints: Map<string, string>;
        legacyFingerprints: Map<string, string>;
        legacyScriptsWriteFingerprints: Map<string, string | null>;
      }
    >();
    for (const row of rows) {
      let live = grants.get(row.workload);
      if (live === undefined) {
        const policy = index.get(this.#config.environment, row.workload);
        const compiledGrant = policy === null ? undefined : cloudflareDeployGrant(policy);
        live = {
          permissionSet: compiledGrant?.permissionSet ?? null,
          grant: compiledGrant,
          policy,
          fingerprints: new Map(),
          legacyFingerprints: new Map(),
          legacyScriptsWriteFingerprints: new Map(),
        };
        grants.set(row.workload, live);
      }
      const grant = live.grant;
      let intendedScripts: string[] | undefined;
      const intendedScriptsOfRow = () => {
        if (intendedScripts === undefined) {
          const intended = StringListSchema.safeParse(JSON.parse(row.intendedScripts));
          intendedScripts = intended.success ? intended.data : [];
        }
        return intendedScripts;
      };
      let selectedTags: readonly string[] | undefined;
      let selectedTagsComputed = false;
      const selectedTagsOfRow = (current: CloudflareDeployGrant) => {
        if (!selectedTagsComputed) {
          selectedTags = selectedTagsForRow(current, intendedScriptsOfRow());
          selectedTagsComputed = true;
        }
        return selectedTags;
      };
      const storedIdentityDigest =
        row.policyIdentityDigest === null ? undefined : row.policyIdentityDigest;
      // A row minted before identity digests were stored holds none and is grandfathered
      // until natural expiry, like a pre-fingerprint row.
      let identityMatches = true;
      if (storedIdentityDigest !== undefined && live.policy !== null) {
        if (live.identityDigest === undefined) {
          live.identityDigest = await policyIdentityDigest(live.policy);
        }
        identityMatches = storedIdentityDigest === live.identityDigest;
      }
      const stored = row.grantFingerprint === null ? undefined : row.grantFingerprint;
      let fingerprintMatches = stored === undefined;
      if (!fingerprintMatches && grant !== undefined) {
        const rowScripts = intendedScriptsOfRow();
        const rowTags = selectedTagsOfRow(grant);
        // A scoped mint stored its one script; only it narrows the fingerprint's policies.
        const rowScript =
          rowTags !== undefined && rowScripts.length === 1 ? rowScripts[0] : undefined;
        // Grant fingerprints are a pure function of the workload's grant and this row's
        // selection, so rows of one sweep that share them share a single digest.
        const fingerprintKey = `${rowTags === undefined ? '\u0000' : rowTags.join(',')}\u0001${rowScript ?? ''}`;
        let fingerprint = live.fingerprints.get(fingerprintKey);
        if (fingerprint === undefined) {
          fingerprint = await sha256Base64Url(
            deployGrantFingerprintSource(
              grant,
              this.#config.cloudflareDeployAccountId,
              pins,
              rowTags,
              rowScript
            )
          );
          live.fingerprints.set(fingerprintKey, fingerprint);
        }
        if (stored === fingerprint) {
          fingerprintMatches = true;
        } else {
          // A token minted by an instance before the resource-key sort fix holds the legacy
          // first-character-order fingerprint: accepting it grandfathers the in-flight token
          // across rollout, while newly minted rows are judged on the canonical fingerprint.
          let legacyFingerprint = live.legacyFingerprints.get(fingerprintKey);
          if (legacyFingerprint === undefined) {
            legacyFingerprint = await sha256Base64Url(
              deployGrantFingerprintSource(
                grant,
                this.#config.cloudflareDeployAccountId,
                pins,
                rowTags,
                rowScript,
                { legacyResourceKeyOrder: true }
              )
            );
            live.legacyFingerprints.set(fingerprintKey, legacyFingerprint);
          }
          // Rows minted before policies entered the fingerprint hold its coverage-only hash;
          // accepting it grandfathers them until expiry instead of revoking every live token
          // on this deploy, while newly minted rows are judged on the full fingerprint.
          if (live.coverageHash === undefined) {
            live.coverageHash = await sha256Base64Url(deployGrantCoverageSource(grant));
          }
          // A scoped token minted while `permissionGroups` still listed the account-wide
          // Workers Scripts Write group keeps the same Cloudflare policies once that unused
          // declaration is dropped; accept its prior fingerprint for the rollout.
          let legacyScriptsWriteFingerprint =
            live.legacyScriptsWriteFingerprints.get(fingerprintKey);
          if (legacyScriptsWriteFingerprint === undefined) {
            const legacyGrant = legacyScopedScriptsWriteGrant(grant, pins);
            legacyScriptsWriteFingerprint =
              legacyGrant === undefined
                ? null
                : await sha256Base64Url(
                    deployGrantFingerprintSource(
                      legacyGrant,
                      this.#config.cloudflareDeployAccountId,
                      pins,
                      rowTags,
                      rowScript
                    )
                  );
            live.legacyScriptsWriteFingerprints.set(fingerprintKey, legacyScriptsWriteFingerprint);
          }
          fingerprintMatches =
            stored === legacyFingerprint ||
            stored === live.coverageHash ||
            (legacyScriptsWriteFingerprint !== null && stored === legacyScriptsWriteFingerprint);
        }
      }
      // A live token minted before a tag was reserved (or under a grant the loader would now
      // refuse) is withdrawn, not left to run to expiry.
      let reservedViolation: string | undefined;
      if (grant !== undefined && live.permissionSet === row.permissionSet && fingerprintMatches) {
        reservedViolation = reservedScriptTagViolation(
          pins,
          row.workload,
          grant,
          selectedTagsOfRow(grant)
        );
      }
      if (
        live.permissionSet === row.permissionSet &&
        fingerprintMatches &&
        identityMatches &&
        reservedViolation === undefined
      ) {
        continue;
      }
      console.warn('sts: deploy token owed for deletion; its grant was withdrawn or narrowed', {
        workload: row.workload,
      });
      this.#db
        .update(schema.deployToken)
        .set({ deleteCause: 'grant_withdrawn' })
        .where(eq(schema.deployToken.slot, row.slot))
        .run();
    }
  }

  /**
   * A `pending` row past its creation budget that no creation of this instance holds was left by
   * an instance that stopped while Cloudflare was creating its token: the creation's outcome is
   * unknown. Ends it, writes `deploy_token.mint_failed` (`unknown`), and brings the sweep forward
   * to when such a token has expired: its expiry is at most `CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS`
   * after the budget ended, plus Cloudflare's tolerance.
   */
  async #endInterruptedCreations(now: number): Promise<void> {
    const interrupted = interruptedCreationsQuery(this.#db, now)
      .all()
      .filter(row => !this.#creating.has(row.slot));
    for (const row of interrupted) {
      console.error('sts: a deploy token creation was interrupted; the sweep checks for it', {
        workload: row.workload,
      });
      this.#requestSweep(
        row.expiresAt + CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS * 1000 + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS
      );
      this.#db
        .update(schema.deployToken)
        .set({ state: 'failed', endedAt: now, outcomeUnknown: true })
        .where(eq(schema.deployToken.slot, row.slot))
        .run();
      await this.#auditMintFailed(
        GithubHttpCallerSchema.parse(JSON.parse(row.caller)),
        row.permissionSet,
        row.slot,
        'unknown',
        null
      );
    }
  }

  /**
   * The refusal while this environment holds `DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING` tokens that
   * may exist at Cloudflare and count against the account's 500-token cap: creations in progress,
   * handed-over tokens until deleted, tokens whose deletion is owed, failed outcome-unknown creations
   * without a token id whose `createdAt` is newer than now minus the mint budget, maximum token TTL,
   * and two expiry tolerances (so any lost token could still exist), and tokens the sweep found but
   * could not delete yet.
   */
  #accountLimit(now: number): DeployTokenMintResult | null {
    const lostSince =
      now -
      DEPLOY_TOKEN_MINT_BUDGET_MS -
      CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS * 1000 -
      2 * DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS;
    const row = accountLimitQuery(this.#db, lostSince).get();
    const stuck = this.#db
      .select({ count: sql<number>`count(*)` })
      .from(schema.deployTokenSweepRetry)
      .get();
    const outstanding = (row?.outstanding ?? 0) + (stuck?.count ?? 0);
    if (outstanding < DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING) return null;
    console.error('sts: deploy token refused: this environment holds its share of account tokens', {
      outstanding,
    });
    return {
      status: 'limited',
      reason: 'account_limit',
      retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
    };
  }

  /**
   * The refusal for a workload at its limits: its unexpired tokens (a creation in progress
   * counts), then its creations in the last hour, whatever their outcome.
   */
  #limitFor(
    workload: string,
    grant: CloudflareDeployGrant,
    now: number
  ): DeployTokenMintResult | null {
    const active = activeWorkloadTokensQuery(this.#db, workload, now).all();
    if (active.length >= grant.maxActive) {
      const soonest = Math.min(...active.map(row => row.expiresAt));
      return {
        status: 'limited',
        reason: 'too_many_active',
        retryAfterSeconds: retryAfterSeconds(soonest - now),
      };
    }
    const recent = this.#db
      .select({ createdAt: schema.deployToken.createdAt })
      .from(schema.deployToken)
      .where(
        and(
          eq(schema.deployToken.workload, workload),
          gt(schema.deployToken.createdAt, now - HOUR_MS)
        )
      )
      .orderBy(asc(schema.deployToken.createdAt))
      .all();
    if (recent.length >= grant.maxPerHour) {
      // A slot opens when enough creations leave the hour to bring the count below the cap; a
      // lowered cap can leave more than `maxPerHour` in it.
      const freeing = recent[recent.length - grant.maxPerHour];
      return {
        status: 'limited',
        reason: 'rate_limited',
        retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
      };
    }
    return null;
  }

  /**
   * The refusal for a workload at its limits under `maxPerRun`: `maxActive` and `maxPerHour`
   * count GitHub run attempts (run id and attempt), not tokens, so the parallel jobs of one run
   * each get their own token. The caller's own run attempt never counts against those two; it may
   * make `maxPerRun` creations in the last hour, whatever their outcome (`run_limit` beyond).
   */
  #runLimitFor(
    caller: DeployTokenAuditCaller,
    maxPerRun: number,
    grant: CloudflareDeployGrant,
    now: number
  ): DeployTokenMintResult | null {
    const ownKey = runKey(caller.run.runId, caller.run.runAttempt);
    const rows = this.#db
      .select({
        runId: schema.deployToken.runId,
        runAttempt: sql<
          string | null
        >`json_extract(${schema.deployToken.caller}, '$.run.runAttempt')`,
        state: schema.deployToken.state,
        createdAt: schema.deployToken.createdAt,
        expiresAt: schema.deployToken.expiresAt,
      })
      .from(schema.deployToken)
      .where(
        and(
          eq(schema.deployToken.workload, caller.workload),
          or(
            gt(schema.deployToken.createdAt, now - HOUR_MS),
            and(
              inArray(schema.deployToken.state, ['pending', 'active']),
              gt(schema.deployToken.expiresAt, now)
            )
          )
        )
      )
      .orderBy(asc(schema.deployToken.createdAt))
      .all();
    const own = rows.filter(
      row => runKey(row.runId, row.runAttempt) === ownKey && row.createdAt > now - HOUR_MS
    );
    if (own.length >= maxPerRun) {
      const freeing = own[own.length - maxPerRun];
      return {
        status: 'limited',
        reason: 'run_limit',
        retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
      };
    }
    // Each other run attempt: when its last unexpired token expires, and its last creation.
    const activeUntil = new Map<string, number>();
    const lastCreated = new Map<string, number>();
    let ownActive = false;
    for (const row of rows) {
      const key = runKey(row.runId, row.runAttempt);
      const active = (row.state === 'pending' || row.state === 'active') && row.expiresAt > now;
      if (key === ownKey) {
        ownActive ||= active;
        continue;
      }
      if (active) {
        activeUntil.set(key, Math.max(activeUntil.get(key) ?? 0, row.expiresAt));
      }
      if (row.createdAt > now - HOUR_MS) lastCreated.set(key, row.createdAt);
    }
    // Only a run already holding a live token occupies one of the reserved active slots.
    if (!ownActive && activeUntil.size >= grant.maxActive) {
      const soonest = Math.min(...activeUntil.values());
      return {
        status: 'limited',
        reason: 'too_many_active',
        retryAfterSeconds: retryAfterSeconds(soonest - now),
      };
    }
    if (own.length === 0 && lastCreated.size >= grant.maxPerHour) {
      // A run attempt leaves the hour with its last creation; a slot opens when enough have left.
      const leaving = [...lastCreated.values()].sort((left, right) => left - right);
      const freeing = leaving[leaving.length - grant.maxPerHour];
      return {
        status: 'limited',
        reason: 'rate_limited',
        retryAfterSeconds: retryAfterSeconds(freeing + HOUR_MS - now),
      };
    }
    return null;
  }

  /**
   * Gives back the slot of a creation that stopped before any Cloudflare call. The row is removed
   * so the attempt does not count against the workload's limits and another job can take the slot;
   * no token exists at Cloudflare for it, so no deletion is owed.
   */
  async #releaseCreation(
    slot: number,
    retryAfterMs: number | null = null
  ): Promise<DeployTokenMintResult> {
    this.#db.delete(schema.deployToken).where(eq(schema.deployToken.slot, slot)).run();
    return {
      status: 'unavailable',
      retryAfterSeconds:
        retryAfterMs === null ? DEPLOY_TOKEN_RETRY_AFTER_SECONDS : retryAfterSeconds(retryAfterMs),
    };
  }

  /**
   * Migrates legacy per-slot KV sidecars into their canonical `deploy_token` columns and deletes
   * every legacy sidecar key. A non-NULL column is canonical and is never overwritten. The
   * listing (paged through every `kv.list` page so no legacy key is left behind), lookups (chunked
   * to 90 slots per query), updates, and deletes share one synchronous transaction, so a reader
   * never observes a key whose value is not yet in SQLite. Malformed keys and keys without a row
   * are drained; malformed values for a row store `UNUSABLE_LEGACY_SIDECAR` so the row fails
   * closed. Runs on cold start after schema setup and at the start of every alarm, before grant
   * and window checks.
   */
  #backfillLegacySidecars(): void {
    this.ctx.storage.transactionSync(() => {
      type Sidecar = { key: string; prefix: string; slot: number | null; value: unknown };
      const sidecars: Sidecar[] = [];
      const slots = new Set<number>();
      for (const prefix of LEGACY_SIDECAR_PREFIXES) {
        let startAfter: string | undefined;
        for (;;) {
          const page = [
            ...this.ctx.storage.kv.list<unknown>({
              prefix,
              limit: LEGACY_SIDECAR_PAGE_SIZE,
              ...(startAfter === undefined ? {} : { startAfter }),
            }),
          ];
          for (const [key, value] of page) {
            startAfter = key;
            const suffix = key.slice(prefix.length);
            const slot = /^[1-9]\d*$/.test(suffix) ? Number(suffix) : null;
            const validSlot = slot !== null && Number.isSafeInteger(slot) ? slot : null;
            sidecars.push({ key, prefix, slot: validSlot, value });
            if (validSlot !== null) slots.add(validSlot);
          }
          if (page.length < LEGACY_SIDECAR_PAGE_SIZE) break;
        }
      }
      if (sidecars.length === 0) return;
      const rows = new Map<
        number,
        {
          intendedRoutesByScript: string | null;
          grantFingerprint: string | null;
          policyIdentityDigest: string | null;
        }
      >();
      const sortedSlots = [...slots].sort((left, right) => left - right);
      for (let start = 0; start < sortedSlots.length; start += 90) {
        const chunk = sortedSlots.slice(start, start + 90);
        const found = this.#db
          .select({
            slot: schema.deployToken.slot,
            intendedRoutesByScript: schema.deployToken.intendedRoutesByScript,
            grantFingerprint: schema.deployToken.grantFingerprint,
            policyIdentityDigest: schema.deployToken.policyIdentityDigest,
          })
          .from(schema.deployToken)
          .where(inArray(schema.deployToken.slot, chunk))
          .all();
        for (const row of found) rows.set(row.slot, row);
      }
      const updates = new Map<
        number,
        {
          intendedRoutesByScript?: string;
          grantFingerprint?: string;
          policyIdentityDigest?: string;
        }
      >();
      for (const sidecar of sidecars) {
        const slot = sidecar.slot;
        const row = slot === null ? undefined : rows.get(slot);
        if (row !== undefined && slot !== null) {
          const update = updates.get(slot) ?? {};
          if (
            sidecar.prefix === SLOT_ROUTES_BY_SCRIPT_PREFIX &&
            row.intendedRoutesByScript === null &&
            update.intendedRoutesByScript === undefined
          ) {
            update.intendedRoutesByScript =
              legacyRoutesColumnValue(sidecar.value) ?? UNUSABLE_LEGACY_SIDECAR;
          } else if (
            sidecar.prefix === SLOT_GRANT_FINGERPRINT_PREFIX &&
            row.grantFingerprint === null &&
            update.grantFingerprint === undefined
          ) {
            update.grantFingerprint =
              typeof sidecar.value === 'string' && sidecar.value.length > 0
                ? sidecar.value
                : UNUSABLE_LEGACY_SIDECAR;
          } else if (
            sidecar.prefix === SLOT_POLICY_IDENTITY_DIGEST_PREFIX &&
            row.policyIdentityDigest === null &&
            update.policyIdentityDigest === undefined
          ) {
            update.policyIdentityDigest =
              typeof sidecar.value === 'string' && sidecar.value.length > 0
                ? sidecar.value
                : UNUSABLE_LEGACY_SIDECAR;
          }
          if (Object.keys(update).length > 0) updates.set(slot, update);
        }
        this.ctx.storage.kv.delete(sidecar.key);
      }
      for (const [slot, update] of updates) {
        this.#db
          .update(schema.deployToken)
          .set(update)
          .where(eq(schema.deployToken.slot, slot))
          .run();
      }
    });
  }

  /** Earliest time token creation may call Cloudflare again (429 hold or create-only 503 hold). */
  #createHoldUntil(): number {
    return Math.max(this.#cloudflareHoldUntil, this.#cloudflareCreateHoldUntil);
  }

  /** Extends the global 429 hold and persists it synchronously before any later `await`. */
  #setCloudflareHoldUntil(until: number): void {
    if (until <= this.#cloudflareHoldUntil) return;
    this.#cloudflareHoldUntil = until;
    this.ctx.storage.kv.put(CLOUDFLARE_HOLD_UNTIL_KEY, until);
  }

  /** Extends the create-only 503 hold and persists it synchronously before any later `await`. */
  #setCloudflareCreateHoldUntil(until: number): void {
    if (until <= this.#cloudflareCreateHoldUntil) return;
    this.#cloudflareCreateHoldUntil = until;
    this.ctx.storage.kv.put(CLOUDFLARE_CREATE_HOLD_UNTIL_KEY, until);
  }

  /** Ends a creation that gave nothing to the caller and made no known token. */
  async #failCreation(
    slot: number,
    retryAfterMs: number | null = null
  ): Promise<DeployTokenMintResult> {
    const now = Date.now();
    this.#db
      .update(schema.deployToken)
      .set({ state: 'failed', endedAt: now })
      .where(eq(schema.deployToken.slot, slot))
      .run();
    await this.#tryScheduleAlarm(now, false, this.#withinAfterAlarmWindow(now));
    return {
      status: 'unavailable',
      retryAfterSeconds:
        retryAfterMs === null ? DEPLOY_TOKEN_RETRY_AFTER_SECONDS : retryAfterSeconds(retryAfterMs),
    };
  }

  #rowFor(tokenId: string): DeployTokenRow | undefined {
    return this.#db
      .select()
      .from(schema.deployToken)
      .where(eq(schema.deployToken.tokenId, tokenId))
      .get();
  }

  /**
   * Drops a refused credential and starts or doubles the stored credential hold, so the alarm
   * reads no new credential and calls Cloudflare no more before it ends; honours a `Retry-After`.
   * Logs nothing of the credential.
   */
  #noteFailure(failure: { credentialRefused: boolean; retryAfterMs: number | null }): void {
    if (failure.credentialRefused) {
      this.#credential.invalidate();
      // One refusal episode doubles the hold once: concurrent deletions refused in the
      // same alarm all note the same episode, and must not multiply the backoff per row.
      // A refusal after the hold expired starts the next doubling from the stored hold.
      const alreadyHeld = Date.now() < this.#credentialHold.until;
      const holdMs = alreadyHeld
        ? this.#credentialHold.holdMs
        : this.#credentialHold.holdMs === 0
          ? DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS
          : Math.min(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_CAP_MS, this.#credentialHold.holdMs * 2);
      this.#credentialHold = { until: Date.now() + holdMs, holdMs };
      this.#db
        .insert(schema.deployTokenCredentialHold)
        .values({ id: 1, ...this.#credentialHold })
        .onConflictDoUpdate({
          target: schema.deployTokenCredentialHold.id,
          set: this.#credentialHold,
        })
        .run();
    }
    if (failure.retryAfterMs !== null) {
      this.#setCloudflareHoldUntil(Date.now() + failure.retryAfterMs);
    }
  }

  /** Cloudflare accepted the minting credential: the next refusal starts a fresh hold. */
  #endCredentialHold(): void {
    if (this.#credentialHold.holdMs === 0) return;
    this.#credentialHold = { until: 0, holdMs: 0 };
    this.#db.delete(schema.deployTokenCredentialHold).run();
  }

  /** The alarm makes no Cloudflare call now: the credential hold runs. */
  #credentialHeld(now: number): boolean {
    return now < this.#credentialHold.until;
  }

  /** The earliest time the alarm may call Cloudflare again: after a 429's wait and the hold. */
  #cloudflareResumeAt(): number {
    return Math.max(this.#cloudflareHoldUntil, this.#credentialHold.until);
  }

  /** One deletion attempt of an owed token, shared with any attempt already in flight. */
  async #deleteOnce(tokenId: string): Promise<DeployTokenDeletionResult> {
    const inFlight = this.#deleting.get(tokenId);
    if (inFlight !== undefined) return await inFlight;
    const pending = this.#attemptDeletion(tokenId).finally(() => {
      this.#deleting.delete(tokenId);
    });
    this.#deleting.set(tokenId, pending);
    return await pending;
  }

  /**
   * Asks Cloudflare to delete an owed token (its row carries `deleteCause`) and sets when the alarm
   * may try it next. On success it writes `deploy_token.revoked` (or `deploy_token.reaped` for an
   * expired one) and ends the row. On failure, the first failure whose row is written marks the
   * row, so later failures write none, and an append that failed is tried again on the next
   * failure. A failed append after a success also leaves it owed: the retry finds the token gone
   * and writes the row then.
   */
  async #attemptDeletion(tokenId: string): Promise<DeployTokenDeletionResult> {
    const row = this.#rowFor(tokenId);
    if (row === undefined || row.deleteCause === null) return 'gone';
    const cause = row.deleteCause;
    const caller: DeployTokenAuditCaller = GithubHttpCallerSchema.parse(JSON.parse(row.caller));
    const now = Date.now();
    const backoff = Math.min(
      DEPLOY_TOKEN_DELETE_RETRY_CAP_MS,
      DEPLOY_TOKEN_DELETE_RETRY_MS * 2 ** row.deleteAttempts
    );
    this.#db
      .update(schema.deployToken)
      .set({ deleteRetryAt: now + backoff, deleteAttempts: row.deleteAttempts + 1 })
      .where(eq(schema.deployToken.slot, row.slot))
      .run();

    const failure = await this.#deleteAtCloudflare(tokenId);
    const deletion: DeployTokenDeletionResult =
      failure === null ? 'deleted' : failure === 'gone' ? 'gone' : 'delete_failed';
    if (failure !== null && failure !== 'gone') {
      console.error('sts: deploy token deletion failed; the object retries it', {
        workload: row.workload,
        cause,
        detail: failure.detail,
      });
      this.#noteFailure(failure);
      if (failure.retryAfterMs !== null && failure.retryAfterMs > backoff) {
        this.#db
          .update(schema.deployToken)
          .set({ deleteRetryAt: Date.now() + failure.retryAfterMs })
          .where(eq(schema.deployToken.slot, row.slot))
          .run();
      }
      if (row.deleteFailureAudited) return deletion;
    }
    try {
      await this.#audit.append(
        this.#stream,
        cause === 'expired'
          ? deployTokenReapedEvent({
              environment: this.#config.environment,
              source: 'ledger',
              caller,
              permissionSet: row.permissionSet,
              tokenId,
              tokenName: null,
              expiresAt: row.expiresAt,
              result: deletion,
            })
          : deployTokenRevokedEvent({
              environment: this.#config.environment,
              caller,
              permissionSet: row.permissionSet,
              tokenId,
              cause,
              result: deletion,
            })
      );
    } catch (error) {
      console.error('sts: deploy token deletion audit append failed', {
        workload: row.workload,
        reason: errorName(error),
      });
      return 'delete_failed';
    }
    this.#db
      .update(schema.deployToken)
      .set(
        deletion === 'delete_failed'
          ? { deleteFailureAudited: true }
          : {
              state: row.state === 'active' ? 'deleted' : 'failed',
              endedAt: Date.now(),
              deleteCause: null,
              deleteRetryAt: null,
            }
      )
      .where(eq(schema.deployToken.slot, row.slot))
      .run();
    return deletion;
  }

  /** One Cloudflare delete: null when deleted, `gone` on 404, otherwise why it failed. */
  async #deleteAtCloudflare(tokenId: string): Promise<null | 'gone' | FailedAttempt> {
    const accountId = this.#config.cloudflareDeployAccountId;
    if (accountId === null) {
      return {
        detail: 'CF_DEPLOY_ACCOUNT_ID is empty',
        credentialRefused: false,
        retryAfterMs: null,
      };
    }
    if (Date.now() < this.#cloudflareHoldUntil) {
      return {
        detail: 'cloudflare asked to wait (429)',
        credentialRefused: false,
        retryAfterMs: this.#cloudflareHoldUntil - Date.now(),
      };
    }
    const credential = await this.#credential.get();
    if (credential.status !== 'ok') {
      return { detail: credential.detail, credentialRefused: false, retryAfterMs: null };
    }
    const deletion = await new CloudflareTokens(accountId).delete(credential.value, tokenId);
    if (deletion.status === 'unreachable') return deletion;
    this.#endCredentialHold();
    return deletion.status === 'deleted' ? null : 'gone';
  }

  /**
   * The owed deletions due by `dueBy`, least recently tried first. Expired ones stay owed: an
   * expired Cloudflare token still counts against the account's cap until it is deleted.
   */
  #owedDeletions(dueBy: number, limit: number): DeployTokenRow[] {
    if (limit <= 0) return [];
    return owedDeletionsQuery(this.#db, dueBy, limit).all();
  }

  /** The first mint starts the daily sweep. */
  #ensureSweepScheduled(now: number): void {
    this.#db
      .insert(schema.deployTokenSweep)
      .values({
        id: 1,
        nextSweepAt: now + DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
        page: null,
        pendingSweepAt: null,
      })
      .onConflictDoNothing()
      .run();
  }

  /**
   * Brings the next sweep forward to `at` when it is later. A pull-forward resets any continuation
   * page so the earlier sweep starts from page 1. When a sweep is already due or running, a
   * follow-up requested for a later time is kept in `pending_sweep_at` instead of being discarded;
   * the latest such request wins so a later near-term deadline is not dropped.
   */
  #requestSweep(at: number): void {
    this.#db
      .insert(schema.deployTokenSweep)
      .values({ id: 1, nextSweepAt: at, page: null, pendingSweepAt: null })
      .onConflictDoUpdate({
        target: schema.deployTokenSweep.id,
        set: {
          nextSweepAt: sql`CASE
            WHEN ${at} < ${schema.deployTokenSweep.nextSweepAt} THEN ${at}
            ELSE ${schema.deployTokenSweep.nextSweepAt}
          END`,
          page: sql`CASE
            WHEN ${at} <= ${schema.deployTokenSweep.nextSweepAt} THEN NULL
            ELSE ${schema.deployTokenSweep.page}
          END`,
          pendingSweepAt: sql`CASE
            WHEN ${at} > ${schema.deployTokenSweep.nextSweepAt} THEN
              CASE
                WHEN ${schema.deployTokenSweep.pendingSweepAt} IS NULL
                  OR ${at} > ${schema.deployTokenSweep.pendingSweepAt}
                  THEN ${at}
                ELSE ${schema.deployTokenSweep.pendingSweepAt}
              END
            ELSE ${schema.deployTokenSweep.pendingSweepAt}
          END`,
        },
      })
      .run();
  }

  /**
   * Defers a sweep (retry, hold, budget, or continuation) without dropping a follow-up request
   * that arrived concurrently: an earlier pull-forward of `next_sweep_at` is moved into
   * `pending_sweep_at` so retry and hold backoff still applies before it runs, preserving any
   * later pending deadline. When that pending deadline is already due by the deferred sweep, the
   * continuation page resets so the deferred sweep starts from page 1 and covers it.
   */
  #deferSweep(startedNextSweepAt: number, nextSweepAt: number, page: number | null): void {
    // The read and write are synchronous, so no other request can interleave between them.
    const state = this.#db
      .select({
        nextSweepAt: schema.deployTokenSweep.nextSweepAt,
        pendingSweepAt: schema.deployTokenSweep.pendingSweepAt,
      })
      .from(schema.deployTokenSweep)
      .where(eq(schema.deployTokenSweep.id, 1))
      .get();
    if (state === undefined) return;
    let pendingSweepAt = state.pendingSweepAt;
    if (state.nextSweepAt < startedNextSweepAt) {
      pendingSweepAt =
        pendingSweepAt === null || state.nextSweepAt > pendingSweepAt
          ? state.nextSweepAt
          : pendingSweepAt;
    }
    const restartFromPageOne =
      page !== null && page > 1 && pendingSweepAt !== null && pendingSweepAt <= nextSweepAt;
    this.#db
      .update(schema.deployTokenSweep)
      .set({
        nextSweepAt,
        page: restartFromPageOne ? null : page,
        pendingSweepAt,
      })
      .where(eq(schema.deployTokenSweep.id, 1))
      .run();
  }

  /**
   * Completes a sweep atomically: a concurrent pull-forward earlier than the sweep's start is
   * preserved, otherwise the next sweep is the earlier of the daily cadence and any pending
   * follow-up request. A pending request later than the daily cadence stays pending for a later
   * sweep. `page` always resets so the follow-up starts from page 1.
   */
  #completeSweep(startedNextSweepAt: number, dailyNext: number): void {
    // The read and write are synchronous, so no other request can interleave between them.
    const state = this.#db
      .select({
        nextSweepAt: schema.deployTokenSweep.nextSweepAt,
        pendingSweepAt: schema.deployTokenSweep.pendingSweepAt,
      })
      .from(schema.deployTokenSweep)
      .where(eq(schema.deployTokenSweep.id, 1))
      .get();
    if (state === undefined) return;
    let nextSweepAt: number;
    let pendingSweepAt = state.pendingSweepAt;
    if (state.nextSweepAt < startedNextSweepAt) {
      nextSweepAt = state.nextSweepAt;
      if (pendingSweepAt !== null && pendingSweepAt <= nextSweepAt) pendingSweepAt = null;
    } else if (pendingSweepAt !== null && pendingSweepAt <= dailyNext) {
      nextSweepAt = pendingSweepAt;
      pendingSweepAt = null;
    } else {
      nextSweepAt = dailyNext;
    }
    this.#db
      .update(schema.deployTokenSweep)
      .set({ page: null, nextSweepAt, pendingSweepAt })
      .where(eq(schema.deployTokenSweep.id, 1))
      .run();
  }

  /**
   * Reads up to `DEPLOY_TOKEN_SWEEP_PAGES_PER_ALARM` pages of the account's token list and deletes,
   * within `budget`, every expired token named for this environment that STS holds no row for. A
   * page where it deleted something is read again (the list shifted); a page shorter than the page
   * size ends the sweep, and the next one runs a day later. A token whose deletion failed is
   * passed over, so it holds up neither its page nor the later ones: `retrySweepDeletions` tries
   * it again by id. While a 429's wait or the credential hold runs, the sweep waits until both
   * ended.
   */
  async #sweepIfDue(now: number, budget: number): Promise<void> {
    const state = this.#db
      .select()
      .from(schema.deployTokenSweep)
      .where(eq(schema.deployTokenSweep.id, 1))
      .get();
    const accountId = this.#config.cloudflareDeployAccountId;
    if (state === undefined || state.nextSweepAt > now || accountId === null) return;
    const startedNextSweepAt = state.nextSweepAt;
    const soon = now + DEPLOY_TOKEN_DELETE_RETRY_MS;
    if (now < this.#cloudflareResumeAt()) {
      this.#deferSweep(startedNextSweepAt, this.#cloudflareResumeAt(), state.page);
      return;
    }
    if (
      (state.page === null || state.page === 1) &&
      state.pendingSweepAt !== null &&
      state.pendingSweepAt <= now
    ) {
      // This sweep starts from page 1, so an already-due follow-up was not serviced by a page it
      // did not re-read; clear it before awaiting so a newer request is not masked by it.
      this.#db
        .update(schema.deployTokenSweep)
        .set({ pendingSweepAt: null })
        .where(
          and(eq(schema.deployTokenSweep.id, 1), lte(schema.deployTokenSweep.pendingSweepAt, now))
        )
        .run();
    }
    const credential = await this.#credential.get();
    if (credential.status !== 'ok') {
      console.error('sts: deploy token sweep has no minting credential', {
        detail: credential.detail,
      });
      this.#deferSweep(startedNextSweepAt, now + RELAY_RETRY_MS, state.page);
      return;
    }
    const tokens = new CloudflareTokens(accountId);
    const prefix = deployTokenNamePrefix(this.#config.environment);
    let page = state.page ?? 1;
    let left = budget;
    for (let read = 0; read < DEPLOY_TOKEN_SWEEP_PAGES_PER_ALARM; read += 1) {
      if (Date.now() < this.#cloudflareResumeAt()) {
        this.#deferSweep(startedNextSweepAt, Math.max(soon, this.#cloudflareResumeAt()), page);
        return;
      }
      const listed = await tokens.list(credential.value, page, DEPLOY_TOKEN_SWEEP_PAGE_SIZE);
      if (listed.status !== 'ok') {
        console.error('sts: deploy token sweep could not list tokens', { detail: listed.detail });
        this.#noteFailure(listed);
        this.#deferSweep(
          startedNextSweepAt,
          Math.max(now + RELAY_RETRY_MS, this.#cloudflareResumeAt()),
          page
        );
        return;
      }
      this.#endCredentialHold();
      // STS always sets an expiry, so a token of its prefix without one is not one it handed over.
      const candidates = listed.tokens.filter(
        token =>
          token.name.startsWith(prefix) && (token.expiresAt === null || token.expiresAt <= now)
      );
      const orphans = this.#sweepOrphans(candidates);
      let deleted = 0;
      for (const orphan of orphans) {
        if (left <= 0 || Date.now() < this.#cloudflareResumeAt()) {
          // Out of budget, or the credential hold or a 429's wait began: this page again later.
          this.#deferSweep(startedNextSweepAt, Math.max(soon, this.#cloudflareResumeAt()), page);
          return;
        }
        left -= 1;
        if ((await this.#sweepDelete(orphan, undefined)) !== 'delete_failed') deleted += 1;
      }
      if (deleted === 0) {
        if (listed.tokens.length < DEPLOY_TOKEN_SWEEP_PAGE_SIZE) {
          this.#completeSweep(startedNextSweepAt, now + DEPLOY_TOKEN_SWEEP_INTERVAL_MS);
          return;
        }
        page += 1;
      }
    }
    this.#deferSweep(startedNextSweepAt, soon, page);
  }

  /** Every writable token's live window, including windows checked in an earlier batch. */
  #liveWindows(): LiveWindow[] {
    return this.#db
      .select()
      .from(schema.deployToken)
      .where(
        and(
          inArray(schema.deployToken.state, ['active', 'deleted']),
          or(
            isNull(schema.deployToken.windowCheck),
            ne(schema.deployToken.windowCheck, 'not_applicable')
          )
        )
      )
      .orderBy(asc(schema.deployToken.slot))
      .all()
      .map(row => ({
        row,
        // The slack covers the clock difference between this object and Cloudflare.
        from: row.createdAt - DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS,
        to:
          Math.min(row.endedAt ?? row.expiresAt, row.expiresAt) + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS,
        intended: new Set(StringListSchema.parse(JSON.parse(row.intendedScripts))),
        routes: new Set(StringListSchema.parse(JSON.parse(row.intendedRoutes))),
        routesByScript: this.#routeTuples(row),
        zones: new Set(StringListSchema.parse(JSON.parse(row.zones))),
      }));
  }

  /**
   * A slot's stored route tuples. A value that does not parse fails closed: an empty map expects
   * no route of that token.
   */
  #routeTuples(row: DeployTokenRow): ReadonlyMap<string, ReadonlySet<string>> | null {
    if (row.intendedRoutesByScript === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(row.intendedRoutesByScript);
    } catch {
      return new Map();
    }
    const parsed = RoutesByScriptSchema.safeParse(value);
    return new Map<string, ReadonlySet<string>>(
      parsed.success
        ? Object.entries(parsed.data).map(([script, routes]): [string, ReadonlySet<string>] => [
            script,
            new Set(routes),
          ])
        : []
    );
  }

  /**
   * The detective check behind design Q65, run by the alarm once a handed-over token's live window
   * closed: its deletion or expiry plus the 2-minute tolerance. A deploy token can change any
   * Worker of the account and any route of its zones, so one call lists the account's Worker
   * scripts and one call per zone lists its Workers routes (at most
   * `DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK` zones; windows with further zones wait for the next
   * alarm). It writes `deploy_token.unexpected_script` for each script whose `modified_on` falls
   * in a checked window, not in a window checked before, and that no token live at that moment
   * intends, and for each script of the previous complete list that is gone; and
   * `deploy_token.unexpected_route` for each route added or changed since the zone's previous list
   * that points at a script no token with that zone live since then intends. Last, it lists the
   * account's Workers Custom Domains and writes `deploy_token.unexpected_domain` for each one
   * added, repointed or removed since the previous list; a refused domain list only warns. Then,
   * in one write, it marks the windows checked and stores the lists for the next check. A
   * failure counts against each window's attempts (`windowCheckFailed`).
   */
  async #checkWindowsIfDue(now: number): Promise<void> {
    const accountId = this.#config.cloudflareDeployAccountId;
    if (accountId === null || now < this.#cloudflareResumeAt()) return;
    // A narrow existence query first: most alarms owe no check, and loading every retained
    // window (with its JSON intents and KV route tuples) for them is pure waste.
    const dueRow = dueWindowCheckQuery(this.#db, now).get();
    if (dueRow === undefined) return;
    const windows = this.#liveWindows();
    const due = windows.filter(
      window =>
        window.row.windowCheck === null &&
        window.to <= now &&
        (window.row.windowCheckRetryAt ?? 0) <= now
    );
    const batch: LiveWindow[] = [];
    const zones = new Set<string>();
    for (const window of due) {
      const added = [...window.zones].filter(zone => !zones.has(zone));
      if (batch.length > 0 && zones.size + added.length > DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK) break;
      for (const zone of added) zones.add(zone);
      batch.push(window);
    }
    if (batch.length === 0) return;
    try {
      const credential = await this.#credential.get();
      if (credential.status !== 'ok') throw new WindowCheckFailure(credential.detail);
      const client = new CloudflareTokens(accountId);
      const scripts = await client.listScripts(credential.value);
      if (scripts.status !== 'ok') {
        this.#noteFailure(scripts);
        throw new WindowCheckFailure(scripts.detail);
      }
      this.#endCredentialHold();
      if (scripts.dropped > 0) {
        // An incomplete script list is no check at all: the windows stay unchecked and the
        // baseline unmoved, so the next complete list still compares against them.
        throw new WindowCheckFailure(
          `cloudflare script list dropped ${scripts.dropped} unreadable scripts`
        );
      }
      // Custom Domains overlap the zone reads: started here, awaited after the route audits.
      // It never fails the check (below), and the guard keeps a route failure, which throws
      // before the await, from leaving an unhandled rejection.
      const domainsPromise = client.listCustomDomains(credential.value);
      domainsPromise.catch(() => undefined);
      const routes = new Map<string, ListedRoute[]>();
      // Four zones at a time; a failed wave starts no new wave, so a refused credential or
      // a 429 stops the zone reads instead of spending them all against the refusal.
      let routeFailure: {
        detail: string;
        credentialRefused: boolean;
        retryAfterMs: number | null;
      } | null = null;
      const zoneList = [...zones];
      for (let start = 0; start < zoneList.length && routeFailure === null; start += 4) {
        const wave = zoneList.slice(start, start + 4);
        const results = await Promise.all(
          wave.map(async zone => ({
            zone,
            listed: await client.listRoutes(credential.value, zone),
          }))
        );
        for (const { zone, listed } of results) {
          if (listed.status === 'ok') routes.set(zone, listed.routes);
          else if (routeFailure === null) routeFailure = listed;
          else {
            routeFailure.credentialRefused ||= listed.credentialRefused;
            if (listed.retryAfterMs !== null) {
              routeFailure.retryAfterMs =
                routeFailure.retryAfterMs === null
                  ? listed.retryAfterMs
                  : Math.max(routeFailure.retryAfterMs, listed.retryAfterMs);
            }
          }
        }
      }
      if (routeFailure !== null) {
        this.#noteFailure(routeFailure);
        throw new WindowCheckFailure(routeFailure.detail);
      }
      await this.#auditUnexpectedScripts(scripts.scripts, scripts.dropped, batch, windows, now);
      // One read per zone: the audit and the persistence below share this diff.
      const routeDiffs = new Map<string, ZoneRouteDiff>();
      for (const [zone, listed] of routes) {
        const since = this.#db
          .select({ listedAt: schema.deployTokenRouteZone.listedAt })
          .from(schema.deployTokenRouteZone)
          .where(eq(schema.deployTokenRouteZone.zone, zone))
          .get()?.listedAt;
        const existing = new Map(
          this.#db
            .select()
            .from(schema.deployTokenRoute)
            .where(eq(schema.deployTokenRoute.zone, zone))
            .all()
            .map(route => [route.routeId, route])
        );
        const changed = listed.filter(route => {
          const before = existing.get(route.id);
          return (
            before === undefined ||
            before.pattern !== route.pattern ||
            before.script !== route.script
          );
        });
        const incoming = new Set(listed.map(route => route.id));
        const removed = [...existing.keys()].filter(routeId => !incoming.has(routeId));
        routeDiffs.set(zone, { zone, since, existing, changed, removed });
      }
      await this.#auditUnexpectedRoutes(routeDiffs, windows);
      // Custom Domains never fail the check: a credential without Custom Domains Read (or an
      // outage of that one list) degrades to a warning, not a lost script and route check,
      // and starts no credential hold.
      const domains = await domainsPromise;
      let domainSnapshot: z.infer<typeof DomainSnapshotSchema> | null = null;
      if (domains.status === 'ok') {
        await this.#auditUnexpectedDomains(domains.domains, windows);
        domainSnapshot = {
          domains: domains.domains.map(domain => [domain.hostname, domain.service]),
          listedAt: now,
        };
      } else {
        console.warn('sts: deploy token window check skipped Custom Domains', {
          detail: domains.detail,
        });
      }
      // No await from here on: one transaction commits the baselines, the checked marks,
      // and only the route diffs (added, changed, removed; the zone timestamp always moves).
      this.ctx.storage.transactionSync(() => {
        // A list that dropped unreadable scripts is no baseline: a dropped name would read as
        // deleted at the next check, and a real deletion of it would go unseen.
        if (scripts.dropped === 0) {
          this.ctx.storage.kv.put(WINDOW_CHECK_SCRIPT_BASELINE_KEY, {
            names: scripts.scripts.map(script => script.name).sort(),
            listedAt: now,
          } satisfies z.infer<typeof ScriptBaselineSchema>);
        }
        if (domainSnapshot !== null) {
          this.ctx.storage.kv.put(WINDOW_CHECK_CUSTOM_DOMAINS_KEY, domainSnapshot);
        }
        for (const window of batch) {
          this.#db
            .update(schema.deployToken)
            .set({ windowCheck: 'checked', windowCheckRetryAt: null })
            .where(eq(schema.deployToken.slot, window.row.slot))
            .run();
        }
        for (const { zone, changed, removed } of routeDiffs.values()) {
          for (let start = 0; start < removed.length; start += 90) {
            this.#db
              .delete(schema.deployTokenRoute)
              .where(
                and(
                  eq(schema.deployTokenRoute.zone, zone),
                  inArray(schema.deployTokenRoute.routeId, removed.slice(start, start + 90))
                )
              )
              .run();
          }
          // 20 rows × 4 columns = 80 bound parameters, inside SQLite's limit.
          for (let start = 0; start < changed.length; start += 20) {
            const chunk = changed.slice(start, start + 20);
            const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ');
            this.ctx.storage.sql.exec(
              `INSERT INTO deploy_token_route (zone, route_id, pattern, script) VALUES ${placeholders}
               ON CONFLICT (zone, route_id) DO UPDATE SET pattern = excluded.pattern, script = excluded.script`,
              ...chunk.flatMap(route => [zone, route.id, route.pattern, route.script])
            );
          }
          this.#db
            .insert(schema.deployTokenRouteZone)
            .values({ zone, listedAt: now })
            .onConflictDoUpdate({
              target: schema.deployTokenRouteZone.zone,
              set: { listedAt: now },
            })
            .run();
        }
        this.#clearEvidenceCursors();
      });
    } catch (error) {
      if (error instanceof RouteEvidencePageIncomplete) {
        // Paging progress, not a failure: the windows stay unchecked, the cursor already
        // names the next page, and the prompt retry below re-runs the same diff. No attempt
        // is counted and no failure backoff starts.
        for (const { row } of batch) {
          this.#db
            .update(schema.deployToken)
            .set({ windowCheckRetryAt: now + 1_000 })
            .where(eq(schema.deployToken.slot, row.slot))
            .run();
        }
        return;
      }
      if (!(error instanceof WindowCheckFailure)) {
        // An unexpected error must not leave a paging cursor naming a diff this failed
        // check never finished: the next check starts from its own recomputed diff.
        this.#clearEvidenceCursors();
        throw error;
      }
      await this.#windowCheckFailed(batch, now, error.detail);
    }
  }

  #clearEvidenceCursors(): void {
    for (const key of EVIDENCE_CURSOR_KEYS) {
      this.ctx.storage.kv.delete(key);
    }
  }

  /**
   * Durable evidence paging across retries: appends at most `pageSize` entries per check and
   * persists a fixed-size SHA-256 signature + offset cursor so excess evidence is never dropped.
   * Completed cursors remain marked at `offset === entries.length` until the check's baseline
   * transaction commits, preventing earlier phases from re-appending rows while a later phase pages.
   */
  async #pageEvidence<T>(params: {
    cursorKey: (typeof EVIDENCE_CURSOR_KEYS)[number];
    kind: string;
    entries: readonly T[];
    pageSize: number;
    serializeTuple: (entry: T) => string;
    buildEvent: (entry: T) => AuditEvent;
  }): Promise<void> {
    const { cursorKey, kind, entries, pageSize, serializeTuple, buildEvent } = params;
    const serializedTuples = entries.map(serializeTuple);
    serializedTuples.sort((left, right) => left.localeCompare(right));
    const signature = await sha256Base64Url(`[${serializedTuples.join(',')}]`);
    const cursor = EvidenceCursorSchema.safeParse(this.ctx.storage.kv.get(cursorKey));
    let start = 0;
    let resets = 0;
    if (cursor.success) {
      if (cursor.data.signature === signature) {
        if (cursor.data.offset >= entries.length) return;
        start = cursor.data.offset;
        resets = cursor.data.resets;
      } else if (cursor.data.offset > 0) {
        resets = cursor.data.resets + 1;
        if (resets >= DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS) {
          this.#clearEvidenceCursors();
          throw new WindowCheckFailure(`unexpected ${kind} evidence kept changing while paging`);
        }
      }
    }
    for (const entry of entries.slice(start, start + pageSize)) {
      await this.#appendCheckRow(buildEvent(entry));
    }
    const next = start + pageSize;
    if (next < entries.length) {
      this.ctx.storage.kv.put(cursorKey, { signature, offset: next, resets });
      throw new RouteEvidencePageIncomplete();
    }
    this.ctx.storage.kv.put(cursorKey, { signature, offset: entries.length, resets });
  }

  /**
   * The `deploy_token.unexpected_script` rows of one check; throws `WindowCheckFailure`. Besides
   * the scripts changed inside a checked window, a script in the previous complete list that is
   * gone now counts when no token live since that list intended it. A list that dropped
   * unreadable scripts reports no deletion: a dropped name is not a deleted Worker.
   */
  async #auditUnexpectedScripts(
    scripts: ListedScript[],
    dropped: number,
    batch: LiveWindow[],
    windows: LiveWindow[],
    now: number
  ): Promise<void> {
    const inside = (window: LiveWindow, at: number) => at >= window.from && at <= window.to;
    // A change inside a window checked before was compared then, against every token live then.
    const checked = windows.filter(window => window.row.windowCheck === 'checked');
    const unexpected = scripts
      .filter(
        script =>
          batch.some(window => inside(window, script.modifiedAt)) &&
          !checked.some(window => inside(window, script.modifiedAt))
      )
      .map(script => ({
        script,
        removed: false,
        live: windows.filter(window => inside(window, script.modifiedAt)),
      }))
      .filter(({ script, live }) => !live.some(window => window.intended.has(script.name)))
      .sort(
        (left, right) =>
          left.script.modifiedAt - right.script.modifiedAt ||
          left.script.name.localeCompare(right.script.name)
      );

    const baseline = ScriptBaselineSchema.safeParse(
      this.ctx.storage.kv.get(WINDOW_CHECK_SCRIPT_BASELINE_KEY)
    );
    if (dropped === 0 && baseline.success) {
      const { names, listedAt } = baseline.data;
      const sinceBaseline = windows.filter(window => window.to >= listedAt);
      const currentNames = new Set(scripts.map(script => script.name));
      for (const removed of names) {
        if (currentNames.has(removed)) continue;
        if (sinceBaseline.some(window => window.intended.has(removed))) continue;
        unexpected.push({
          script: { name: removed, modifiedAt: now },
          removed: true,
          live: sinceBaseline,
        });
      }
    }

    if (unexpected.length === 0) return;
    console.error('sts: deploy token window check: unexpected Worker scripts', {
      count: unexpected.length,
    });
    await this.#pageEvidence({
      cursorKey: SCRIPT_EVIDENCE_CURSOR_KEY,
      kind: 'script',
      entries: unexpected,
      pageSize: DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK,
      serializeTuple: entry => {
        const tokens = liveTokens(entry.live);
        return JSON.stringify([
          entry.script.name,
          entry.removed ? 'removed' : 'changed',
          entry.removed ? null : entry.script.modifiedAt,
          [...tokens.tokenIds].sort(),
          [...tokens.workloads].sort(),
          [...tokens.runIds].sort(),
          [...tokens.intendedScripts].sort(),
        ]);
      },
      buildEvent: entry =>
        deployTokenUnexpectedScriptEvent({
          environment: this.#config.environment,
          script: entry.script.name,
          modifiedAt: entry.script.modifiedAt,
          ...liveTokens(entry.live),
          unexpectedInCheck: unexpected.length,
        }),
    });
  }

  /**
   * The `deploy_token.unexpected_domain` rows of one check; throws `WindowCheckFailure`. A domain
   * list has no time, so a domain counts when it was added, repointed or removed since the
   * previous list (every domain of a first list). One token live since that list must intend
   * both Workers for a move, or the one Worker for an addition or removal.
   */
  async #auditUnexpectedDomains(
    domains: ListedCustomDomain[],
    windows: LiveWindow[]
  ): Promise<void> {
    const snapshot = DomainSnapshotSchema.safeParse(
      this.ctx.storage.kv.get(WINDOW_CHECK_CUSTOM_DOMAINS_KEY)
    );
    const firstListOfDomains = !snapshot.success;
    const previous = new Map(snapshot.success ? snapshot.data.domains : []);
    const live = snapshot.success
      ? windows.filter(window => window.to >= snapshot.data.listedAt)
      : windows;
    // Index live windows by the services they intend only when a domain actually needs
    // checking: an unchanged list allocates nothing, and paired checks inspect one service's
    // windows instead of every pair of services per window.
    let windowsByIntended: Map<string, LiveWindow[]> | undefined;
    const windowsIntending = (service: string): LiveWindow[] => {
      let index = windowsByIntended;
      if (index === undefined) {
        index = new Map();
        for (const window of live) {
          for (const service of window.intended) {
            let list = index.get(service);
            if (list === undefined) {
              list = [];
              index.set(service, list);
            }
            list.push(window);
          }
        }
        windowsByIntended = index;
      }
      return index.get(service) ?? [];
    };
    const intended = (service: string) => windowsIntending(service).length > 0;
    const intendedPair = (service: string, previousService: string) =>
      windowsIntending(service).some(window => window.intended.has(previousService));
    const unexpected: {
      hostname: string;
      service: string | null;
      previousService: string | null;
    }[] = [];
    const current = new Set<string>();
    for (const domain of domains) {
      current.add(domain.hostname);
      const previousService = previous.get(domain.hostname) ?? null;
      if (previousService === domain.service) continue;
      if (
        previousService === null
          ? intended(domain.service)
          : intendedPair(domain.service, previousService)
      ) {
        continue;
      }
      unexpected.push({ hostname: domain.hostname, service: domain.service, previousService });
    }
    for (const [hostname, previousService] of previous) {
      if (current.has(hostname) || intended(previousService)) continue;
      unexpected.push({ hostname, service: null, previousService });
    }
    if (unexpected.length === 0) return;
    unexpected.sort(
      (left, right) =>
        left.hostname.localeCompare(right.hostname) ||
        (left.service ?? '').localeCompare(right.service ?? '')
    );
    console.error('sts: deploy token window check: unexpected Custom Domains', {
      count: unexpected.length,
    });
    const tokens = liveTokens(live);
    const sortedTokens = [
      [...tokens.tokenIds].sort(),
      [...tokens.workloads].sort(),
      [...tokens.runIds].sort(),
      [...tokens.intendedScripts].sort(),
    ];
    await this.#pageEvidence({
      cursorKey: DOMAIN_EVIDENCE_CURSOR_KEY,
      kind: 'domain',
      entries: unexpected,
      pageSize: DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
      serializeTuple: entry =>
        JSON.stringify([
          entry.hostname,
          entry.service,
          entry.previousService,
          firstListOfDomains,
          ...sortedTokens,
        ]),
      buildEvent: entry =>
        deployTokenUnexpectedDomainEvent({
          environment: this.#config.environment,
          hostname: entry.hostname,
          service: entry.service,
          previousService: entry.previousService,
          firstListOfDomains,
          ...tokens,
          unexpectedInCheck: unexpected.length,
        }),
    });
  }

  /**
   * The `deploy_token.unexpected_route` rows of one check; throws `WindowCheckFailure`. A route
   * list has no time, so a route counts when it differs from the zone's previous list (every route
   * of a zone never listed before), and the tokens it names are every token with that zone live
   * since that list. Such a route is expected only when one live token intends both its Worker
   * (`intendedScripts`) and its pattern (`intendedRoutes`), so a new or changed pattern that sends
   * traffic to an intended Worker counts too, and so does one token's pattern pointed at another
   * token's Worker. A changed existing route is expected only when the same live token also
   * intended its previous (script, pattern), so taking over another service's route or a scriptless
   * route counts even to an intended (script, pattern). A removed route, or one changed to run no
   * Worker at its previous pattern, counts unless one live token intended its previous
   * (pattern, script) — a teardown of a token's own route.
   */
  async #auditUnexpectedRoutes(
    routeDiffs: Map<string, ZoneRouteDiff>,
    windows: LiveWindow[]
  ): Promise<void> {
    const unexpected: {
      zone: string;
      route: { id: string; pattern: string; script: string | null };
      removed: boolean;
      previousScript: string | null;
      firstListOfZone: boolean;
      since: number | undefined;
      tokens: ReturnType<typeof liveTokens>;
    }[] = [];
    const windowIntends = (window: LiveWindow, script: string | null, pattern: string): boolean =>
      script !== null &&
      (window.routesByScript !== null
        ? (window.routesByScript.get(script)?.has(pattern) ?? false)
        : window.intended.has(script) && window.routes.has(pattern));
    const intends = (live: LiveWindow[], script: string | null, pattern: string): boolean =>
      live.some(window => windowIntends(window, script, pattern));
    const windowsByZone = new Map<string, LiveWindow[]>();
    for (const window of windows) {
      for (const zone of window.zones) {
        let list = windowsByZone.get(zone);
        if (list === undefined) {
          list = [];
          windowsByZone.set(zone, list);
        }
        list.push(window);
      }
    }
    for (const { zone, since, existing, changed, removed } of routeDiffs.values()) {
      const live = (windowsByZone.get(zone) ?? []).filter(
        window => since === undefined || window.to >= since
      );
      let tokens: ReturnType<typeof liveTokens> | undefined;
      const tokensForZone = () => (tokens ??= liveTokens(live));
      for (const route of changed) {
        const before = existing.get(route.id);
        const { script } = route;
        if (script !== null) {
          if (
            before === undefined
              ? intends(live, script, route.pattern)
              : live.some(
                  window =>
                    windowIntends(window, before.script, before.pattern) &&
                    windowIntends(window, script, route.pattern)
                )
          ) {
            continue;
          }
        } else if (
          before !== undefined &&
          route.pattern === before.pattern &&
          intends(live, before.script, before.pattern)
        ) {
          continue;
        }
        unexpected.push({
          zone,
          route: { id: route.id, pattern: route.pattern, script },
          removed: false,
          previousScript: before?.script ?? null,
          firstListOfZone: since === undefined,
          since,
          tokens: tokensForZone(),
        });
      }
      for (const routeId of removed) {
        const before = existing.get(routeId);
        if (before === undefined) continue;
        if (intends(live, before.script, before.pattern)) continue;
        unexpected.push({
          zone,
          route: { id: routeId, pattern: before.pattern, script: null },
          removed: true,
          previousScript: before.script,
          firstListOfZone: since === undefined,
          since,
          tokens: tokensForZone(),
        });
      }
    }
    if (unexpected.length === 0) return;
    unexpected.sort(
      (left, right) =>
        left.zone.localeCompare(right.zone) ||
        left.route.id.localeCompare(right.route.id) ||
        Number(left.removed) - Number(right.removed)
    );
    console.error('sts: deploy token window check: unexpected Workers routes', {
      count: unexpected.length,
    });
    await this.#pageEvidence({
      cursorKey: ROUTE_EVIDENCE_CURSOR_KEY,
      kind: 'route',
      entries: unexpected,
      pageSize: DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
      serializeTuple: entry => {
        const { tokens } = entry;
        return JSON.stringify([
          entry.zone,
          entry.route.id,
          entry.removed ? 'removed' : 'changed',
          entry.route.pattern,
          entry.route.script,
          entry.previousScript,
          entry.firstListOfZone,
          entry.since ?? null,
          [...tokens.tokenIds].sort(),
          [...tokens.workloads].sort(),
          [...tokens.runIds].sort(),
          [...tokens.intendedScripts].sort(),
        ]);
      },
      buildEvent: entry =>
        deployTokenUnexpectedRouteEvent({
          environment: this.#config.environment,
          zone: entry.zone,
          routeId: entry.route.id,
          pattern: entry.route.pattern,
          script: entry.route.script,
          removed: entry.removed,
          previousScript: entry.previousScript,
          firstListOfZone: entry.firstListOfZone,
          ...entry.tokens,
          unexpectedInCheck: unexpected.length,
        }),
    });
  }

  /** Appends one row of a window check; a failed append fails the check, which is retried. */
  async #appendCheckRow(event: AuditEvent): Promise<void> {
    try {
      await this.#audit.append(this.#stream, event);
    } catch (error) {
      throw new WindowCheckFailure(`audit append failed: ${errorName(error)}`);
    }
  }

  /**
   * One failed check of `batch`: each window is tried again later, after
   * `DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS` doubling per failure, and after
   * `DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS` failures it gets a `deploy_token.script_check_failed` row
   * and is no longer held (a window whose row cannot be written is tried again).
   */
  async #windowCheckFailed(batch: LiveWindow[], now: number, detail: string): Promise<void> {
    // A failed check abandons its paging diff: no cursor may leak into a later check.
    this.#clearEvidenceCursors();
    console.error('sts: deploy token window check failed', { detail, windows: batch.length });
    for (const { row } of batch) {
      const attempts = row.windowCheckAttempts + 1;
      const retry = {
        windowCheckAttempts: attempts,
        windowCheckRetryAt: now + DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS * 2 ** (attempts - 1),
      };
      let done = false;
      if (attempts >= DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS && row.tokenId !== null) {
        try {
          await this.#audit.append(
            this.#stream,
            deployTokenScriptCheckFailedEvent({
              environment: this.#config.environment,
              caller: GithubHttpCallerSchema.parse(JSON.parse(row.caller)),
              permissionSet: row.permissionSet,
              tokenId: row.tokenId,
              attempts,
              reason: detail,
            })
          );
          done = true;
        } catch (error) {
          console.error('sts: deploy token script_check_failed audit append failed', {
            reason: errorName(error),
          });
        }
      }
      this.#db
        .update(schema.deployToken)
        .set(done ? { ...retry, windowCheck: 'failed', windowCheckRetryAt: null } : retry)
        .where(eq(schema.deployToken.slot, row.slot))
        .run();
    }
  }

  /**
   * Deletes one expired token the sweep found, or one whose deletion failed before, and audits the
   * attempt. A failure keeps the token in `deploy_token_sweep_retry`, which the sweep passes over
   * from then on. A failure of the token's own (a 403, a 5xx, no answer, no credential) doubles its
   * wait up to the sweep's interval; a 401 or a 429 adds none, as the credential hold or
   * Cloudflare's wait already delays every call. Its `delete_failed` row is written once, until
   * Cloudflare deleted the token or no longer has it.
   */
  async #sweepDelete(
    orphan: ListedToken,
    retry: DeployTokenSweepRetryRow | undefined
  ): Promise<DeployTokenDeletionResult> {
    const failure = await this.#deleteAtCloudflare(orphan.id);
    const result: DeployTokenDeletionResult =
      failure === null ? 'deleted' : failure === 'gone' ? 'gone' : 'delete_failed';
    const recordRetry = (attempts: number, retryAt: number) => {
      this.#db
        .insert(schema.deployTokenSweepRetry)
        .values({
          tokenId: orphan.id,
          tokenName: orphan.name,
          expiresAt: orphan.expiresAt,
          retryAt,
          attempts,
        })
        .onConflictDoUpdate({
          target: schema.deployTokenSweepRetry.tokenId,
          set: { retryAt, attempts },
        })
        .run();
    };
    if (failure !== null && failure !== 'gone') {
      console.error('sts: deploy token sweep deletion failed; it is tried again later', {
        detail: failure.detail,
      });
      this.#noteFailure(failure);
      const own = !failure.credentialRefused && failure.retryAfterMs === null;
      const attempts = (retry?.attempts ?? 0) + (own ? 1 : 0);
      const now = Date.now();
      const retryAt = own
        ? now +
          Math.min(
            DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
            DEPLOY_TOKEN_DELETE_RETRY_MS * 2 ** (attempts - 1)
          )
        : now;
      recordRetry(attempts, retryAt);
      if (retry?.failureAudited === true) return result;
    }
    try {
      await this.#audit.append(
        this.#stream,
        deployTokenReapedEvent({
          environment: this.#config.environment,
          source: 'sweep',
          caller: null,
          permissionSet: null,
          tokenId: orphan.id,
          tokenName: orphan.name,
          expiresAt: orphan.expiresAt,
          result,
        })
      );
    } catch (error) {
      console.error('sts: deploy token sweep audit append failed', { reason: errorName(error) });
      if (result !== 'delete_failed') {
        const attempts = (retry?.attempts ?? 0) + 1;
        const retryAt =
          Date.now() +
          Math.min(
            DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
            DEPLOY_TOKEN_DELETE_RETRY_MS * 2 ** (attempts - 1)
          );
        recordRetry(attempts, retryAt);
      }
      return result;
    }
    if (result === 'delete_failed') {
      this.#db
        .update(schema.deployTokenSweepRetry)
        .set({ failureAudited: true })
        .where(eq(schema.deployTokenSweepRetry.tokenId, orphan.id))
        .run();
    } else {
      this.#db
        .delete(schema.deployTokenSweepRetry)
        .where(eq(schema.deployTokenSweepRetry.tokenId, orphan.id))
        .run();
    }
    return result;
  }

  /**
   * Narrows a listed page's expired tokens of this environment to the orphans STS holds no row for
   * and has no pending deletion retry for, deduplicating ids in listed order. The lookups are
   * batched in bounded-size IN queries so a page costs O(1) SQL statements instead of one per
   * token.
   */
  #sweepOrphans(candidates: ListedToken[]): ListedToken[] {
    if (candidates.length === 0) return [];
    const seen = new Set<string>();
    const unique: ListedToken[] = [];
    for (const token of candidates) {
      if (seen.has(token.id)) continue;
      seen.add(token.id);
      unique.push(token);
    }
    const known = new Set<string>();
    for (let start = 0; start < unique.length; start += DEPLOY_TOKEN_LOOKUP_CHUNK_SIZE) {
      const ids = unique
        .slice(start, start + DEPLOY_TOKEN_LOOKUP_CHUNK_SIZE)
        .map(token => token.id);
      const rows = this.#db
        .select({ tokenId: schema.deployToken.tokenId })
        .from(schema.deployToken)
        .where(inArray(schema.deployToken.tokenId, ids))
        .all();
      for (const row of rows) {
        if (row.tokenId !== null) known.add(row.tokenId);
      }
    }
    const missing = unique.filter(token => !known.has(token.id));
    if (missing.length === 0) return [];
    const pending = new Set<string>();
    for (let start = 0; start < missing.length; start += DEPLOY_TOKEN_LOOKUP_CHUNK_SIZE) {
      const ids = missing
        .slice(start, start + DEPLOY_TOKEN_LOOKUP_CHUNK_SIZE)
        .map(token => token.id);
      const rows = this.#db
        .select({ tokenId: schema.deployTokenSweepRetry.tokenId })
        .from(schema.deployTokenSweepRetry)
        .where(inArray(schema.deployTokenSweepRetry.tokenId, ids))
        .all();
      for (const row of rows) pending.add(row.tokenId);
    }
    return missing.filter(token => !pending.has(token.id));
  }

  /**
   * Tries again, by id, the sweep's failed deletions that are due, at most `budget`, the longest
   * due first, and returns how many it tried. Stops while the credential hold or a 429's wait runs.
   */
  async #retrySweepDeletions(budget: number): Promise<number> {
    if (budget <= 0 || this.#config.cloudflareDeployAccountId === null) return 0;
    const due = this.#db
      .select()
      .from(schema.deployTokenSweepRetry)
      .where(lte(schema.deployTokenSweepRetry.retryAt, Date.now()))
      .orderBy(asc(schema.deployTokenSweepRetry.retryAt))
      .limit(budget)
      .all();
    let tried = 0;
    for (const retry of due) {
      if (Date.now() < this.#cloudflareResumeAt()) break;
      tried += 1;
      await this.#sweepDelete(
        {
          id: retry.tokenId,
          name: retry.tokenName,
          expiresAt: retry.expiresAt,
        },
        retry
      );
    }
    return tried;
  }

  /** The earliest time a row is due for deletion, or null for none. */
  #nextRowPruneAt(): number | null {
    const row = nextRowPruneQuery(this.#db).get();
    if (row === undefined || row.end === null) return null;
    // Coalesce onto the prune cadence: a wave of rows ending seconds apart is pruned by
    // the one alarm at the next cadence boundary instead of a 1 Hz alarm per row. An
    // overdue boundary is already past, and `#scheduleAlarm`'s floor fires it at once.
    return coalescedRowPruneAt(row.end + DEPLOY_TOKEN_ROW_RETENTION_MS);
  }

  /** The earliest budget end of a `pending` row no creation of this instance holds, or null. */
  #nextInterruptedCreation(): number | null {
    const deadlines = pendingCreationsQuery(this.#db)
      .all()
      .filter(row => !this.#creating.has(row.slot))
      .map(row => row.deadline);
    return deadlines.length === 0 ? null : Math.min(...deadlines);
  }

  /** The earliest expiry of a handed-over token not yet owed for deletion, or null. */
  #nextExpiry(): number | null {
    const row = nextExpiryQuery(this.#db).get();
    return row?.at ?? null;
  }

  /**
   * When the next window check is owed: the earliest window end plus tolerance, or its retry time,
   * of a handed-over token whose check has not ended; null for none.
   */
  #nextWindowCheck(): number | null {
    const row = nextWindowCheckQuery(this.#db).get();
    return row?.at ?? null;
  }

  /** True when a stored alarm is armed and not abandoned in the past. */
  async #hasLiveAlarm(now: number): Promise<boolean> {
    try {
      const stored = await this.ctx.storage.getAlarm();
      return stored !== null && !isStalePastAlarm(stored, now);
    } catch (error) {
      // Treat an unreadable alarm as missing so initialization and refusals still complete and
      // the scheduling path records recovery for the next call.
      console.warn('sts: deploy token alarm could not be read', {
        reason: errorName(error),
      });
      return false;
    }
  }

  /** True while owed deletions and sweep retries keep the after-alarm retry throttle. */
  #withinAfterAlarmWindow(now: number): boolean {
    return (
      this.#lastAlarmCompletedAt !== null &&
      now < this.#lastAlarmCompletedAt + DEPLOY_TOKEN_DELETE_RETRY_MS
    );
  }

  /** Schedules the next alarm; a storage failure is logged and retried by the next call. */
  async #tryScheduleAlarm(now: number, failed: boolean, afterAlarm = false): Promise<void> {
    try {
      await this.#scheduleAlarm(now, failed, afterAlarm);
      this.#alarmRecoveryNeeded = false;
    } catch (error) {
      this.#alarmRecoveryNeeded = true;
      console.warn('sts: deploy token alarm could not be scheduled', {
        reason: errorName(error),
      });
    }
  }

  /**
   * Sets the alarm to the earliest of the audit work, the next owed deletion, the next expiry, the
   * next window check, an interrupted creation, the next retry of a failed sweep deletion, the
   * sweep and the row prune. After an alarm (`afterAlarm`), owed deletions and sweep retries wait
   * at least `DEPLOY_TOKEN_DELETE_RETRY_MS`, so retries make at most
   * `DEPLOY_TOKEN_DELETES_PER_ALARM` Cloudflare deletes per 30 seconds whatever the number of
   * owed tokens. Deletions and the window check wait out the credential hold.
   */
  async #scheduleAlarm(now: number, failed: boolean, afterAlarm = false): Promise<void> {
    // In the alarm handler the retry throttle runs from this run; a later recovery call keeps the
    // original deadline so it neither shortens nor extends the throttle started by that alarm.
    const retryFloor =
      (this.#servicingAlarm ? now : (this.#lastAlarmCompletedAt ?? now)) +
      DEPLOY_TOKEN_DELETE_RETRY_MS;
    let target = this.#audit.nextAlarmAt(now, failed) ?? Number.POSITIVE_INFINITY;
    const [nextDeletion] = this.#owedDeletions(Number.MAX_SAFE_INTEGER, 1);
    if (nextDeletion !== undefined) {
      const due = Math.max(nextDeletion.deleteRetryAt ?? now, this.#cloudflareResumeAt());
      target = Math.min(target, afterAlarm ? Math.max(due, retryFloor) : due);
    }
    const windowCheck = this.#nextWindowCheck();
    if (windowCheck !== null && this.#config.cloudflareDeployAccountId !== null) {
      target = Math.min(target, Math.max(windowCheck, this.#cloudflareResumeAt()));
    }
    const expiry = this.#nextExpiry();
    if (expiry !== null) target = Math.min(target, expiry, now + DEPLOY_TOKEN_REVOKE_CHECK_MS);
    const interrupted = this.#nextInterruptedCreation();
    if (interrupted !== null) target = Math.min(target, interrupted);
    const sweepRetry =
      this.#db
        .select({ at: sql<number | null>`min(${schema.deployTokenSweepRetry.retryAt})` })
        .from(schema.deployTokenSweepRetry)
        .get()?.at ?? null;
    if (sweepRetry !== null && this.#config.cloudflareDeployAccountId !== null) {
      const due = Math.max(sweepRetry, this.#cloudflareResumeAt());
      target = Math.min(target, afterAlarm ? Math.max(due, retryFloor) : due);
    }
    const sweep = this.#db
      .select({ at: schema.deployTokenSweep.nextSweepAt })
      .from(schema.deployTokenSweep)
      .where(eq(schema.deployTokenSweep.id, 1))
      .get();
    if (sweep !== undefined && this.#config.cloudflareDeployAccountId !== null) {
      target = Math.min(target, sweep.at);
    }
    const rowPrune = this.#nextRowPruneAt();
    if (rowPrune !== null) target = Math.min(target, rowPrune);
    if (target === Number.POSITIVE_INFINITY) return;
    // Keep the stored alarm no earlier than the active 429 `Retry-After` hold so a cold start
    // cannot wake inside the wait and attempt Cloudflare calls again. The hold is persisted too;
    // while it runs, replace an earlier stored alarm outright: `scheduleAt` would keep it and let
    // the alarm fire inside the wait.
    const heldUntil = this.#cloudflareHoldUntil > now ? this.#cloudflareHoldUntil : 0;
    const scheduledAt = Math.max(target, now + 1_000, heldUntil);
    if (heldUntil > 0) {
      await this.#alarm.replaceAt(scheduledAt);
    } else {
      await this.#alarm.scheduleAt(scheduledAt);
    }
  }
}
