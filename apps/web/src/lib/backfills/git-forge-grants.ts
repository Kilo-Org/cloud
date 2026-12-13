import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  agent_configs,
  bitbucket_code_review_grants,
  kilocode_users,
  organization_memberships,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  deriveMigratedGitForgeGrantId,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { z } from 'zod';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { tryLockOrganizationMembershipMutation } from '@kilocode/web-shared/lib/organizations/organizations';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import { bitbucketCodeReviewerLifecycleLockKey } from '@/lib/code-reviews/db/code-reviews';
import {
  gitForgeUtsConnection,
  hasForgeGrantMetadataKey,
  migrateGitForgeGrant,
  revokeMigratedGitForgeGrant,
  type GitForgeGrantCreation,
} from '@/lib/integrations/platforms/git-forge-grants';
import { GITHUB_USER_TOKEN_SCOPE } from '@/lib/integrations/platforms/github/forge-grant';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@/lib/provider-review/bitbucket-authorization';
import { BITBUCKET_WORKSPACE_DISCONNECTING_KEY } from '@/lib/integrations/platforms/bitbucket/metadata';
import {
  lockBitbucketEnrollmentUser,
  lockBitbucketOrganizationRow,
  lockBitbucketWorkspaceAccessTokenOrganization,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-organization-authorization';

/** The four forge connections the cutover enrols, one counter set each. */
export type GitForgeBackfillPlatform =
  | 'github'
  | 'bitbucket_workspace'
  | 'bitbucket_code_review'
  | 'gitlab';

export type GitForgeBackfillCounts = {
  /** The audited migration minted a grant and the connection bound it. */
  enrolled: number;
  /** Nothing could be started this run: no eligible consent subject, a pending membership, a
   * connection another writer changed, or the run's deadline. The next tick retries. */
  deferred: number;
  /** The mint refused the row finally, or the item threw. One failure never aborts the batch. */
  failed: number;
  /** Connections still needing a grant after this run, as the selection predicate counts them. */
  remaining: number;
};

export type GitForgeGrantsBackfillSummary = {
  github: GitForgeBackfillCounts;
  bitbucketWorkspace: GitForgeBackfillCounts;
  bitbucketCodeReview: GitForgeBackfillCounts;
  gitlab: GitForgeBackfillCounts;
  /** Another tick holds the run lock, so this one did no work. */
  locked?: true;
};

export type GitForgeGrantsBackfillBatchSizes = {
  github?: number;
  bitbucketWorkspace?: number;
  bitbucketCodeReview?: number;
  gitlab?: number;
};

/** One platform's position in its deterministic `(created_at, id)` scan. */
export type GitForgeBackfillCursor = { createdAt: string; id: string };

/**
 * Where a platform's pass position lives between ticks. The default is Redis; a deployment with
 * no cache falls back to reading from the start of each pass, which is still correct — only the
 * permanent-row starvation the cursor prevents would return.
 */
export type GitForgeBackfillCursorStore = {
  read(platform: GitForgeBackfillPlatform): Promise<GitForgeBackfillCursor | null>;
  write(platform: GitForgeBackfillPlatform, cursor: GitForgeBackfillCursor | null): Promise<void>;
};

export type GitForgeBackfillRunLock = { release(): Promise<void> };

/**
 * One connection's pending migration mint, written before UTS is called so a lost response or a
 * crashed tick never loses the exact grant identity. `in_flight` is reused by the next eligible
 * pass (the same `idempotencyKey` names the same UTS grant); `retire` means the local binding lost
 * to a different grant or the connection went away, so the grant must be ended in UTS and the
 * entry dropped before a future attempt mints under a fresh key.
 */
export type GitForgeMigrationIntent = {
  /** Stable per-connection key, e.g. `github:<id>:v<ver>`. */
  connectionKey: string;
  /** Unique per-attempt key sent to UTS `idempotency_key`, e.g. `${connectionKey}:${randomUUID()}`. */
  idempotencyKey: string;
  platform: GitForgeBackfillPlatform;
  /** Local resource id (`user_github_app_tokens.id`, `platform_integrations.id`, or `agent_configs.id`). */
  resourceId: string;
  /** The integration id a Bitbucket Code Reviewer or GitLab config binds through. */
  integrationId?: string;
  userId: string;
  scopes: readonly string[];
  org?: string | null;
  /**
   * The exact UTS grant this attempt mints, derived from the other fields before the mint. Every
   * intent names its grant even when the mint response never reached the web app, so a lost
   * response or a crashed tick still retires or reconciles exactly that grant.
   */
  grantId: string;
  /**
   * `in_flight`: written BEFORE calling UTS (or after an ambiguous timeout where the connection
   * is still eligible and a retry reuses `idempotencyKey` without revoking).
   * `retire`: the local binding explicitly lost to a different grant, was disconnected/disabled,
   * or was aborted after minting — the grant is revoked in UTS (only if not bound in Postgres)
   * and then deleted so a future eligible retry uses a fresh `idempotencyKey`.
   */
  state: 'in_flight' | 'retire';
  createdAt: number;
};

export type GitForgeMigrationIntentClaim =
  | { kind: 'claimed'; intent: GitForgeMigrationIntent }
  | { kind: 'existing'; intent: GitForgeMigrationIntent }
  | { kind: 'unavailable' };

export type GitForgeMigrationIntentRead =
  | { kind: 'found'; intent: GitForgeMigrationIntent }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

/** How the durable `retire` transition answered. */
export type GitForgeMigrationIntentRetirement = 'retiring' | 'missing' | 'mismatch' | 'unavailable';

/**
 * How one fenced retirement settled. `retired` is the only outcome that confirms this attempt's
 * grant is gone (marked `retiring`, unbound, and revoked in UTS); `superseded` and `bound` name
 * an attempt a newer tick or a live binding now owns, so neither may cool the connection down.
 */
type RetirementOutcome = 'retired' | 'superseded' | 'bound' | 'unconfirmed';

/**
 * The deployment's pending-mint queue. The default is a Redis hash; a test replaces it. Every
 * mutation is one atomic command, and every read keeps a missing entry apart from an unreachable
 * cache so a binder fails closed instead of committing over an unknown intent.
 */
export type GitForgeMigrationIntentStore = {
  /**
   * One bounded page of the hash, at an opaque cursor a previous page returned, so reconciliation
   * never reads the whole hash into memory. `null` means the cache could not answer.
   */
  scanPage(
    cursor: string,
    count: number
  ): Promise<{ nextCursor: string; intents: GitForgeMigrationIntent[] } | null>;
  read(connectionKey: string): Promise<GitForgeMigrationIntentRead>;
  /** Writes `intent` only while the connection has no entry, and answers the entry that exists. */
  claim(intent: GitForgeMigrationIntent): Promise<GitForgeMigrationIntentClaim>;
  /** Durably transitions this exact attempt to `retire`; the revocation only ever follows it. */
  markRetiring(
    connectionKey: string,
    idempotencyKey: string
  ): Promise<GitForgeMigrationIntentRetirement>;
  /** Deletes the entry only while it still names `idempotencyKey`. */
  remove(connectionKey: string, idempotencyKey: string): Promise<boolean>;
};

/** The reconciliation pass's position in the sorted pending-intent connection keys. */
export type GitForgeReconcileCursorStore = {
  read(): Promise<string | null>;
  write(cursor: string | null): Promise<void>;
};

/**
 * The bounded pause after UTS answered `subject_not_found` for one connection identity. A marker
 * is an optimization only: an unreachable cache answers "not cooling down" and drops the write,
 * so a Redis outage never halts migrations — the row simply retries on the next tick.
 */
export type GitForgeBackfillCooldownStore = {
  isCoolingDown(key: string): Promise<boolean>;
  record(key: string, ttlSeconds: number): Promise<void>;
};

/** The process-wide collaborators a test replaces; production uses the Redis defaults. */
export type GitForgeBackfillDependencies = {
  cursorStore?: GitForgeBackfillCursorStore;
  reconcileCursorStore?: GitForgeReconcileCursorStore;
  /** Resolves the tick's lock, or null when another tick still holds it. */
  acquireLock?: () => Promise<GitForgeBackfillRunLock | null>;
  intentStore?: GitForgeMigrationIntentStore;
  cooldownStore?: GitForgeBackfillCooldownStore;
};

const DEFAULT_BATCH_SIZES = {
  github: 100,
  bitbucketWorkspace: 20,
  bitbucketCodeReview: 20,
  gitlab: 10,
} as const;

/** Leaves the rest of the route's `maxDuration` for the batch already in flight and the answer. */
const DEFAULT_WORK_BUDGET_MS = 180_000;

const CURSOR_KEY_PREFIX = 'git-forge-backfill:cursor:';
/** One reconciliation pass's position in the sorted pending-intent connection keys. */
const RECONCILE_CURSOR_KEY = 'git-forge-backfill:reconcile-cursor';
const RUN_LOCK_KEY = 'git-forge-backfill:lock';
/** One hash field per connection's pending migration mint, written before the UTS call. */
const MIGRATION_INTENTS_KEY = 'git-forge-backfill:intents';
/** A pass that spans more than a day restarts from the beginning of the scan. */
const CURSOR_TTL_SECONDS = 86_400;
/** An intent a week of ticks did not settle is left to the deployment's judgement. */
const MIGRATION_INTENT_TTL_SECONDS = 7 * 86_400;
/**
 * How long a `subject_not_found` refusal cools its connection identity down. Six hours bounds the
 * 404 → revoke → tombstone loop per tick while still re-trying the same day once UTS imports the
 * subject; a changed identity (below) never waits it out.
 */
export const GIT_FORGE_SUBJECT_NOT_FOUND_COOLDOWN_TTL_SECONDS = 6 * 60 * 60;
const SUBJECT_NOT_FOUND_COOLDOWN_KEY_PREFIX = 'git-forge-backfill:cooldown:';
/** Matches the cron route's `maxDuration`: an overlapping tick is refused for its whole window. */
const RUN_LOCK_TTL_SECONDS = 300;
/** The reconciliation drain leaves the rest of the pending intents to later ticks. */
const MAX_RECONCILE_PER_TICK = 10;
/** Reconciliation never spends more than this, and never more than a fifth of the run. */
const MAX_RECONCILE_BUDGET_MS = 20_000;

// Deletes the lock only while this tick still owns it.
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** The one metadata key each Bitbucket binding writes; a present key means the row enrolled. */
const BITBUCKET_WORKSPACE_GRANT_ID_KEY = 'workflowGrantId';
const BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY = 'workflowGrantSubjectId';

/** The roles whose member may consent to an organization's Code Reviewer scopes. */
const CODE_REVIEWER_SUBJECT_ROLES: readonly OrganizationRole[] = [
  'owner',
  'admin',
  'billing_manager',
];

const zeroCounts = (): GitForgeBackfillCounts => ({
  enrolled: 0,
  deferred: 0,
  failed: 0,
  remaining: 0,
});

const zeroSummary = (): GitForgeGrantsBackfillSummary => ({
  github: zeroCounts(),
  bitbucketWorkspace: zeroCounts(),
  bitbucketCodeReview: zeroCounts(),
  gitlab: zeroCounts(),
});

/**
 * One customer's failure is one row: the structured line names the platform and the row's own
 * internal id, never an account, login, token or email.
 */
function logItemError(
  platform: GitForgeBackfillPlatform,
  resourceId: string,
  error: unknown
): void {
  console.error(
    JSON.stringify({
      event: 'git_forge_backfill.error',
      platform,
      resourceId,
      errorName: error instanceof Error ? error.name : 'unknown',
    })
  );
}

const storedCursorSchema = z.object({ createdAt: z.string(), id: z.uuid() });

const migrationIntentSchema = z
  .object({
    connectionKey: z.string().min(1).max(512),
    idempotencyKey: z.string().min(1).max(255),
    platform: z.enum(['github', 'bitbucket_workspace', 'bitbucket_code_review', 'gitlab']),
    resourceId: z.string().min(1),
    integrationId: z.string().min(1).optional(),
    userId: z.string().min(1),
    scopes: z.array(z.string().min(1)).min(1),
    org: z.string().nullable().optional(),
    grantId: z.uuid(),
    state: z.enum(['in_flight', 'retire']),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();

/** The stored entry, or null when it is absent or holds a shape this deployment cannot read. */
function parseIntent(raw: unknown): GitForgeMigrationIntent | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = migrationIntentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseCursor(raw: string): GitForgeBackfillCursor | null {
  try {
    const parsed = storedCursorSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || !Number.isFinite(Date.parse(parsed.data.createdAt))) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/** Reads and writes each platform's pass position in the deferred cache, failing open. */
const redisCursorStore: GitForgeBackfillCursorStore = {
  async read(platform) {
    try {
      const redis = await getDeferredRedisClient();
      const raw = await redis.get(`${CURSOR_KEY_PREFIX}${platform}`);
      return typeof raw === 'string' ? parseCursor(raw) : null;
    } catch {
      // No cache (or an outage): each pass starts at the beginning.
      return null;
    }
  },
  async write(platform, cursor) {
    try {
      const redis = await getDeferredRedisClient();
      const key = `${CURSOR_KEY_PREFIX}${platform}`;
      if (cursor === null) await redis.del(key);
      else await redis.set(key, JSON.stringify(cursor), { ex: CURSOR_TTL_SECONDS });
    } catch {
      // A cursor is an optimization, never the only record of progress.
    }
  },
};

/**
 * The reconciliation pass's position, so a run of pending `in_flight` intents at the start of the
 * sorted keys can never starve the disconnected connections sorted after them. A cursor is an
 * optimization: an unavailable cache restarts the pass from the first key.
 */
const redisReconcileCursorStore: GitForgeReconcileCursorStore = {
  async read() {
    try {
      const redis = await getDeferredRedisClient();
      const raw = await redis.get(RECONCILE_CURSOR_KEY);
      return typeof raw === 'string' && raw.length > 0 ? raw : null;
    } catch {
      return null;
    }
  },
  async write(cursor) {
    try {
      const redis = await getDeferredRedisClient();
      if (cursor === null) await redis.del(RECONCILE_CURSOR_KEY);
      else await redis.set(RECONCILE_CURSOR_KEY, cursor, { ex: CURSOR_TTL_SECONDS });
    } catch {
      // The next pass starts from the beginning; the retirement itself is idempotent.
    }
  },
};

// Writes the candidate only while the connection has no entry; otherwise answers the existing one.
const CLAIM_INTENT_SCRIPT = `
local existing = redis.call('HGET', KEYS[1], ARGV[1])
if not existing then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  return {'claimed'}
end
return {'existing', existing}
`;

// Stamps this exact attempt as retiring; a newer attempt's entry is never touched.
const MARK_RETIRING_INTENT_SCRIPT = `
local existing = redis.call('HGET', KEYS[1], ARGV[1])
if not existing then return 'missing' end
local ok, intent = pcall(cjson.decode, existing)
if not ok or type(intent) ~= 'table' then return 'mismatch' end
if intent['idempotencyKey'] ~= ARGV[2] then return 'mismatch' end
if intent['state'] ~= 'retire' then
  intent['state'] = 'retire'
  redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(intent))
  redis.call('EXPIRE', KEYS[1], ARGV[3])
end
return 'retiring'
`;

// Deletes the entry only while it still names this exact attempt.
const REMOVE_INTENT_SCRIPT = `
local existing = redis.call('HGET', KEYS[1], ARGV[1])
if not existing then return 0 end
local ok, intent = pcall(cjson.decode, existing)
if not ok or type(intent) ~= 'table' then return 0 end
if intent['idempotencyKey'] ~= ARGV[2] then return 0 end
return redis.call('HDEL', KEYS[1], ARGV[1])
`;

const RETIREMENT_ANSWERS: readonly GitForgeMigrationIntentRetirement[] = [
  'retiring',
  'missing',
  'mismatch',
  'unavailable',
];

/**
 * The deployment's pending-mint queue: a hash field per connection, so an ambiguous mint is
 * replayed under its own key and a lost race is retired. A drain reads one bounded `HSCAN` page
 * per tick and fails open (a drain is best-effort), while every write and read a binder depends
 * on fails closed: an unreachable cache is never mistaken for an absent or non-retiring intent.
 */
const redisIntentStore: GitForgeMigrationIntentStore = {
  async scanPage(cursor, count) {
    try {
      const redis = await getDeferredRedisClient();
      const answer: unknown = await redis.hscan(MIGRATION_INTENTS_KEY, cursor, { count });
      if (!Array.isArray(answer) || answer.length < 2) return null;
      const [nextCursor, raw] = answer;
      if (typeof nextCursor !== 'string' && typeof nextCursor !== 'number') return null;
      // The cache client runs with automatic deserialization off, so the page arrives as the
      // alternating field/value entries the server sends; a plain object supplies its values.
      const stored: unknown[] = Array.isArray(raw)
        ? raw.filter((_entry, index) => index % 2 === 1)
        : typeof raw === 'object' && raw !== null
          ? Object.values(raw)
          : [];
      const intents: GitForgeMigrationIntent[] = [];
      for (const value of stored) {
        const parsed = parseIntent(value);
        if (parsed !== null) intents.push(parsed);
      }
      return { nextCursor: String(nextCursor), intents };
    } catch {
      // No cache (or an outage): the drain leaves its cursor where it was.
      return null;
    }
  },
  async read(connectionKey) {
    try {
      const redis = await getDeferredRedisClient();
      const raw: unknown = await redis.hget(MIGRATION_INTENTS_KEY, connectionKey);
      if (raw === null) return { kind: 'missing' };
      const intent = parseIntent(raw);
      return intent === null ? { kind: 'missing' } : { kind: 'found', intent };
    } catch {
      return { kind: 'unavailable' };
    }
  },
  async claim(intent) {
    try {
      const redis = await getDeferredRedisClient();
      const answer: unknown = await redis.eval(
        CLAIM_INTENT_SCRIPT,
        [MIGRATION_INTENTS_KEY],
        [intent.connectionKey, JSON.stringify(intent), String(MIGRATION_INTENT_TTL_SECONDS)]
      );
      if (!Array.isArray(answer)) return { kind: 'unavailable' };
      if (answer[0] === 'claimed') return { kind: 'claimed', intent };
      if (answer[0] !== 'existing') return { kind: 'unavailable' };
      const existing = parseIntent(answer[1]);
      return existing === null ? { kind: 'unavailable' } : { kind: 'existing', intent: existing };
    } catch {
      return { kind: 'unavailable' };
    }
  },
  async markRetiring(connectionKey, idempotencyKey) {
    try {
      const redis = await getDeferredRedisClient();
      const answer: unknown = await redis.eval(
        MARK_RETIRING_INTENT_SCRIPT,
        [MIGRATION_INTENTS_KEY],
        [connectionKey, idempotencyKey, String(MIGRATION_INTENT_TTL_SECONDS)]
      );
      return RETIREMENT_ANSWERS.find(candidate => candidate === answer) ?? 'unavailable';
    } catch {
      return 'unavailable';
    }
  },
  async remove(connectionKey, idempotencyKey) {
    try {
      const redis = await getDeferredRedisClient();
      const answer: unknown = await redis.eval(
        REMOVE_INTENT_SCRIPT,
        [MIGRATION_INTENTS_KEY],
        [connectionKey, idempotencyKey]
      );
      return answer === 1;
    } catch {
      return false;
    }
  },
};

/**
 * The `subject_not_found` cooldown markers, one Redis string per connection identity with the
 * bounded TTL as its expiry. Failing open matches the cursor stores: no cache (or an outage)
 * means no cooldown and a dropped marker, never a halted migration.
 */
const redisCooldownStore: GitForgeBackfillCooldownStore = {
  async isCoolingDown(key) {
    try {
      const redis = await getDeferredRedisClient();
      const raw: unknown = await redis.get(`${SUBJECT_NOT_FOUND_COOLDOWN_KEY_PREFIX}${key}`);
      return raw !== null && raw !== undefined;
    } catch {
      return false;
    }
  },
  async record(key, ttlSeconds) {
    try {
      const redis = await getDeferredRedisClient();
      await redis.set(`${SUBJECT_NOT_FOUND_COOLDOWN_KEY_PREFIX}${key}`, '1', { ex: ttlSeconds });
    } catch {
      // A dropped marker only loses the cooldown; the next tick retries and re-records it.
    }
  },
};

/**
 * The deployment's run lock: one tick at a time, so two overlapping invocations never both mint
 * for the same connection. Redis being unavailable runs the tick unlocked (tests and a
 * single-instance deployment rely on that); the ledger writes stay safe under overlap.
 */
async function acquireRedisRunLock(): Promise<GitForgeBackfillRunLock | null> {
  let redis: RedisClient;
  try {
    redis = await getDeferredRedisClient();
  } catch {
    return { release: async () => {} };
  }
  const token = randomUUID();
  try {
    const acquired = await redis.set(RUN_LOCK_KEY, token, {
      nx: true,
      ex: RUN_LOCK_TTL_SECONDS,
    });
    if (acquired === null) return null;
  } catch {
    return { release: async () => {} };
  }
  return {
    async release() {
      try {
        await redis.eval(RELEASE_LOCK_SCRIPT, [RUN_LOCK_KEY], [token]);
      } catch {
        // The TTL releases it.
      }
    },
  };
}

/** The plan names each row by `(created_at, id)`, so a cursor never skips or repeats one. */
function afterCursor(
  createdAt: AnyPgColumn,
  id: AnyPgColumn,
  cursor: GitForgeBackfillCursor | null
): SQL | undefined {
  if (cursor === null) return undefined;
  return sql`(${createdAt}, ${id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`;
}

/**
 * Checkpoints the platform's pass position at the exact last row this tick attempted. A tick that
 * ran out of its slice keeps the row it never reached for the next tick. An empty tail page means
 * the pass wrapped around: the cursor is cleared so earlier rows that deferred are retried now,
 * not after the Redis TTL. A full batch that reached the true end of the pass clears it too.
 */
async function checkpointCursor(input: {
  store: GitForgeBackfillCursorStore;
  platform: GitForgeBackfillPlatform;
  previous: GitForgeBackfillCursor | null;
  attemptedCount: number;
  fetchedCount: number;
  batchSize: number;
  lastAttempted: GitForgeBackfillCursor | null;
  deadlineAt: number;
}): Promise<void> {
  if (input.fetchedCount === 0) {
    // The query ran: an empty page past the last row is the end of the pass. A tick whose slice
    // had already ended keeps its position; it attempted nothing this pass.
    if (input.previous === null || Date.now() >= input.deadlineAt) return;
    await input.store.write(input.platform, null);
    return;
  }
  // The deadline ended before the first row was attempted: preserve the previous position.
  if (input.attemptedCount === 0) return;
  if (input.attemptedCount === input.fetchedCount && input.fetchedCount < input.batchSize) {
    if (input.previous === null) return;
    await input.store.write(input.platform, null);
    return;
  }
  if (input.lastAttempted === null) return;
  await input.store.write(input.platform, input.lastAttempted);
}

/** How a platform's fenced binding write answered. */
type ForgeGrantBindOutcome = 'enrolled' | 'already_bound' | 'retire';

/** A stable key per GitHub connection identity: the authorization and its credential version. */
function githubConnectionKey(authorizationId: string, credentialVersion: number): string {
  return `github:${authorizationId}:v${credentialVersion}`;
}

/** A stable key per Bitbucket workspace credential, or the integration when it has none. */
function bitbucketWorkspaceConnectionKey(input: {
  integrationId: string;
  credentialId: string | null;
  credentialVersion: number | null;
}): string {
  return input.credentialId === null || input.credentialVersion === null
    ? `bitbucket-workspace:${input.integrationId}:integration`
    : `bitbucket-workspace:${input.integrationId}:` +
        `${input.credentialId}:v${input.credentialVersion}`;
}

/** A stable key per Bitbucket Code Reviewer config and the workspace it binds through. */
function bitbucketCodeReviewConnectionKey(configId: string, integrationId: string): string {
  return `bitbucket-code-review:${configId}:${integrationId}`;
}

/** A stable key per GitLab connection's active primary credential. */
function gitlabConnectionKey(
  integrationId: string,
  credentialTable: 'pat' | 'oauth',
  credentialId: string,
  credentialVersion: number
): string {
  return `gitlab:${integrationId}:${credentialTable}:${credentialId}:v${credentialVersion}`;
}

/**
 * The string a connection's JSON metadata stores under `key`, or null. The value is the only
 * thing a binding check needs; the metadata envelope itself is never trusted or rewritten here.
 */
function metadataString(metadata: unknown, key: string): string | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null;
  const value = Reflect.get(metadata, key);
  return typeof value === 'string' ? value : null;
}

/**
 * The per-grant Postgres advisory lock: a bind and a retirement of the same grant serialize, so
 * no tick revokes a grant another tick is about to commit. The durable `retire` state is written
 * before the lock is taken, so a binder that reaches this lock later finds it and aborts.
 */
async function lockMigrationGrant(tx: DrizzleTransaction, grantId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`git-forge-migration-grant:${grantId}`}, 0))`
  );
}

/** Whether the intent still owns this exact attempt in `in_flight`; an unknown answer refuses. */
async function intentAllowsBind(
  store: GitForgeMigrationIntentStore,
  intent: GitForgeMigrationIntent
): Promise<boolean> {
  const current = await store.read(intent.connectionKey);
  return (
    current.kind === 'found' &&
    current.intent.idempotencyKey === intent.idempotencyKey &&
    current.intent.state === 'in_flight'
  );
}

/** Ends one intent's grant, answering whether UTS confirmed it is gone. */
async function revokeMigrationIntent(intent: GitForgeMigrationIntent): Promise<boolean> {
  try {
    const revocation = await revokeMigratedGitForgeGrant({
      grantId: intent.grantId,
      userId: intent.userId,
    });
    return revocation.kind === 'revoked';
  } catch {
    return false;
  }
}

/** Whether the intent's exact grant is bound to the live connection in Postgres right now. */
async function isGrantCurrentlyBound(
  executor: typeof db | DrizzleTransaction,
  intent: GitForgeMigrationIntent
): Promise<boolean> {
  switch (intent.platform) {
    case 'github': {
      const [bound] = await executor
        .select({ grantId: user_github_forge_grants.grant_id })
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, intent.grantId))
        .limit(1);
      return bound !== undefined;
    }
    case 'bitbucket_workspace': {
      const [integration] = await executor
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, intent.resourceId))
        .limit(1);
      return (
        integration !== undefined &&
        metadataString(integration.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) === intent.grantId
      );
    }
    case 'bitbucket_code_review': {
      const [bound] = await executor
        .select({ id: bitbucket_code_review_grants.id })
        .from(bitbucket_code_review_grants)
        .where(
          and(
            eq(bitbucket_code_review_grants.grant_id, intent.grantId),
            isNull(bitbucket_code_review_grants.revoked_at)
          )
        )
        .limit(1);
      return bound !== undefined;
    }
    case 'gitlab': {
      if (intent.integrationId === undefined) return false;
      const [integration] = await executor
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, intent.integrationId))
        .limit(1);
      return (
        integration !== undefined &&
        readGitLabForgeGrantBinding(integration.metadata)?.grant_id === intent.grantId
      );
    }
  }
}

/**
 * Whether the exact connection + credential generation the intent was written for is still live
 * and unbound, so the platform pass will select it again and replay the same `idempotencyKey`.
 */
async function isConnectionStillEligibleForIntent(
  intent: GitForgeMigrationIntent
): Promise<boolean> {
  switch (intent.platform) {
    case 'github': {
      const [authorization] = await db
        .select({
          appType: user_github_app_tokens.github_app_type,
          revokedAt: user_github_app_tokens.revoked_at,
          credentialVersion: user_github_app_tokens.credential_version,
          generation: user_github_app_tokens.connection_generation,
        })
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.id, intent.resourceId))
        .limit(1);
      if (
        authorization === undefined ||
        authorization.revokedAt !== null ||
        authorization.appType !== 'standard' ||
        intent.connectionKey !==
          githubConnectionKey(intent.resourceId, authorization.credentialVersion)
      )
        return false;
      const [bound] = await db
        .select({ id: user_github_forge_grants.grant_id })
        .from(user_github_forge_grants)
        .where(
          and(
            eq(user_github_forge_grants.authorization_id, intent.resourceId),
            authorization.generation === null
              ? undefined
              : eq(user_github_forge_grants.connection_generation, authorization.generation)
          )
        )
        .limit(1);
      return bound === undefined;
    }
    case 'bitbucket_workspace': {
      const [integration] = await db
        .select({
          status: platform_integrations.integration_status,
          authInvalidAt: platform_integrations.auth_invalid_at,
          metadata: platform_integrations.metadata,
          organizationId: platform_integrations.owned_by_organization_id,
        })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.id, intent.resourceId),
            eq(platform_integrations.platform, 'bitbucket'),
            eq(platform_integrations.integration_type, 'workspace_access_token')
          )
        )
        .limit(1);
      if (
        integration === undefined ||
        integration.status !== 'active' ||
        integration.authInvalidAt !== null ||
        integration.organizationId === null ||
        hasForgeGrantMetadataKey(integration.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
        hasForgeGrantMetadataKey(integration.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) ||
        hasForgeGrantMetadataKey(integration.metadata, BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY)
      )
        return false;
      const credential = await bitbucketCredential(intent.resourceId);
      return (
        bitbucketWorkspaceConnectionKey({
          integrationId: intent.resourceId,
          credentialId: credential.credentialId,
          credentialVersion: credential.credentialVersion,
        }) === intent.connectionKey
      );
    }
    case 'bitbucket_code_review': {
      if (intent.integrationId === undefined) return false;
      const [config] = await db
        .select({ enabled: agent_configs.is_enabled })
        .from(agent_configs)
        .where(
          and(
            eq(agent_configs.id, intent.resourceId),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.platform, 'bitbucket')
          )
        )
        .limit(1);
      if (config?.enabled !== true) return false;
      const [integration] = await db
        .select({
          status: platform_integrations.integration_status,
          authInvalidAt: platform_integrations.auth_invalid_at,
          workspaceUuid: platform_integrations.platform_account_id,
        })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.id, intent.integrationId),
            eq(platform_integrations.platform, 'bitbucket'),
            eq(platform_integrations.integration_type, 'workspace_access_token'),
            sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
          )
        )
        .limit(1);
      if (
        integration === undefined ||
        integration.status !== 'active' ||
        integration.authInvalidAt !== null ||
        integration.workspaceUuid === null
      )
        return false;
      // The Code Reviewer pass excludes an integration that holds any grant row, live or retired.
      const [grant] = await db
        .select({ id: bitbucket_code_review_grants.id })
        .from(bitbucket_code_review_grants)
        .where(eq(bitbucket_code_review_grants.platform_integration_id, intent.integrationId))
        .limit(1);
      return (
        grant === undefined &&
        intent.connectionKey ===
          bitbucketCodeReviewConnectionKey(intent.resourceId, intent.integrationId)
      );
    }
    case 'gitlab': {
      if (intent.integrationId === undefined) return false;
      const [config] = await db
        .select({ enabled: agent_configs.is_enabled })
        .from(agent_configs)
        .where(
          and(
            eq(agent_configs.id, intent.resourceId),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.platform, 'gitlab')
          )
        )
        .limit(1);
      if (config?.enabled !== true) return false;
      const [integration] = await db
        .select({
          type: platform_integrations.integration_type,
          status: platform_integrations.integration_status,
          authInvalidAt: platform_integrations.auth_invalid_at,
          metadata: platform_integrations.metadata,
          platformAccountId: platform_integrations.platform_account_id,
        })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.id, intent.integrationId),
            eq(platform_integrations.platform, 'gitlab')
          )
        )
        .limit(1);
      if (
        integration === undefined ||
        integration.status !== 'active' ||
        integration.authInvalidAt !== null ||
        integration.platformAccountId === null ||
        hasForgeGrantMetadataKey(integration.metadata, GITLAB_FORGE_GRANT_METADATA_KEY)
      )
        return false;
      const credential = await gitlabActiveCredential(intent.integrationId, integration.type);
      if (
        credential.credentialTable === null ||
        credential.credentialId === null ||
        credential.credentialVersion === null
      )
        return false;
      return (
        gitlabConnectionKey(
          intent.integrationId,
          credential.credentialTable,
          credential.credentialId,
          credential.credentialVersion
        ) === intent.connectionKey
      );
    }
  }
}

/**
 * Ends an intent's grant. The durable `retire` state is written first, and the per-grant advisory
 * lock then orders the retirement against any bind of the same grant: a binder that reaches the
 * lock after this call wrote the state reads `retire` and refuses to commit, while a binder that
 * committed first is found bound here and the grant is never revoked. A retirement UTS does not
 * confirm stays queued for the next tick, so an orphan never stays live because one call failed.
 *
 * `minted` names the one case the queued entry cannot cover: this call just received a `created`
 * mint, and the entry another tick already deleted or superseded can no longer carry the
 * revocation. That exact grant is still checked against Postgres and revoked, and a retirement
 * UTS does not confirm is queued under the grant's own key for the next tick.
 */
async function retireIntentSafely(
  store: GitForgeMigrationIntentStore,
  intent: GitForgeMigrationIntent,
  options?: { minted?: boolean }
): Promise<RetirementOutcome> {
  try {
    const marked = await store.markRetiring(intent.connectionKey, intent.idempotencyKey);
    // Cannot persist `retire`: revoking now could still race a binder, so leave it for a later tick.
    if (marked === 'unavailable') return 'unconfirmed';
    // Gone, or superseded by a newer attempt (K2). Nothing is queued for this attempt: without a
    // mint in this very call there is nothing left to revoke, and the entry's new owner carries
    // the grant's lifecycle — so this attempt is superseded, never a confirmed retirement. A
    // delayed mint may still have committed before the entry left, so a mint from this very
    // call falls through to be checked and revoked below.
    if ((marked === 'missing' || marked === 'mismatch') && options?.minted !== true)
      return 'superseded';
    const bound = await db.transaction(async tx => {
      await lockMigrationGrant(tx, intent.grantId);
      return await isGrantCurrentlyBound(tx, intent);
    });
    if (bound) {
      await store.remove(intent.connectionKey, intent.idempotencyKey);
      return 'bound';
    }
    if (await revokeMigrationIntent(intent)) {
      const removed = await store.remove(intent.connectionKey, intent.idempotencyKey);
      // Only the attempt that still owned its entry through conditional removal counts as retired;
      // if another tick replaced the entry before removal, treat it as superseded so no stale
      // cooldown defers the newer attempt.
      return marked === 'retiring' && removed ? 'retired' : 'superseded';
    }
    // A retirement that lost its queued entry must not vanish with the failed call: the exact
    // grant is queued under its own key so reconciliation retries until UTS confirms it.
    if (marked !== 'retiring') await queueOrphanRevocation(store, intent);
    console.error(
      JSON.stringify({
        event: 'forge_grant_backfill.orphan_revoke_failed',
        platform: intent.platform,
        grantId: intent.grantId,
      })
    );
    return 'unconfirmed';
  } catch (error) {
    // One intent's bookkeeping failure never aborts the tick: it stays queued for the next one.
    console.error(
      JSON.stringify({
        event: 'git_forge_backfill.intent_failed',
        platform: intent.platform,
        resourceId: intent.resourceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      })
    );
    return 'unconfirmed';
  }
}

/** Queues the exact grant of a mint no queued entry owns any more, for reconciliation to retire. */
async function queueOrphanRevocation(
  store: GitForgeMigrationIntentStore,
  intent: GitForgeMigrationIntent
): Promise<void> {
  const connectionKey = `orphan:${intent.grantId}`;
  const queued = await store.claim({
    ...intent,
    connectionKey,
    idempotencyKey: `${connectionKey}:${randomUUID()}`,
    state: 'retire',
    createdAt: Date.now(),
  });
  if (queued.kind === 'unavailable')
    console.error(
      JSON.stringify({
        event: 'forge_grant_backfill.orphan_queue_failed',
        platform: intent.platform,
        grantId: intent.grantId,
      })
    );
}

/**
 * Retires one final refusal through the fenced path and, only on a confirmed retirement of a
 * `subject_not_found` refusal, records its bounded cooldown. Even a first claim can have been
 * reused by an overlapping tick when the run lock fails open, so no refusal drops its intent
 * without confirming the grant is absent or retired in UTS. A superseded, bound or unconfirmed
 * outcome never records the cooldown: a newer attempt (K2), a live binding, or an unconfirmed
 * revocation still owns the connection identity the next tick must retry. Retryable (`unavailable`)
 * and created results mint or keep their intent, so they retire nothing here.
 */
async function retireRefusal(input: {
  intentStore: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  environment: UtsEnvironment;
  intent: GitForgeMigrationIntent;
  created: GitForgeGrantCreation;
}): Promise<RetirementOutcome | null> {
  if (input.created.kind !== 'denied' && input.created.kind !== 'subject_revoked') return null;
  const outcome = await retireIntentSafely(input.intentStore, input.intent);
  if (
    outcome === 'retired' &&
    input.created.kind === 'denied' &&
    input.created.reason === 'subject_not_found'
  ) {
    await input.cooldownStore.record(
      subjectNotFoundCooldownKey(input.environment, input.intent),
      GIT_FORGE_SUBJECT_NOT_FOUND_COOLDOWN_TTL_SECONDS
    );
  }
  return outcome;
}

/**
 * The identity a `subject_not_found` cooldown is keyed by: the environment UTS was asked in,
 * the connection generation, the consent subject, the organization and the exact scope set.
 * Any of them changing (a credential rotation, a new owner, a scope change) or the TTL lapsing
 * makes the next tick mint normally again — once the subject is imported into UTS, the same
 * identity enrols without any further change.
 */
function subjectNotFoundCooldownKey(
  environment: UtsEnvironment,
  candidate: Pick<GitForgeMigrationIntent, 'connectionKey' | 'userId' | 'scopes' | 'org'>
): string {
  return JSON.stringify([
    environment,
    candidate.connectionKey,
    candidate.userId,
    candidate.org ?? null,
    [...candidate.scopes].sort(),
  ]);
}

function intentMatchesCandidate(
  existing: GitForgeMigrationIntent,
  candidate: Pick<
    GitForgeMigrationIntent,
    'userId' | 'org' | 'platform' | 'resourceId' | 'integrationId' | 'scopes'
  >
): boolean {
  if (
    existing.userId !== candidate.userId ||
    (existing.org ?? null) !== (candidate.org ?? null) ||
    existing.platform !== candidate.platform ||
    existing.resourceId !== candidate.resourceId ||
    existing.integrationId !== candidate.integrationId ||
    existing.scopes.length !== candidate.scopes.length
  ) {
    return false;
  }
  const left = [...existing.scopes].sort();
  const right = [...candidate.scopes].sort();
  return left.every((scope, index) => scope === right[index]);
}

/**
 * The intent this tick mints from: a fresh `in_flight` entry claimed atomically BEFORE the mint,
 * carrying the exact grant id its request derives, or a matching `in_flight` entry an earlier tick
 * left behind (same subject, organization, connection and scopes, so a lost response replays the
 * same UTS grant idempotently without crossing actors). Each intent names its grant even when no
 * mint response arrived. `deferred` means this tick must not mint: the cache cannot confirm the
 * claim, or an earlier attempt's grant could not be retired.
 */
type ClaimedMigrationIntent =
  | { kind: 'ready'; intent: GitForgeMigrationIntent }
  | { kind: 'deferred' };

async function claimMigrationIntent(input: {
  store: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  environment: UtsEnvironment;
  base: Omit<GitForgeMigrationIntent, 'idempotencyKey' | 'state' | 'createdAt' | 'grantId'>;
}): Promise<ClaimedMigrationIntent> {
  // Check the cooldown first so ordinary non-cooled-down rows stay at two Redis round trips
  // (cooldown check + claim). Only when a cooldown marker is present do we check for an existing
  // matching in-flight intent (K2) for this exact candidate and return it directly — never
  // entering the claim/retire loop under cooldown, so a concurrent slot change can neither mint
  // a fresh key nor retire another actor's intent.
  if (
    await input.cooldownStore.isCoolingDown(
      subjectNotFoundCooldownKey(input.environment, input.base)
    )
  ) {
    const existing = await input.store.read(input.base.connectionKey);
    if (
      existing.kind === 'found' &&
      existing.intent.state === 'in_flight' &&
      intentMatchesCandidate(existing.intent, input.base)
    ) {
      return { kind: 'ready', intent: existing.intent };
    }
    return { kind: 'deferred' };
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const idempotencyKey = `${input.base.connectionKey}:${randomUUID()}`;
    const candidate: GitForgeMigrationIntent = {
      ...input.base,
      idempotencyKey,
      grantId: await deriveMigratedGitForgeGrantId({
        environment: input.environment,
        accountId: input.base.userId,
        org: input.base.org ?? null,
        scopes: input.base.scopes,
        idempotencyKey,
      }),
      state: 'in_flight',
      createdAt: Date.now(),
    };
    const claimed = await input.store.claim(candidate);
    if (claimed.kind === 'unavailable') return { kind: 'deferred' };
    if (claimed.kind === 'claimed') return { kind: 'ready', intent: claimed.intent };
    if (claimed.intent.state === 'in_flight' && intentMatchesCandidate(claimed.intent, candidate)) {
      return { kind: 'ready', intent: claimed.intent };
    }
    // The earlier attempt either lost its binding or belonged to a different subject/scope:
    // retire it before minting under a fresh key for the current actor. Every settled outcome
    // except an unconfirmed retirement lets that fresh attempt proceed.
    if ((await retireIntentSafely(input.store, claimed.intent)) === 'unconfirmed')
      return { kind: 'deferred' };
  }
  return { kind: 'deferred' };
}

const ReconcilePageSuffixSchema = z.object({
  nextCursor: z.string().min(1),
  remainingKeys: z.array(z.string().min(1)).min(1),
});

function parseReconcilePageSuffix(
  raw: string
): { nextCursor: string; remainingKeys: string[] } | null {
  if (!raw.startsWith('{')) return null;
  try {
    const parsed = ReconcilePageSuffixSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function reconcileOneIntent(
  store: GitForgeMigrationIntentStore,
  intent: GitForgeMigrationIntent
): Promise<void> {
  try {
    if (intent.state === 'in_flight' && (await isGrantCurrentlyBound(db, intent))) {
      await store.remove(intent.connectionKey, intent.idempotencyKey);
      return;
    }
    if (intent.state === 'in_flight' && (await isConnectionStillEligibleForIntent(intent))) return;
    await retireIntentSafely(store, intent);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'git_forge_backfill.intent_failed',
        platform: intent.platform,
        resourceId: intent.resourceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      })
    );
  }
}

/**
 * Settles the intents earlier ticks left behind. A grant found bound in Postgres is dropped from
 * the queue without a revocation; an `in_flight` intent whose connection is still eligible is
 * left for its platform pass to replay under the same key; everything else is retired in UTS.
 * Each tick reads one bounded page of the hash at the persisted cursor, and if the deadline cuts a
 * page short after making progress, the unexamined suffix is persisted so the next tick resumes
 * past the timed-out prefix instead of repeating it.
 */
async function reconcilePendingIntents(input: {
  store: GitForgeMigrationIntentStore;
  cursorStore: GitForgeReconcileCursorStore;
  batchSize: number;
  deadlineAt: number;
}): Promise<void> {
  if (input.batchSize <= 0) return;
  const stored = await input.cursorStore.read();
  const suffix = stored === null ? null : parseReconcilePageSuffix(stored);
  if (suffix !== null) {
    let index = 0;
    let processed = 0;
    for (; index < suffix.remainingKeys.length && processed < input.batchSize; index += 1) {
      if (Date.now() >= input.deadlineAt) break;
      processed += 1;
      const read = await input.store.read(suffix.remainingKeys[index]);
      if (read.kind === 'found') await reconcileOneIntent(input.store, read.intent);
    }
    const leftover = suffix.remainingKeys.slice(index);
    if (leftover.length > 0) {
      await input.cursorStore.write(
        JSON.stringify({ nextCursor: suffix.nextCursor, remainingKeys: leftover })
      );
      return;
    }
    await input.cursorStore.write(suffix.nextCursor === '0' ? null : suffix.nextCursor);
    return;
  }
  const cursor = stored ?? '0';
  const page = await input.store.scanPage(cursor, Math.max(1, input.batchSize));
  // A cache that cannot answer leaves the cursor where it was: the next tick resumes this page.
  if (page === null) return;
  for (let index = 0; index < page.intents.length; index += 1) {
    if (Date.now() >= input.deadlineAt) {
      if (index > 0) {
        const remainingKeys = page.intents.slice(index).map(item => item.connectionKey);
        await input.cursorStore.write(
          JSON.stringify({ nextCursor: page.nextCursor, remainingKeys })
        );
      }
      return;
    }
    await reconcileOneIntent(input.store, page.intents[index]);
  }
  await input.cursorStore.write(page.nextCursor === '0' ? null : page.nextCursor);
}
/**
 * One active, non-bot member of `organizationId` from the candidate identities, in preference
 * order. A candidate who left the organization, is a bot, or is blocked holds no consent to give.
 * A caller that names `allowedRoles` admits only a member whose role can consent to that scope.
 */
async function resolveOrganizationSubject(input: {
  organizationId: string;
  candidates: readonly (string | null)[];
  allowedRoles?: readonly OrganizationRole[];
}): Promise<string | null> {
  const wanted = [...new Set(input.candidates.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return null;
  const members = await db
    .select({ id: organization_memberships.kilo_user_id, role: organization_memberships.role })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, input.organizationId),
        inArray(organization_memberships.kilo_user_id, wanted),
        input.allowedRoles === undefined
          ? undefined
          : inArray(organization_memberships.role, [...input.allowedRoles]),
        eq(kilocode_users.is_bot, false),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    );
  const allowed = new Set(members.map(member => member.id));
  return wanted.find(id => allowed.has(id)) ?? null;
}

type ActiveCredential = {
  authorizedByUserId: string | null;
  /** The provider's own verification time: immutable for a credential, unlike `updated_at`. */
  providerVerifiedAt: string | null;
  createdAt: string | null;
  credentialId: string | null;
  credentialVersion: number | null;
  credentialTable: 'pat' | 'oauth' | null;
};

const NO_ACTIVE_CREDENTIAL: ActiveCredential = {
  authorizedByUserId: null,
  providerVerifiedAt: null,
  createdAt: null,
  credentialId: null,
  credentialVersion: null,
  credentialTable: null,
};

/** The member and time a Bitbucket integration-level credential records, if it still exists. */
async function bitbucketCredential(integrationId: string): Promise<ActiveCredential> {
  const [credential] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .limit(1);

  return credential === undefined
    ? NO_ACTIVE_CREDENTIAL
    : { ...credential, credentialTable: 'pat' };
}

/**
 * The member and time of the GitLab credential the connection actually uses. A PAT connection
 * authenticates with its primary `personal_access_token` row; an OAuth connection with its
 * `platform_oauth_credentials` row, with the PAT row as the fallback for a replaced credential.
 * The integration's `created_by_user_id` keeps the first connector's audit identity, so it is
 * only a last resort for the consent subject.
 */
async function gitlabActiveCredential(
  integrationId: string,
  integrationType: string
): Promise<ActiveCredential> {
  if (integrationType !== 'pat') {
    const [oauth] = await db
      .select({
        authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
        createdAt: platform_oauth_credentials.created_at,
        credentialId: platform_oauth_credentials.id,
        credentialVersion: platform_oauth_credentials.credential_version,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
      .limit(1);
    if (oauth) return { ...oauth, providerVerifiedAt: null, credentialTable: 'oauth' };
  }
  const [pat] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
      )
    )
    .limit(1);
  return pat === undefined ? NO_ACTIVE_CREDENTIAL : { ...pat, credentialTable: 'pat' };
}

/** A row needs a GitHub grant when it is the live standard identity and no grant is bound. */
function githubPendingPredicate(): SQL | undefined {
  return and(
    eq(user_github_app_tokens.github_app_type, 'standard'),
    isNull(user_github_app_tokens.revoked_at),
    or(
      isNull(user_github_app_tokens.connection_generation),
      notExists(
        db
          .select({ grantId: user_github_forge_grants.grant_id })
          .from(user_github_forge_grants)
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
              eq(
                user_github_forge_grants.connection_generation,
                user_github_app_tokens.connection_generation
              )
            )
          )
      )
    )
  );
}

/**
 * Gives every live personal GitHub connection the grant a fresh connect gets. A row that never
 * carried a connection generation gets one under a fence, so the grant binds an identity the
 * connection cannot silently replace without retiring it.
 */
async function runGithubBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
  intentStore: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  utsEnvironment: UtsEnvironment | null;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: user_github_app_tokens.id,
      createdAt: user_github_app_tokens.created_at,
      credentialVersion: user_github_app_tokens.credential_version,
      kiloUserId: user_github_app_tokens.kilo_user_id,
      connectionGeneration: user_github_app_tokens.connection_generation,
    })
    .from(user_github_app_tokens)
    .where(
      and(
        githubPendingPredicate(),
        afterCursor(user_github_app_tokens.created_at, user_github_app_tokens.id, input.cursor)
      )
    )
    .orderBy(user_github_app_tokens.created_at, user_github_app_tokens.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.createdAt, id: row.id };
    // Both are immutable: a token refresh or a config patch advances `updated_at`, and the
    // migration's audit must name when the connection's credential was authorized.
    const authorizedAt = new Date(row.createdAt).toISOString();
    const connectionKey = githubConnectionKey(row.id, row.credentialVersion);
    let intent: GitForgeMigrationIntent | null = null;
    let mintedGrantId: string | null = null;
    try {
      const environment = input.utsEnvironment;
      if (environment === null) {
        // No UTS connection this tick: nothing can be minted, so name no attempt and defer.
        counts.deferred += 1;
        continue;
      }
      const claimed = await claimMigrationIntent({
        store: input.intentStore,
        cooldownStore: input.cooldownStore,
        environment,
        base: {
          connectionKey,
          platform: 'github',
          resourceId: row.id,
          userId: row.kiloUserId,
          scopes: [GITHUB_USER_TOKEN_SCOPE],
          org: null,
        },
      });
      if (claimed.kind === 'deferred') {
        counts.deferred += 1;
        continue;
      }
      intent = claimed.intent;
      // The intent's key is replayed exactly: a lost response or a crashed tick reuses the
      // audited grant UTS already wrote, so a deferred row never mints a second one.
      const created = await migrateGitForgeGrant({
        userId: intent.userId,
        scopes: intent.scopes,
        authorizedAt,
        idempotencyKey: intent.idempotencyKey,
      });
      if (created.kind !== 'created') {
        // `subject_revoked` counts deferred; every other refusal counts failed.
        if (created.kind === 'subject_revoked') counts.deferred += 1;
        else counts.failed += 1;
        await retireRefusal({
          intentStore: input.intentStore,
          cooldownStore: input.cooldownStore,
          environment,
          intent: claimed.intent,
          created,
        });
        continue;
      }
      mintedGrantId = created.grantId;
      const activeIntent = intent;

      const outcome = await db.transaction(async (tx): Promise<ForgeGrantBindOutcome> => {
        // Serializes this bind against the same grant's retirement, and the durable `retire`
        // state written before any revocation decides which of the two wins.
        await lockMigrationGrant(tx, activeIntent.grantId);
        let generation = row.connectionGeneration;
        if (generation === null) {
          const [fenced] = await tx
            .update(user_github_app_tokens)
            .set({ connection_generation: randomUUID() })
            .where(
              and(
                eq(user_github_app_tokens.id, row.id),
                isNull(user_github_app_tokens.revoked_at),
                isNull(user_github_app_tokens.connection_generation)
              )
            )
            .returning({ generation: user_github_app_tokens.connection_generation });
          const fencedGeneration = fenced?.generation;
          if (fencedGeneration === undefined || fencedGeneration === null) {
            // Another writer set it first: bind that exact generation, never a stale guess.
            const [current] = await tx
              .select({ generation: user_github_app_tokens.connection_generation })
              .from(user_github_app_tokens)
              .where(
                and(
                  eq(user_github_app_tokens.id, row.id),
                  isNull(user_github_app_tokens.revoked_at),
                  isNotNull(user_github_app_tokens.connection_generation)
                )
              )
              .limit(1);
            const currentGeneration = current?.generation;
            if (currentGeneration === undefined || currentGeneration === null) return 'retire';
            generation = currentGeneration;
          } else {
            generation = fencedGeneration;
          }
        }
        const [current] = await tx
          .select({
            id: user_github_app_tokens.id,
            generation: user_github_app_tokens.connection_generation,
          })
          .from(user_github_app_tokens)
          .where(
            and(
              eq(user_github_app_tokens.id, row.id),
              eq(user_github_app_tokens.github_app_type, 'standard'),
              eq(user_github_app_tokens.connection_generation, generation),
              isNull(user_github_app_tokens.revoked_at)
            )
          )
          .for('update');
        if (!current) return 'retire';
        const [bound] = await tx
          .select({ grantId: user_github_forge_grants.grant_id })
          .from(user_github_forge_grants)
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, row.id),
              eq(user_github_forge_grants.connection_generation, generation)
            )
          )
          .limit(1);
        // An overlapping tick bound this exact mint: the connection is enrolled, never revoked.
        if (bound) return bound.grantId === created.grantId ? 'already_bound' : 'retire';
        // A retirement of this grant may have won the lock: never commit the binding then.
        if (!(await intentAllowsBind(input.intentStore, activeIntent))) return 'retire';
        const [inserted] = await tx
          .insert(user_github_forge_grants)
          .values({
            grant_id: created.grantId,
            authorization_id: row.id,
            connection_generation: generation,
            environment,
          })
          .onConflictDoNothing()
          .returning({ grantId: user_github_forge_grants.grant_id });
        if (inserted !== undefined) return 'enrolled';
        const [winner] = await tx
          .select({ grantId: user_github_forge_grants.grant_id })
          .from(user_github_forge_grants)
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, row.id),
              eq(user_github_forge_grants.connection_generation, generation)
            )
          )
          .limit(1);
        return winner?.grantId === created.grantId ? 'already_bound' : 'retire';
      });
      if (outcome === 'retire') {
        counts.deferred += 1;
        mintedGrantId = null;
        await retireIntentSafely(input.intentStore, intent, { minted: true });
        continue;
      }
      counts.enrolled += 1;
      await input.intentStore.remove(connectionKey, intent.idempotencyKey);
      mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('github', row.id, error);
      if (intent !== null && mintedGrantId !== null) {
        await retireIntentSafely(
          input.intentStore,
          { ...intent, grantId: mintedGrantId },
          { minted: true }
        );
        mintedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'github',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
    deadlineAt: input.deadlineAt,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(user_github_app_tokens)
    .where(githubPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

function bitbucketWorkspacePendingPredicate(): SQL | undefined {
  return and(
    eq(platform_integrations.platform, 'bitbucket'),
    eq(platform_integrations.integration_type, 'workspace_access_token'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    isNotNull(platform_integrations.owned_by_organization_id),
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`,
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_ID_KEY})`,
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY})`
  );
}

/**
 * Gives every organization's pre-existing Bitbucket workspace connection the workspace grant. The
 * consent subject is an active member of the owning organization, and the binding is written only
 * while the row is still the unenrolled live connection the mint was made for.
 */
async function runBitbucketWorkspaceBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
  intentStore: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  utsEnvironment: UtsEnvironment | null;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: platform_integrations.id,
      createdAt: platform_integrations.created_at,
      organizationId: platform_integrations.owned_by_organization_id,
      createdByUserId: platform_integrations.created_by_user_id,
    })
    .from(platform_integrations)
    .where(
      and(
        bitbucketWorkspacePendingPredicate(),
        afterCursor(platform_integrations.created_at, platform_integrations.id, input.cursor)
      )
    )
    .orderBy(platform_integrations.created_at, platform_integrations.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.createdAt, id: row.id };
    let intent: GitForgeMigrationIntent | null = null;
    let mintedGrantId: string | null = null;
    try {
      const environment = input.utsEnvironment;
      if (environment === null) {
        counts.deferred += 1;
        continue;
      }
      const organizationId = row.organizationId;
      if (organizationId === null) {
        counts.deferred += 1;
        continue;
      }
      const credential = await bitbucketCredential(row.id);
      // The credential's own verification time and creation time are immutable: the
      // connection's `updated_at` advances on every unrelated write.
      const authorizedAt = new Date(
        credential.providerVerifiedAt ?? credential.createdAt ?? row.createdAt
      ).toISOString();
      const connectionKey = bitbucketWorkspaceConnectionKey({
        integrationId: row.id,
        credentialId: credential.credentialId,
        credentialVersion: credential.credentialVersion,
      });
      const subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [credential.authorizedByUserId, row.createdByUserId],
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const claimed = await claimMigrationIntent({
        store: input.intentStore,
        cooldownStore: input.cooldownStore,
        environment,
        base: {
          connectionKey,
          platform: 'bitbucket_workspace',
          resourceId: row.id,
          userId: subjectUserId,
          scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
          org: organizationId,
        },
      });
      if (claimed.kind === 'deferred') {
        counts.deferred += 1;
        continue;
      }
      intent = claimed.intent;
      const prepared = claimed.intent;

      const created = await migrateGitForgeGrant({
        userId: prepared.userId,
        scopes: prepared.scopes,
        org: prepared.org ?? organizationId,
        authorizedAt,
        idempotencyKey: prepared.idempotencyKey,
      });
      if (created.kind !== 'created') {
        // `subject_revoked` counts deferred; every other refusal counts failed.
        if (created.kind === 'subject_revoked') counts.deferred += 1;
        else counts.failed += 1;
        await retireRefusal({
          intentStore: input.intentStore,
          cooldownStore: input.cooldownStore,
          environment,
          intent: claimed.intent,
          created,
        });
        continue;
      }
      mintedGrantId = created.grantId;

      const outcome = await db.transaction(async (tx): Promise<ForgeGrantBindOutcome> => {
        if (
          !(await lockBitbucketEnrollmentUser(tx, prepared.userId)) ||
          !(await lockBitbucketOrganizationRow(tx, organizationId))
        )
          return 'retire';
        if (!(await tryLockOrganizationMembershipMutation(tx, organizationId, prepared.userId)))
          return 'retire';
        await lockBitbucketWorkspaceAccessTokenOrganization(tx, organizationId);
        // Serializes this bind against the same grant's retirement, and the durable `retire`
        // state written before any revocation decides which of the two wins.
        await lockMigrationGrant(tx, prepared.grantId);
        const [current] = await tx
          .select({
            metadata: platform_integrations.metadata,
            integrationStatus: platform_integrations.integration_status,
          })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, row.id))
          .for('update');
        if (!current || current.integrationStatus !== 'active') return 'retire';
        // An overlapping tick bound this exact mint: the connection is enrolled, never revoked.
        if (metadataString(current.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) === created.grantId)
          return 'already_bound';
        if (
          hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY) ||
          hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) ||
          hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY)
        ) {
          return 'retire';
        }
        // A retirement of this grant may have won the lock: never commit the binding then.
        if (!(await intentAllowsBind(input.intentStore, prepared))) return 'retire';
        const binding = JSON.stringify({
          [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: created.grantId,
          [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: prepared.userId,
        });
        await tx
          .update(platform_integrations)
          .set({
            metadata: sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) || ${binding}::jsonb`,
            updated_at: sql`now()`,
          })
          .where(eq(platform_integrations.id, row.id));
        return 'enrolled';
      });
      if (outcome === 'retire') {
        counts.deferred += 1;
        mintedGrantId = null;
        await retireIntentSafely(input.intentStore, prepared, { minted: true });
        continue;
      }
      counts.enrolled += 1;
      await input.intentStore.remove(connectionKey, prepared.idempotencyKey);
      mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
      if (intent !== null && mintedGrantId !== null) {
        await retireIntentSafely(
          input.intentStore,
          { ...intent, grantId: mintedGrantId },
          { minted: true }
        );
        mintedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'bitbucket_workspace',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
    deadlineAt: input.deadlineAt,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(platform_integrations)
    .where(bitbucketWorkspacePendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/** The join that pairs a Bitbucket Code Reviewer config with its organization's live workspace. */
function bitbucketCodeReviewJoin(): SQL | undefined {
  return and(
    eq(platform_integrations.owned_by_organization_id, agent_configs.owned_by_organization_id),
    eq(platform_integrations.platform, 'bitbucket'),
    eq(platform_integrations.integration_type, 'workspace_access_token'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
  );
}

/** A Bitbucket Code Reviewer config whose workspace integration holds no grant row. */
function bitbucketCodeReviewPendingPredicate(): SQL | undefined {
  return and(
    eq(agent_configs.platform, 'bitbucket'),
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.is_enabled, true),
    notExists(
      db
        .select({ id: bitbucket_code_review_grants.id })
        .from(bitbucket_code_review_grants)
        .where(eq(bitbucket_code_review_grants.platform_integration_id, platform_integrations.id))
    )
  );
}

/** Enabled Bitbucket Code Reviewer configs whose workspace integration holds no grant row. */
function bitbucketCodeReviewConfigs(cursor: GitForgeBackfillCursor | null = null) {
  return db
    .select({
      configId: agent_configs.id,
      configCreatedAt: agent_configs.created_at,
      configCreatedBy: agent_configs.created_by,
      organizationId: agent_configs.owned_by_organization_id,
      integrationId: platform_integrations.id,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
      workspaceUuid: platform_integrations.platform_account_id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, bitbucketCodeReviewJoin())
    .where(
      and(
        bitbucketCodeReviewPendingPredicate(),
        afterCursor(agent_configs.created_at, agent_configs.id, cursor)
      )
    );
}

/**
 * Gives every enabled Bitbucket Code Reviewer its organization-scoped grant for the live
 * workspace connection, bound to the same integration and workspace the runtime checks. The
 * commit rechecks the exact lifecycle state under the config's advisory lock, so a config
 * disabled or a workspace replaced while the mint was in flight never receives a row. A manager
 * role is required: the Code Reviewer scopes act for the organization, not for a plain member.
 */
async function runBitbucketCodeReviewBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
  intentStore: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  utsEnvironment: UtsEnvironment | null;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await bitbucketCodeReviewConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.configCreatedAt, id: row.configId };
    let intent: GitForgeMigrationIntent | null = null;
    let mintedGrantId: string | null = null;
    try {
      const environment = input.utsEnvironment;
      if (environment === null) {
        counts.deferred += 1;
        continue;
      }
      const organizationId = row.organizationId;
      if (organizationId === null || row.workspaceUuid === null) {
        counts.deferred += 1;
        continue;
      }
      const credential = await bitbucketCredential(row.integrationId);
      const subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [
          row.configCreatedBy,
          credential.authorizedByUserId,
          row.integrationCreatedByUserId,
        ],
        allowedRoles: CODE_REVIEWER_SUBJECT_ROLES,
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      // The config's creation time is immutable; a settings save or a toggle advances
      // `updated_at`, which must never become the migration's audit time.
      const authorizedAt = new Date(row.configCreatedAt).toISOString();
      const workspaceUuid = row.workspaceUuid;
      const connectionKey = bitbucketCodeReviewConnectionKey(row.configId, row.integrationId);
      const claimed = await claimMigrationIntent({
        store: input.intentStore,
        cooldownStore: input.cooldownStore,
        environment,
        base: {
          connectionKey,
          platform: 'bitbucket_code_review',
          resourceId: row.configId,
          integrationId: row.integrationId,
          userId: subjectUserId,
          scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
          org: organizationId,
        },
      });
      if (claimed.kind === 'deferred') {
        counts.deferred += 1;
        continue;
      }
      intent = claimed.intent;
      const prepared = claimed.intent;

      const created = await migrateGitForgeGrant({
        userId: prepared.userId,
        scopes: prepared.scopes,
        org: prepared.org ?? organizationId,
        authorizedAt,
        idempotencyKey: prepared.idempotencyKey,
      });
      if (created.kind !== 'created') {
        // `subject_revoked` counts deferred; every other refusal counts failed.
        if (created.kind === 'subject_revoked') counts.deferred += 1;
        else counts.failed += 1;
        await retireRefusal({
          intentStore: input.intentStore,
          cooldownStore: input.cooldownStore,
          environment,
          intent: claimed.intent,
          created,
        });
        continue;
      }
      mintedGrantId = created.grantId;

      // The lifecycle lock is the exact one `disableBitbucketCodeReviewerForIntegration` takes,
      // so a disable serializes with this commit instead of racing it. It is held only here,
      // never across the UTS mint above.
      const outcome = await db.transaction(async (tx): Promise<ForgeGrantBindOutcome> => {
        if (
          !(await lockBitbucketEnrollmentUser(tx, prepared.userId)) ||
          !(await lockBitbucketOrganizationRow(tx, organizationId))
        )
          return 'retire';
        if (!(await tryLockOrganizationMembershipMutation(tx, organizationId, prepared.userId)))
          return 'retire';
        await lockBitbucketWorkspaceAccessTokenOrganization(tx, organizationId);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${bitbucketCodeReviewerLifecycleLockKey(row.integrationId)}, 0))`
        );
        // Serializes this bind against the same grant's retirement, and the durable `retire`
        // state written before any revocation decides which of the two wins.
        await lockMigrationGrant(tx, prepared.grantId);
        const [config] = await tx
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.id, row.configId),
              eq(agent_configs.owned_by_organization_id, organizationId),
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.platform, 'bitbucket'),
              eq(agent_configs.is_enabled, true)
            )
          )
          .for('update');
        if (!config) return 'retire';
        const [integration] = await tx
          .select({ workspaceUuid: platform_integrations.platform_account_id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, row.integrationId),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.auth_invalid_at),
              sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
            )
          )
          .for('update');
        if (integration?.workspaceUuid !== workspaceUuid) return 'retire';
        const [existing] = await tx
          .select({
            grantId: bitbucket_code_review_grants.grant_id,
            revokedAt: bitbucket_code_review_grants.revoked_at,
          })
          .from(bitbucket_code_review_grants)
          .where(eq(bitbucket_code_review_grants.platform_integration_id, row.integrationId))
          .limit(1);
        if (existing) {
          // An overlapping tick bound this exact mint: the connection is enrolled, never revoked.
          return existing.grantId === created.grantId && existing.revokedAt === null
            ? 'already_bound'
            : 'retire';
        }
        // A retirement of this grant may have won the lock: never commit the binding then.
        if (!(await intentAllowsBind(input.intentStore, prepared))) return 'retire';
        await tx.insert(bitbucket_code_review_grants).values({
          grant_id: created.grantId,
          organization_id: organizationId,
          platform_integration_id: row.integrationId,
          workspace_uuid: workspaceUuid,
          kilo_user_id: prepared.userId,
        });
        return 'enrolled';
      });
      if (outcome === 'retire') {
        counts.deferred += 1;
        mintedGrantId = null;
        await retireIntentSafely(input.intentStore, prepared, { minted: true });
        continue;
      }
      counts.enrolled += 1;
      await input.intentStore.remove(connectionKey, prepared.idempotencyKey);
      mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (intent !== null && mintedGrantId !== null) {
        await retireIntentSafely(
          input.intentStore,
          { ...intent, grantId: mintedGrantId },
          { minted: true }
        );
        mintedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'bitbucket_code_review',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
    deadlineAt: input.deadlineAt,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(agent_configs)
    .innerJoin(platform_integrations, bitbucketCodeReviewJoin())
    .where(bitbucketCodeReviewPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/** The join that pairs a GitLab Code Reviewer config with its owner's live integration. */
function gitlabJoin(): SQL | undefined {
  return and(
    or(
      and(
        isNotNull(agent_configs.owned_by_user_id),
        eq(platform_integrations.owned_by_user_id, agent_configs.owned_by_user_id)
      ),
      and(
        isNotNull(agent_configs.owned_by_organization_id),
        eq(platform_integrations.owned_by_organization_id, agent_configs.owned_by_organization_id)
      )
    ),
    eq(platform_integrations.platform, 'gitlab'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    isNotNull(platform_integrations.platform_account_id)
  );
}

/** A GitLab Code Reviewer config whose live integration carries no readable binding. */
function gitlabPendingPredicate(): SQL | undefined {
  return and(
    eq(agent_configs.platform, 'gitlab'),
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.is_enabled, true),
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? 'uts_forge_grant')`
  );
}

/** Enabled GitLab Code Reviewer configs whose live integration carries no readable binding. */
function gitlabConfigs(cursor: GitForgeBackfillCursor | null = null) {
  return db
    .select({
      configId: agent_configs.id,
      configCreatedAt: agent_configs.created_at,
      ownerUserId: agent_configs.owned_by_user_id,
      ownerOrganizationId: agent_configs.owned_by_organization_id,
      integrationType: platform_integrations.integration_type,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
      integrationCreatedAt: platform_integrations.created_at,
      integrationId: platform_integrations.id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(
      and(gitlabPendingPredicate(), afterCursor(agent_configs.created_at, agent_configs.id, cursor))
    );
}

/**
 * Enrols the selected projects of every enabled GitLab Code Reviewer through the shared
 * enrolment: the migration mint replaces the browser consent, and the binding (project
 * credential digests included) lands in the integration's metadata exactly as a save writes it.
 * The run's deadline is one abort signal for the whole batch, the enrolment is fenced on the
 * exact connection this tick read, and a concurrent binding always wins: the enrolment refuses
 * over it and the minted grant is retired.
 */
async function runGitLabBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
  intentStore: GitForgeMigrationIntentStore;
  cooldownStore: GitForgeBackfillCooldownStore;
  utsEnvironment: UtsEnvironment | null;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await gitlabConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);
  const signal = Number.isFinite(input.deadlineAt)
    ? AbortSignal.timeout(Math.max(1, input.deadlineAt - Date.now()))
    : undefined;

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.configCreatedAt, id: row.configId };
    const claimState: {
      intent: GitForgeMigrationIntent | null;
      mintedGrantId: string | null;
      deferred: boolean;
    } = { intent: null, mintedGrantId: null, deferred: false };
    try {
      const environment = input.utsEnvironment;
      if (environment === null) {
        counts.deferred += 1;
        continue;
      }
      const personalUserId = row.ownerUserId;
      const organizationId = row.ownerOrganizationId;
      let owner: { type: 'user'; id: string } | { type: 'org'; id: string };
      let subjectUserId: string;
      const credential = await gitlabActiveCredential(row.integrationId, row.integrationType);
      if (
        credential.credentialTable === null ||
        credential.credentialId === null ||
        credential.credentialVersion === null
      ) {
        // No primary credential to fence on: the enrolment would have nothing to bind under.
        counts.deferred += 1;
        continue;
      }
      if (personalUserId !== null) {
        owner = { type: 'user', id: personalUserId };
        subjectUserId = personalUserId;
      } else if (organizationId !== null) {
        owner = { type: 'org', id: organizationId };
        const member = await resolveOrganizationSubject({
          organizationId,
          candidates: [credential.authorizedByUserId, row.integrationCreatedByUserId],
        });
        if (member === null) {
          counts.deferred += 1;
          continue;
        }
        subjectUserId = member;
      } else {
        counts.deferred += 1;
        continue;
      }
      // The credential's own verification and creation times are immutable; the connection's
      // `updated_at` advances on unrelated writes such as a token refresh.
      const authorizedAt = new Date(
        credential.providerVerifiedAt ?? credential.createdAt ?? row.integrationCreatedAt
      ).toISOString();
      const connectionKey = gitlabConnectionKey(
        row.integrationId,
        credential.credentialTable,
        credential.credentialId,
        credential.credentialVersion
      );
      const expectedConnection = {
        integrationId: row.integrationId,
        credentialTable: credential.credentialTable,
        credentialId: credential.credentialId,
        credentialVersion: credential.credentialVersion,
        allowTombstone: false,
      };
      // The intent is claimed only inside `createGrant`, right before the mint: an enrolment that
      // finds no usable project, or refuses for its own reasons, never writes one.
      const outcome = await enrollSelectedGitLabProjects(
        owner,
        subjectUserId,
        undefined,
        undefined,
        async request => {
          const claimed = await claimMigrationIntent({
            store: input.intentStore,
            cooldownStore: input.cooldownStore,
            environment,
            base: {
              connectionKey,
              platform: 'gitlab',
              resourceId: row.configId,
              integrationId: row.integrationId,
              userId: subjectUserId,
              scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
              org: organizationId,
            },
          });
          if (claimed.kind === 'deferred') {
            claimState.deferred = true;
            return { kind: 'unavailable' };
          }
          const claimedIntent = claimed.intent;
          claimState.intent = claimedIntent;
          const created = await migrateGitForgeGrant({
            userId: claimedIntent.userId,
            scopes: request.scopes,
            authorizedAt,
            idempotencyKey: claimedIntent.idempotencyKey,
            ...(request.org === undefined ? {} : { org: request.org }),
          });
          if (created.kind === 'created') {
            claimState.mintedGrantId = created.grantId;
          } else {
            // A refused replay may have committed before the subject lost its consent: that
            // grant is retired before the intent can leave. The cooldown follows a confirmed
            // retirement only, and only for a subject UTS does not know yet.
            await retireRefusal({
              intentStore: input.intentStore,
              cooldownStore: input.cooldownStore,
              environment,
              intent: claimed.intent,
              created,
            });
          }
          return created;
        },
        {
          expectedConnection,
          signal,
          throwOnEnrollmentFailure: false,
          // Inside the enrolment's short binding transaction: the per-grant lock orders it
          // against this grant's retirement, and the durable `retire` state decides the winner.
          beforeCommitInTx: async (tx, grantId) => {
            // A commit path the mint never entered holds no intent to bind.
            if (claimState.intent === null) return false;
            await lockMigrationGrant(tx, grantId);
            return await intentAllowsBind(input.intentStore, claimState.intent);
          },
          onAbandonedGrant: async grantId => {
            claimState.mintedGrantId = null;
            if (claimState.intent === null) return;
            await retireIntentSafely(
              input.intentStore,
              { ...claimState.intent, grantId },
              { minted: true }
            );
          },
        }
      );
      // A claim the cache could not confirm minted nothing: the row retries on a later tick.
      if (claimState.deferred) {
        counts.deferred += 1;
        continue;
      }
      // The exact transaction outcome decides the counter: never a guess from the signal.
      if (outcome === 'enrolled' && claimState.intent !== null) {
        counts.enrolled += 1;
        await input.intentStore.remove(connectionKey, claimState.intent.idempotencyKey);
      } else if (outcome === 'denied' || outcome === 'unavailable') counts.failed += 1;
      else counts.deferred += 1;
      claimState.mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('gitlab', row.integrationId, error);
      if (claimState.intent !== null && claimState.mintedGrantId !== null) {
        await retireIntentSafely(
          input.intentStore,
          { ...claimState.intent, grantId: claimState.mintedGrantId },
          { minted: true }
        );
        claimState.mintedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'gitlab',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
    deadlineAt: input.deadlineAt,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(gitlabPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/**
 * One checkpointed pass of the `git-forge` cutover: every forge connection that predates the
 * grant gains the same grant a fresh connect gets, through the audited server-side migration
 * mint. Each item is isolated, so one customer's refusal or a transient UTS failure never stops
 * the batch, no item starts after its platform's fair slice of `deadlineAt` ends, and each
 * platform resumes from its own persisted cursor so a permanently un-enrollable row cannot
 * starve the rest.
 */
export async function runGitForgeGrantsBackfill(
  options: {
    deadlineAt?: number;
    batchSizes?: GitForgeGrantsBackfillBatchSizes;
    /** How many pending intents one tick may settle; the rest wait for later ticks. */
    reconcileBatchSize?: number;
    dependencies?: GitForgeBackfillDependencies;
  } = {}
): Promise<GitForgeGrantsBackfillSummary> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_WORK_BUDGET_MS;
  const dependencies = options.dependencies ?? {};
  const lock = await (dependencies.acquireLock ?? acquireRedisRunLock)();
  if (lock === null) return { ...zeroSummary(), locked: true };

  try {
    const cursorStore = dependencies.cursorStore ?? redisCursorStore;
    const reconcileCursorStore = dependencies.reconcileCursorStore ?? redisReconcileCursorStore;
    const intentStore = dependencies.intentStore ?? redisIntentStore;
    const cooldownStore = dependencies.cooldownStore ?? redisCooldownStore;
    // One read for the tick: every intent derives its grant id in the exact environment the
    // mint will use, so the caller and UTS name the same grant before the mint is attempted.
    const utsEnvironment = (await gitForgeUtsConnection())?.environment ?? null;
    const batchSizes = {
      github: options.batchSizes?.github ?? DEFAULT_BATCH_SIZES.github,
      bitbucketWorkspace:
        options.batchSizes?.bitbucketWorkspace ?? DEFAULT_BATCH_SIZES.bitbucketWorkspace,
      bitbucketCodeReview:
        options.batchSizes?.bitbucketCodeReview ?? DEFAULT_BATCH_SIZES.bitbucketCodeReview,
      gitlab: options.batchSizes?.gitlab ?? DEFAULT_BATCH_SIZES.gitlab,
    };

    // Orphans an earlier tick left behind go first, so this tick never mints behind them. The
    // drain is bounded: it yields the tick's remaining time to the four platform passes.
    const startedAt = Date.now();
    const reconcileDeadlineAt = Number.isFinite(deadlineAt)
      ? Math.min(
          startedAt + MAX_RECONCILE_BUDGET_MS,
          startedAt + Math.floor(Math.max(0, deadlineAt - startedAt) / 5)
        )
      : Number.POSITIVE_INFINITY;
    await reconcilePendingIntents({
      store: intentStore,
      cursorStore: reconcileCursorStore,
      batchSize: options.reconcileBatchSize ?? MAX_RECONCILE_PER_TICK,
      deadlineAt: reconcileDeadlineAt,
    });

    // Each platform gets a fair slice of what is left, so GitHub's large batch can never starve
    // Bitbucket or GitLab of the same window.
    let remainingPlatforms = 4;
    const nextPlatformDeadline = (): number => {
      if (!Number.isFinite(deadlineAt)) return Number.POSITIVE_INFINITY;
      const sliceMs = Math.max(
        0,
        Math.floor((deadlineAt - Date.now()) / Math.max(1, remainingPlatforms))
      );
      remainingPlatforms -= 1;
      return Date.now() + sliceMs;
    };

    return {
      github: await runGithubBackfill({
        batchSize: batchSizes.github,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('github'),
        cursorStore,
        intentStore,
        cooldownStore,
        utsEnvironment,
      }),
      bitbucketWorkspace: await runBitbucketWorkspaceBackfill({
        batchSize: batchSizes.bitbucketWorkspace,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('bitbucket_workspace'),
        cursorStore,
        intentStore,
        cooldownStore,
        utsEnvironment,
      }),
      bitbucketCodeReview: await runBitbucketCodeReviewBackfill({
        batchSize: batchSizes.bitbucketCodeReview,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('bitbucket_code_review'),
        cursorStore,
        intentStore,
        cooldownStore,
        utsEnvironment,
      }),
      gitlab: await runGitLabBackfill({
        batchSize: batchSizes.gitlab,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('gitlab'),
        cursorStore,
        intentStore,
        cooldownStore,
        utsEnvironment,
      }),
    };
  } finally {
    await lock.release();
  }
}
