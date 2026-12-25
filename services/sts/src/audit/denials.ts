import {
  AudienceSchema,
  BUNDLE_DENIED_REASONS,
  CloudflareTokenIdSchema,
  DB_MIGRATION_LEASE_DENIED_REASONS,
  DB_MIGRATION_LEASE_LIMITED_REASONS,
  DbMigrationLeaseIdSchema,
  DbMigrationLeaseTargetSchema,
  DEPLOY_TOKEN_DENIED_REASONS,
  DEPLOY_TOKEN_LIMITED_REASONS,
  GITHUB_APP_TOKEN_DENIED_REASONS,
  GITHUB_APP_TOKEN_LIMITED_REASONS,
  MINT_DENIED_REASONS,
  ScopeSchema,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { DENIAL_DISPATCH_LEASE_MS, DENIAL_OBJECT_DEADLINE_MS } from '../constants';
import { errorName } from '../dos/common';
import { mintDoCapability } from '../dos/capability-auth';
import { getDenialStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { callWithDeadline } from '../rpc';

/**
 * Why STS refused a token request: a per-token reason, or a whole call whose identity verified but
 * whose policy does not fit it (`identity_rejected`, `environment_mismatch`).
 */
export const TOKEN_DENIED_REASONS = [
  ...MINT_DENIED_REASONS,
  'identity_rejected',
  'environment_mismatch',
] as const;
export type TokenDeniedReason = (typeof TOKEN_DENIED_REASONS)[number];

/**
 * Why STS refused a Cloudflare deploy token or its revoke: the caller's answer (`denied` or
 * `limited`), or, for a revoke the caller hears as `not_found`, whether the token is another
 * workload's (`not_owner`), another GitHub run's of the same workload (`other_run`), or one STS
 * never issued (`unknown_token`).
 */
export const DEPLOY_TOKEN_DENIAL_REASONS = [
  ...DEPLOY_TOKEN_DENIED_REASONS,
  ...DEPLOY_TOKEN_LIMITED_REASONS,
  'not_owner',
  'other_run',
  'unknown_token',
] as const;
export type DeployTokenDenialReason = (typeof DEPLOY_TOKEN_DENIAL_REASONS)[number];

/**
 * Why STS refused a GitHub App installation token: the caller's answer (`denied` or `limited`).
 */
export const GITHUB_APP_TOKEN_DENIAL_REASONS = [
  ...GITHUB_APP_TOKEN_DENIED_REASONS,
  ...GITHUB_APP_TOKEN_LIMITED_REASONS,
] as const;
export type GithubAppTokenDenialReason = (typeof GITHUB_APP_TOKEN_DENIAL_REASONS)[number];

/**
 * Why STS refused a DB migration lease or its revoke: the caller's answer (`denied` or `limited`),
 * or, for a revoke the caller hears as `not_found`, whether the lease belongs to another workload
 * (`not_owner`), another GitHub run (`other_run`), or was never issued (`unknown_lease`).
 */
export const DB_MIGRATION_LEASE_DENIAL_REASONS = [
  ...DB_MIGRATION_LEASE_DENIED_REASONS,
  ...DB_MIGRATION_LEASE_LIMITED_REASONS,
  'not_owner',
  'other_run',
  'unknown_lease',
] as const;
export type DbMigrationLeaseDenialReason = (typeof DB_MIGRATION_LEASE_DENIAL_REASONS)[number];

/** Whether the caller asked to create a CI credential or revoke it. */
export type CiCredentialOperation = 'create' | 'revoke';

/**
 * What a deploy-token or DB migration lease denial asked for. Rows in flight from a version
 * before `operation` existed carry only the id a revoke names, so that id decides for them.
 */
export function denialOperation(
  denial: DeployTokenDenial | DbMigrationLeaseDenial
): CiCredentialOperation {
  switch (denial.kind) {
    case 'deploy_token':
      return denial.operation ?? (denial.tokenId === undefined ? 'create' : 'revoke');
    case 'db_migration_lease':
      return denial.operation ?? (denial.leaseId === undefined ? 'create' : 'revoke');
    default: {
      const exhaustive: never = denial;
      throw new Error(`sts: unknown denial kind: ${String(exhaustive)}`);
    }
  }
}

type DenialBase = {
  /** `worker-binding` for a Worker's STS binding; `http` for a provider token on a route. */
  channel: 'worker-binding' | 'http';
  actor: string;
  claims: Record<string, string>;
};

/**
 * A refused bundle read from a caller STS identified: a Worker with valid props, or a provider
 * token whose signature verified. Claims are the provider's stable ids (never the token). `kind`
 * is absent on denials recorded before token denials existed.
 */
export type BundleDenial = DenialBase & {
  kind?: 'bundle';
  reason: (typeof BUNDLE_DENIED_REASONS)[number];
};

/** A refused token from an identified caller; a whole-call refusal names no audience or scope. */
export type TokenDenial = DenialBase & {
  kind: 'token';
  reason: TokenDeniedReason;
  audience?: string;
  scope?: string;
};

/** A refused deploy token or revoke from an identified caller; a revoke names the token id. */
export type DeployTokenDenial = DenialBase & {
  kind: 'deploy_token';
  reason: DeployTokenDenialReason;
  /**
   * What the caller asked for. Absent on rows from before the field existed; `denialOperation`
   * infers it from the revoke id.
   */
  operation?: CiCredentialOperation;
  tokenId?: string;
};

/** A refused GitHub App installation token from an identified caller. */
export type GithubAppTokenDenial = DenialBase & {
  kind: 'github_app_token';
  reason: GithubAppTokenDenialReason;
};

/** A refused DB migration lease or revoke from an identified caller. */
export type DbMigrationLeaseDenial = DenialBase & {
  kind: 'db_migration_lease';
  reason: DbMigrationLeaseDenialReason;
  /**
   * What the caller asked for. Absent on rows from before the field existed; `denialOperation`
   * infers it from the revoke id.
   */
  operation?: CiCredentialOperation;
  target?: DbMigrationLeaseTarget;
  leaseId?: string;
};
export type DenialByKind = {
  bundle: BundleDenial;
  token: TokenDenial;
  deploy_token: DeployTokenDenial;
  github_app_token: GithubAppTokenDenial;
  db_migration_lease: DbMigrationLeaseDenial;
};
export type DenialKind = keyof DenialByKind;
export type Denial = DenialByKind[DenialKind];
export type DenialReason = DenialByKind[DenialKind]['reason'];

/** Typed handlers for every denial kind, including the legacy kind-less bundle row. */
export type DenialKindHandlers<T> = {
  [K in DenialKind]: (denial: DenialByKind[K]) => T;
};

/** Dispatches a denial by kind and fails closed on an unrecognized runtime kind. */
export function withDenialKind<T>(denial: Denial, handlers: DenialKindHandlers<T>): T {
  const kind: unknown = (denial as { kind?: unknown }).kind;
  switch (denial.kind) {
    case undefined:
    case 'bundle':
      return handlers.bundle(denial as BundleDenial);
    case 'token':
      return handlers.token(denial as TokenDenial);
    case 'deploy_token':
      return handlers.deploy_token(denial as DeployTokenDenial);
    case 'github_app_token':
      return handlers.github_app_token(denial as GithubAppTokenDenial);
    case 'db_migration_lease':
      return handlers.db_migration_lease(denial as DbMigrationLeaseDenial);
    default: {
      const exhaustive: never = denial;
      throw new Error(`sts: unknown denial kind: ${denialKindLabel(kind ?? exhaustive)}`);
    }
  }
}

function denialKindLabel(kind: unknown): string {
  return typeof kind === 'string' ? kind : Object.prototype.toString.call(kind);
}

/** The longest actor, claim value, audience or scope a denial row holds. */
export const DENIAL_FIELD_MAX_LENGTH = 256;

const DenialBaseSchema = {
  channel: z.enum(['worker-binding', 'http']),
  actor: z.string().min(1).max(DENIAL_FIELD_MAX_LENGTH),
  claims: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.string().max(DENIAL_FIELD_MAX_LENGTH))
    .refine(claims => Object.keys(claims).length <= 16, { message: 'at most 16 claims' }),
};

/** Persisted overflow row key contract shared by isolate buffering and the Durable Object. */
export const OVERFLOW_KEY_PREFIX = 'overflow:';
export const OVERFLOW_KEY_GLOB = `${OVERFLOW_KEY_PREFIX}*`;
export const OVERFLOW_ACTOR = 'overflow';
export const isOverflowKey = (key: string): boolean => key.startsWith(OVERFLOW_KEY_PREFIX);

const claimsKey = (denial: DenialBase): string[][] =>
  Object.keys(denial.claims)
    .sort()
    .map(name => [name, denial.claims[name]]);

const overflowBase = (denial: DenialBase) => ({
  channel: denial.channel,
  actor: denial.actor,
  claims: {},
});

type DenialKindContract<K extends DenialKind> = {
  schema: z.ZodType<DenialByKind[K]>;
  reasons: readonly DenialByKind[K]['reason'][];
  highCardinalityReasons: readonly DenialByKind[K]['reason'][];
  carriesOperation: boolean;
  key: (denial: DenialByKind[K]) => unknown[];
  overflowBucketPrefix: (denial: DenialByKind[K]) => string;
  overflowDenial: (denial: DenialByKind[K]) => DenialByKind[K];
};

/**
 * The single contract for every denial kind: validation, merge key, overflow bucket, overflow
 * payload, high-cardinality reasons and overflow capacity all derive from this registry.
 */
export const DENIAL_KIND_CONTRACTS = {
  bundle: {
    schema: z.strictObject({
      ...DenialBaseSchema,
      kind: z.literal('bundle').optional(),
      reason: z.enum(BUNDLE_DENIED_REASONS),
    }),
    reasons: BUNDLE_DENIED_REASONS,
    highCardinalityReasons: ['unknown_workload'],
    carriesOperation: false,
    key: denial => [denial.channel, denial.reason, denial.actor, claimsKey(denial)],
    overflowBucketPrefix: denial => `${OVERFLOW_KEY_PREFIX}${denial.channel}:${denial.reason}:`,
    overflowDenial: denial => ({ ...overflowBase(denial), reason: denial.reason }),
  },
  token: {
    schema: z.strictObject({
      ...DenialBaseSchema,
      kind: z.literal('token'),
      reason: z.enum(TOKEN_DENIED_REASONS),
      audience: AudienceSchema.max(DENIAL_FIELD_MAX_LENGTH).optional(),
      scope: ScopeSchema.max(DENIAL_FIELD_MAX_LENGTH).optional(),
    }),
    reasons: TOKEN_DENIED_REASONS,
    highCardinalityReasons: ['unknown_workload', 'unknown_scope'],
    carriesOperation: false,
    key: denial => [
      'token',
      denial.channel,
      denial.reason,
      denial.actor,
      denial.audience ?? null,
      denial.scope ?? null,
      claimsKey(denial),
    ],
    overflowBucketPrefix: denial =>
      `${OVERFLOW_KEY_PREFIX}${denial.channel}:token:${denial.reason}:`,
    overflowDenial: denial => ({ ...overflowBase(denial), kind: 'token', reason: denial.reason }),
  },
  deploy_token: {
    schema: z.strictObject({
      ...DenialBaseSchema,
      kind: z.literal('deploy_token'),
      reason: z.enum(DEPLOY_TOKEN_DENIAL_REASONS),
      operation: z.enum(['create', 'revoke']).optional(),
      tokenId: CloudflareTokenIdSchema.optional(),
    }),
    reasons: DEPLOY_TOKEN_DENIAL_REASONS,
    highCardinalityReasons: ['unknown_workload', 'unknown_token', 'not_owner', 'other_run'],
    carriesOperation: true,
    key: denial => [
      'deploy_token',
      denial.channel,
      denial.reason,
      denial.actor,
      denialOperation(denial),
      denial.tokenId ?? null,
      claimsKey(denial),
    ],
    overflowBucketPrefix: denial =>
      `${OVERFLOW_KEY_PREFIX}${denial.channel}:deploy_token:${denialOperation(denial)}:${denial.reason}:`,
    overflowDenial: denial => ({
      ...overflowBase(denial),
      kind: 'deploy_token',
      reason: denial.reason,
      operation: denialOperation(denial),
    }),
  },
  github_app_token: {
    schema: z.strictObject({
      ...DenialBaseSchema,
      kind: z.literal('github_app_token'),
      reason: z.enum(GITHUB_APP_TOKEN_DENIAL_REASONS),
    }),
    reasons: GITHUB_APP_TOKEN_DENIAL_REASONS,
    highCardinalityReasons: ['unknown_workload'],
    carriesOperation: false,
    key: denial => [
      'github_app_token',
      denial.channel,
      denial.reason,
      denial.actor,
      claimsKey(denial),
    ],
    overflowBucketPrefix: denial =>
      `${OVERFLOW_KEY_PREFIX}${denial.channel}:github_app_token:${denial.reason}:`,
    overflowDenial: denial => ({
      ...overflowBase(denial),
      kind: 'github_app_token',
      reason: denial.reason,
    }),
  },
  db_migration_lease: {
    schema: z.strictObject({
      ...DenialBaseSchema,
      kind: z.literal('db_migration_lease'),
      reason: z.enum(DB_MIGRATION_LEASE_DENIAL_REASONS),
      operation: z.enum(['create', 'revoke']).optional(),
      target: DbMigrationLeaseTargetSchema.optional(),
      leaseId: DbMigrationLeaseIdSchema.optional(),
    }),
    reasons: DB_MIGRATION_LEASE_DENIAL_REASONS,
    highCardinalityReasons: ['unknown_workload', 'unknown_lease', 'not_owner', 'other_run'],
    carriesOperation: true,
    key: denial => [
      'db_migration_lease',
      denial.channel,
      denial.reason,
      denial.actor,
      denialOperation(denial),
      denial.target ?? null,
      denial.leaseId ?? null,
      claimsKey(denial),
    ],
    overflowBucketPrefix: denial =>
      `${OVERFLOW_KEY_PREFIX}${denial.channel}:db_migration_lease:${denialOperation(denial)}:${denial.reason}:`,
    overflowDenial: denial => ({
      ...overflowBase(denial),
      kind: 'db_migration_lease',
      reason: denial.reason,
      operation: denialOperation(denial),
    }),
  },
} satisfies { [K in DenialKind]: DenialKindContract<K> };

const DENIAL_SCHEMAS = Object.values(DENIAL_KIND_CONTRACTS).map(
  contract => contract.schema
) as unknown as [z.ZodType<Denial>, ...z.ZodType<Denial>[]];

export const DenialSchema: z.ZodType<Denial> = z.union(DENIAL_SCHEMAS);

/** Identical denials in one minute merge into one row; this is the identity they merge on. */
export function denialKey(denial: Denial): string {
  return withDenialKind<string>(denial, {
    bundle: value => JSON.stringify(DENIAL_KIND_CONTRACTS.bundle.key(value)),
    token: value => JSON.stringify(DENIAL_KIND_CONTRACTS.token.key(value)),
    deploy_token: value => JSON.stringify(DENIAL_KIND_CONTRACTS.deploy_token.key(value)),
    github_app_token: value => JSON.stringify(DENIAL_KIND_CONTRACTS.github_app_token.key(value)),
    db_migration_lease: value =>
      JSON.stringify(DENIAL_KIND_CONTRACTS.db_migration_lease.key(value)),
  });
}

/**
 * Reasons whose distinct key carries a caller-chosen id (a scope, token or lease the caller
 * invented, or a revoke probe against another owner's id): one actor can mint unlimited
 * distinct keys from them, so they always count as per-actor overflow, never as named rows.
 */
export const HIGH_CARDINALITY_DENIAL_REASONS: Record<string, true> = Object.fromEntries(
  Object.values(DENIAL_KIND_CONTRACTS).flatMap(contract =>
    (contract.highCardinalityReasons as readonly string[]).map(reason => [reason, true] as const)
  )
);

function isHighCardinalityReason<K extends DenialKind>(
  kind: K,
  reason: DenialByKind[K]['reason']
): boolean {
  const reasons: readonly string[] = DENIAL_KIND_CONTRACTS[kind].highCardinalityReasons;
  return reasons.includes(reason);
}

/** Whether this denial's reason carries a caller-chosen id and must never take a named row. */
export function isHighCardinalityDenial(denial: Denial): boolean {
  return withDenialKind<boolean>(denial, {
    bundle: value => isHighCardinalityReason('bundle', value.reason),
    token: value => isHighCardinalityReason('token', value.reason),
    deploy_token: value => isHighCardinalityReason('deploy_token', value.reason),
    github_app_token: value => isHighCardinalityReason('github_app_token', value.reason),
    db_migration_lease: value => isHighCardinalityReason('db_migration_lease', value.reason),
  });
}

/** Distinct named denials one actor may file per channel per minute before overflow. */
export const MAX_DISTINCT_PER_ACTOR_PER_MINUTE = 20;

/**
 * Distinct actors one overflow bucket (channel, kind, operation, reason) may hold per minute
 * before further actors collapse into that bucket's actor-less row (`actor: 'overflow'`).
 * Actor attribution stays for the first, low-cardinality actors; a flood of distinct actors
 * under one high-cardinality reason (e.g. `unknown_workload`) can no longer mint an unbounded
 * distinct overflow row per actor in the denial object.
 */
export const MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE = 20;

/** The prefix shared by every overflow row key of one bucket, ending at the actor segment. */
export function overflowBucketPrefix(denial: Denial): string {
  return withDenialKind<string>(denial, {
    bundle: value => DENIAL_KIND_CONTRACTS.bundle.overflowBucketPrefix(value),
    token: value => DENIAL_KIND_CONTRACTS.token.overflowBucketPrefix(value),
    deploy_token: value => DENIAL_KIND_CONTRACTS.deploy_token.overflowBucketPrefix(value),
    github_app_token: value => DENIAL_KIND_CONTRACTS.github_app_token.overflowBucketPrefix(value),
    db_migration_lease: value =>
      DENIAL_KIND_CONTRACTS.db_migration_lease.overflowBucketPrefix(value),
  });
}

export function overflowBucketRange(denial: Denial): { start: string; end: string } {
  const start = overflowBucketPrefix(denial);
  return { start, end: `${start.slice(0, -1)};` };
}

/** The row that counts a reason's denials past the per-minute distinct limit, per channel+actor. */
export const overflowKey = (denial: Denial): string =>
  `${overflowBucketPrefix(denial)}${denial.actor}`;

/** The buffer's own actor-less row key, distinct from a caller named `overflow`. */
function collapsedOverflowKey(denial: Denial): string {
  return `collapsed:${overflowBucketPrefix(denial)}`;
}

export const collapsedOverflowDenial = (denial: Denial): Denial =>
  overflowDenial({ ...denial, actor: OVERFLOW_ACTOR });

/** What an overflow row records: kind, channel, reason and the verified actor, no caller ids. */
export function overflowDenial(denial: Denial): Denial {
  return withDenialKind<Denial>(denial, {
    bundle: value => DENIAL_KIND_CONTRACTS.bundle.overflowDenial(value),
    token: value => DENIAL_KIND_CONTRACTS.token.overflowDenial(value),
    deploy_token: value => DENIAL_KIND_CONTRACTS.deploy_token.overflowDenial(value),
    github_app_token: value => DENIAL_KIND_CONTRACTS.github_app_token.overflowDenial(value),
    db_migration_lease: value => DENIAL_KIND_CONTRACTS.db_migration_lease.overflowDenial(value),
  });
}

/** Distinct denials one isolate sends per minute before it counts the rest as overflow. */
export const MAX_ISOLATE_DISTINCT_PER_MINUTE = 100;

/**
 * Overflow rows one minute can hold: one per kind and reason per channel, and one per operation
 * for the two kinds that carry one. DenialBuffer's per-minute cap lets a batch hold this many
 * overflow entries past the distinct ones, so the denial object's validation accepts every batch
 * the buffer can build.
 */
export const MAX_OVERFLOW_KEYS = Object.values(DENIAL_KIND_CONTRACTS).reduce(
  (total, contract) => total + contract.reasons.length * 2 * (contract.carriesOperation ? 2 : 1),
  0
);

/**
 * Denials sent in one record call: `count` occurrences of `denial` (or of its reason when
 * `overflow`) in the UTC minute `minute` (`YYYY-MM-DDTHH:MM`) they happened in.
 */
export type DenialCount = { denial: Denial; count: number; overflow: boolean; minute: string };

/** After a failed send an isolate only counts for this long, doubling per failure up to the cap. */
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_CAP_MS = 60_000;

/** A failed send's counts wait at most this many entries for the next hop; older ones are dropped. */
const MAX_RETRY_ENTRIES = 2 * MAX_ISOLATE_DISTINCT_PER_MINUTE;

export const DenialCountsSchema: z.ZodType<DenialCount[]> = z
  .array(
    z.strictObject({
      denial: DenialSchema,
      count: z.number().int().positive().max(1_000_000),
      overflow: z.boolean(),
      minute: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    })
  )
  .min(1)
  .max(MAX_RETRY_ENTRIES + MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_OVERFLOW_KEYS);

const DENIAL_COUNT_MAX = 1_000_000;

function saturate(count: number): number {
  return Math.min(DENIAL_COUNT_MAX, Math.max(1, Math.floor(count) || 1));
}

export function utcMinute(time: number): string {
  return new Date(time).toISOString().slice(0, 16);
}

/** The key an entry merges on: the overflow row of a reason, or the distinct denial. */
function entryKey(count: { denial: Denial; overflow: boolean }): string {
  return count.overflow ? overflowKey(count.denial) : denialKey(count.denial);
}

/**
 * One distinct denial of the current minute. `unsent` counts occurrences not yet handed to the
 * denial object; `sent` is false until a send of this entry succeeded or is in flight.
 */
type Pending = {
  minute: string;
  denial: Denial;
  overflow: boolean;
  /** True for a bucket's actor-less row, kept apart from any per-actor row. */
  collapsed: boolean;
  unsent: number;
  sent: boolean;
};

/** One denial-object hop: the counts of this batch, sent to the denial object of the caller's env. */
type DenialSend = (counts: DenialCount[]) => Promise<void>;

/** A count in flight with the pending row it came from, so a failed send restores that row. */
type InFlight = { count: DenialCount; pendingKey?: string };

/**
 * Merges identical denials in one isolate per minute before the denial object hop. The first
 * occurrence of a denial in a minute is sent at once; repeats are only counted, and the counts of
 * a minute that has ended ride along with the next hop this isolate makes, each with its own
 * minute. So one isolate sends at most one record call per distinct denial per minute, and a
 * replayed token costs no hop at all after its first use. The denials of one request (a mint call
 * refused for several audiences) go out in one hop. A failed send gives its counts back and
 * starts a backoff (10 s, doubling to 60 s, reset by a success) during which every denial is only
 * counted; the first denial after it sends everything held. So an isolate makes at most one hop
 * per backoff period while the denial object fails. Past `MAX_ISOLATE_DISTINCT_PER_MINUTE` distinct
 * denials a minute, further ones are counted per channel, kind and reason as overflow. Counts still
 * pending when the isolate ends are lost.
 */
export class DenialBuffer {
  private readonly pending = new Map<string, Pending>();
  private pendingNamed = 0;
  private pendingOverflow = 0;
  /** The single UTC minute every pending entry belongs to, or undefined while pending is empty. */
  private pendingMinute: string | undefined;
  /** Non-overflow pending entries per (channel, actor). */
  private readonly namedByActor = new Map<string, number>();
  /** Per bucket's actor-less key, the set of its active per-actor overflow keys in pending. */
  private readonly overflowPerActorByBucket = new Map<string, Set<string>>();
  /** Pending keys whose entries are not yet sent (or restored after a failed send). */
  private readonly unsentKeys = new Set<string>();
  /** Ended or returned counts for the next hop, keyed by minute and denial. */
  private retry = new Map<string, DenialCount>();
  private failures = 0;
  private holdUntil = 0;
  /** The single dispatch in flight, or an abandoned hop waiting for its lease to expire. */
  private activeDispatch: { startedAt: number; items: InFlight[] } | undefined;

  constructor(
    private readonly now: () => number,
    private readonly onFailure: (error: unknown, counts: DenialCount[]) => void = () => {},
    private readonly dispatchLeaseMs: number = DENIAL_DISPATCH_LEASE_MS
  ) {}

  /**
   * Returns the hop to run after the response, or null when these denials only add to counts.
   * While a backoff after a failed send runs, every denial is only counted. `send` is the calling
   * request's hop, never captured: the buffer outlives the request that first used it.
   */
  add(send: DenialSend, ...denials: Denial[]): Promise<void> | null {
    const now = this.now();
    // Workers can tear down a cancelled waitUntil context without running the hop's finally
    // block, leaving activeDispatch set forever. Once its lease expires, reclaim the abandoned
    // hop, restore its counts, and let a later call take over.
    if (
      this.activeDispatch !== undefined &&
      now - this.activeDispatch.startedAt >= this.dispatchLeaseMs
    ) {
      const stale = this.activeDispatch;
      this.activeDispatch = undefined;
      const batch = stale.items.map(item => item.count);
      this.failures += 1;
      this.onFailure(new Error('sts: denial dispatch lease expired'), batch);
      for (const item of stale.items) this.restore(item);
      // One isolated teardown recovers immediately; consecutive stalled hops back off so they
      // cannot amplify retries across the isolate.
      if (this.failures > 1) {
        this.holdUntil = now + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 2));
      }
    }
    const minute = utcMinute(now);
    if (this.pendingMinute !== undefined && this.pendingMinute !== minute) {
      for (const entry of this.pending.values()) {
        if (entry.unsent > 0) this.keep(this.countOf(entry));
      }
      this.pending.clear();
      this.pendingNamed = 0;
      this.pendingOverflow = 0;
      this.pendingMinute = undefined;
      this.namedByActor.clear();
      this.overflowPerActorByBucket.clear();
      this.unsentKeys.clear();
    }

    for (const denial of denials) {
      const namedKey = isHighCardinalityDenial(denial) ? null : denialKey(denial);
      const actorNamed = this.namedByActor.get(`${denial.channel}:${denial.actor}`) ?? 0;
      const overflow =
        namedKey === null ||
        (!this.pending.has(namedKey) &&
          (this.pendingNamed >= MAX_ISOLATE_DISTINCT_PER_MINUTE ||
            actorNamed >= MAX_DISTINCT_PER_ACTOR_PER_MINUTE));
      let key = overflow || namedKey === null ? overflowKey(denial) : namedKey;
      let recorded = overflow ? overflowDenial(denial) : denial;
      let entry = this.pending.get(key);
      let collapsedRow = false;
      let collapsedForIncoming = false;
      if (entry === undefined && overflow) {
        // Only overflow denials compete for the overflow budget; named denials keep their
        // independent named budget even when every overflow slot is spent. Per bucket, at
        // most `MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE` per-actor rows are held;
        // further actors use that bucket's own actor-less row.
        const collapsedDenial = collapsedOverflowDenial(denial);
        const collapsedKey = collapsedOverflowKey(denial);
        const perActorCount = this.overflowPerActorByBucket.get(collapsedKey)?.size ?? 0;
        const overBucketCap = perActorCount >= MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE;
        const collapsed = this.pending.get(collapsedKey);
        const capsHit =
          this.pendingOverflow >= MAX_OVERFLOW_KEYS ||
          this.pending.size >= MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_OVERFLOW_KEYS;
        if (collapsed !== undefined) {
          // Once a bucket has collapsed this minute, every new actor routes to its
          // actor-less row; recreating per-actor rows would re-expand (and churn
          // dispatches for) a bucket already collapsed, e.g. by collapseLargest.
          entry = collapsed;
        } else if (overBucketCap) {
          if (capsHit) {
            // Collapsing a multi-entry bucket (this one qualifies) frees a slot for the
            // actor-less row; if that bucket was this one, the collapsed row is the target.
            const collapsedBucket = this.collapseLargestOverflowBucket();
            if (collapsedBucket === collapsedKey) {
              entry = this.pending.get(collapsedKey);
              collapsedForIncoming = entry !== undefined;
            }
          }
          if (entry === undefined) {
            key = collapsedKey;
            recorded = collapsedDenial;
            collapsedRow = true;
          }
        } else if (capsHit) {
          // Free a slot by collapsing the largest multi-entry bucket into its own
          // actor-less row (preserving its unsent counts). Never fold this denial into an
          // unrelated bucket or actor.
          const collapsedBucket = this.collapseLargestOverflowBucket();
          if (collapsedBucket === collapsedKey) {
            // The incoming bucket itself was collapsed: count into its new row
            // instead of recreating a per-actor row (or, for a genuine actor named
            // `overflow`, overwriting the collapsed row and corrupting pendingOverflow).
            entry = this.pending.get(collapsedKey);
            collapsedForIncoming = collapsed === undefined && entry !== undefined;
          } else if (collapsedBucket === undefined) {
            // Every bucket holds one entry, including this denial's bucket: collapsing
            // that single per-actor row reuses its own slot for the actor-less row.
            // Only a newly created collapsed row needs its sent flag reset for this
            // denial; an already-dispatched collapsed row stays sent so further
            // actors in this bucket batch until minute rollover (collapseOverflowBucket
            // itself clears sent when it merges unsent counts into an existing row).
            entry = this.collapseOverflowBucket(collapsedKey) ?? this.pending.get(collapsedKey);
            collapsedForIncoming = collapsed === undefined && entry !== undefined;
          }
          // Otherwise a slot is free now, so the per-actor row above is created as keyed.
        }
      }
      if (entry === undefined) {
        entry = {
          minute,
          denial: recorded,
          overflow,
          collapsed: collapsedRow,
          unsent: 0,
          sent: false,
        };
        this.pending.set(key, entry);
        this.pendingMinute = minute;
        this.unsentKeys.add(key);
        if (!overflow) {
          this.pendingNamed += 1;
          const actorKey = `${denial.channel}:${denial.actor}`;
          this.namedByActor.set(actorKey, (this.namedByActor.get(actorKey) ?? 0) + 1);
        } else {
          this.pendingOverflow += 1;
          if (!collapsedRow) {
            const collapsedKey = collapsedOverflowKey(denial);
            let keys = this.overflowPerActorByBucket.get(collapsedKey);
            if (keys === undefined) {
              keys = new Set();
              this.overflowPerActorByBucket.set(collapsedKey, keys);
            }
            keys.add(key);
          }
        }
      }
      // A row just collapsed for this denial may have sent=true with unsent=0 (its
      // predecessor entries were already sent); this increment makes it unsent, so the
      // next dispatch check must include it rather than skip it as already sent.
      if (collapsedForIncoming && entry.unsent === 0) {
        entry.sent = false;
        this.unsentKeys.add(collapsedOverflowKey(denial));
      }
      entry.unsent += 1;
    }
    if (now < this.holdUntil || this.activeDispatch !== undefined) return null;
    if (this.retry.size === 0 && this.unsentKeys.size === 0) return null;

    // Ended counts, the new entries, and any a failed send gave back go out with this hop.
    const batch: InFlight[] = [];
    for (const count of this.retry.values()) batch.push({ count });
    this.retry.clear();
    for (const key of this.unsentKeys) {
      const waiting = this.pending.get(key);
      if (waiting === undefined || waiting.sent) continue;
      batch.push({ count: this.countOf(waiting), pendingKey: key });
      waiting.sent = true;
    }
    this.unsentKeys.clear();
    return batch.length > 0 ? this.dispatch(send, batch) : null;
  }

  /**
   * Collapses a bucket's per-actor overflow rows into its actor-less row, summing unsent
   * counts (capped). A zero total never marks the collapsed row unsent, so no phantom
   * count is invented for rows already handed to the denial object.
   */
  private collapseOverflowBucket(collapsedKey: string): Pending | undefined {
    const perActorKeys = this.overflowPerActorByBucket.get(collapsedKey);
    const existing = this.pending.get(collapsedKey);
    if (perActorKeys === undefined || perActorKeys.size === 0) return existing;
    let first: Pending | undefined;
    let total = 0;
    let hasUnsent = false;
    for (const heldKey of perActorKeys) {
      const held = this.pending.get(heldKey);
      if (held === undefined) continue;
      if (first === undefined) first = held;
      total += held.unsent;
      if (held.unsent > 0) hasUnsent = true;
      this.pending.delete(heldKey);
      this.unsentKeys.delete(heldKey);
      this.pendingOverflow -= 1;
    }
    this.overflowPerActorByBucket.delete(collapsedKey);
    if (first === undefined) return existing;
    const unsent = hasUnsent ? saturate(total) : 0;
    if (existing !== undefined) {
      if (hasUnsent) {
        existing.unsent = saturate(existing.unsent + unsent);
        existing.sent = false;
        this.unsentKeys.add(collapsedKey);
      }
      return existing;
    }
    const collapsed: Pending = {
      minute: first.minute,
      denial: collapsedOverflowDenial(first.denial),
      overflow: true,
      collapsed: true,
      unsent,
      sent: !hasUnsent,
    };
    this.pending.set(collapsedKey, collapsed);
    this.pendingOverflow += 1;
    if (hasUnsent) this.unsentKeys.add(collapsedKey);
    return collapsed;
  }

  /**
   * Collapses the largest bucket holding at least two entries into its own actor-less row,
   * freeing at least one overflow slot. Returns that bucket's collapsed key, or undefined
   * when every bucket holds at most one entry.
   */
  private collapseLargestOverflowBucket(): string | undefined {
    let largestKey: string | undefined;
    let largestSize = 1;
    for (const [collapsedKey, perActorKeys] of this.overflowPerActorByBucket) {
      const size = perActorKeys.size + (this.pending.has(collapsedKey) ? 1 : 0);
      if (size > largestSize) {
        largestSize = size;
        largestKey = collapsedKey;
      }
    }
    if (largestKey === undefined) return undefined;
    this.collapseOverflowBucket(largestKey);
    return largestKey;
  }

  /** Moves an entry's unsent occurrences into a count for the batch. */
  private countOf(entry: Pending): DenialCount {
    const count: DenialCount = {
      denial: entry.denial,
      count: saturate(entry.unsent),
      overflow: entry.overflow,
      minute: entry.minute,
    };
    entry.unsent = 0;
    return count;
  }

  private async dispatch(send: DenialSend, items: InFlight[]): Promise<void> {
    const batch = items.map(item => item.count);
    const active = { startedAt: this.now(), items };
    this.activeDispatch = active;
    try {
      await send(batch);
      // A late settlement after the lease was reclaimed belongs to a superseded hop: it must
      // not reset a newer dispatch's backoff or failure state.
      if (this.activeDispatch !== active) return;
      if (this.now() >= this.holdUntil) {
        this.failures = 0;
        this.holdUntil = 0;
      }
    } catch (error) {
      if (this.activeDispatch !== active) return;
      this.failures += 1;
      this.holdUntil =
        this.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
      this.onFailure(error, batch);
      for (const item of items) this.restore(item);
    } finally {
      if (this.activeDispatch === active) this.activeDispatch = undefined;
    }
  }

  /** Holds an ended or returned count for the next hop, merged with one for the same minute. */
  private keep(count: DenialCount): void {
    const key = `${count.minute}\n${entryKey(count)}`;
    const held = this.retry.get(key);
    if (held !== undefined) held.count = saturate(held.count + count.count);
    else if (this.retry.size < MAX_RETRY_ENTRIES)
      this.retry.set(key, { ...count, count: saturate(count.count) });
    else if (!count.overflow) {
      // No room for the named row: its count still lands in the per-actor overflow row.
      this.keep({ ...count, denial: overflowDenial(count.denial), overflow: true });
    }
  }

  private restore(item: InFlight): void {
    const { count, pendingKey } = item;
    let entry = pendingKey === undefined ? undefined : this.pending.get(pendingKey);
    let entryKey = pendingKey;
    if (entry === undefined && count.overflow && pendingKey !== undefined) {
      // The row may have collapsed into its bucket's actor-less row while the send was in
      // flight; return its count there instead of recreating a per-actor row.
      const collapsedKey = collapsedOverflowKey(count.denial);
      entry = this.pending.get(collapsedKey);
      if (entry !== undefined) entryKey = collapsedKey;
    }
    if (entry !== undefined && entryKey !== undefined && entry.minute === count.minute) {
      entry.unsent = saturate(entry.unsent + count.count);
      entry.sent = false;
      this.unsentKeys.add(entryKey);
      return;
    }
    this.keep(count);
  }
}

const buffers = new Map<string, DenialBuffer>();

/**
 * Counts refused requests in this isolate's buffer and hands the one denial-object hop, if any, to
 * `waitUntil`, so it runs after the response. A failed hop is logged and its counts are kept for
 * the next hop: the request is refused either way. A denial the denial object would refuse
 * (`DenialSchema`) is logged and dropped here, so it never makes the valid denials of its hop, or
 * of later hops it would be retried with, fail too.
 */
export function recordDenial(
  env: Env,
  config: StsConfig,
  waitUntil: (promise: Promise<unknown>) => void,
  ...denials: Denial[]
): void {
  const recordable = denials.filter(denial => {
    if (DenialSchema.safeParse(denial).success) return true;
    console.error('sts: denial does not fit a denial row; dropped', {
      kind: denial.kind ?? 'bundle',
      reason: denial.reason,
    });
    return false;
  });
  if (recordable.length === 0) return;
  let buffer = buffers.get(config.environment);
  if (buffer === undefined) {
    buffer = new DenialBuffer(
      () => Date.now(),
      (error, counts) => {
        console.error('sts: denials could not be recorded; kept for the next hop', {
          denials: counts.length,
          error: errorName(error),
        });
      }
    );
    buffers.set(config.environment, buffer);
  }
  const hop = buffer.add(
    async counts => {
      const outcome = await callWithDeadline(async () => {
        const result = await getDenialStub(env, config).record(
          counts,
          await mintDoCapability(env, 'DenialDO', 'record', config.environment)
        );
        return result;
      }, DENIAL_OBJECT_DEADLINE_MS);
      if (outcome.status === 'failed') throw outcome.error;
      if (outcome.status === 'deadline') {
        throw new Error('sts: denial record deadline exceeded');
      }
      if (!outcome.value.ok) {
        throw new Error(`sts do capability refused: ${outcome.value.reason}`);
      }
    },
    ...recordable
  );
  if (hop !== null) waitUntil(hop);
}

/** Test seam: forgets every isolate buffer, so a test's first denial is sent again. */
export function clearDenialBuffers(): void {
  buffers.clear();
}
