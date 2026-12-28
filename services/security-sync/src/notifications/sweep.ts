import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  SecurityFindingNotificationStatus,
  type SecurityFindingNotificationKind,
} from '@kilocode/db/schema-types';
import {
  agent_configs,
  security_findings,
  security_finding_notifications,
} from '@kilocode/db/schema';
import { supersedeDuplicateFindingsInRepositories } from '../security-finding-supersession';
import {
  SecurityNotificationDispatchResponseSchema,
  SecurityNotificationPolicySchema,
  calculateSlaWarningBoundary,
  getEligibleSlaNotificationKind,
  getSecurityNotificationDispatchStatus,
  meetsSecurityNotificationSeverityMinimum,
  type SecurityNotificationDispatchResponse,
  type SecurityNotificationPolicy,
  type SlaNotificationKind,
} from '@kilocode/worker-utils/security-notification-policy';
import {
  classifySlaNotificationKindSql,
  getSecurityNotificationSeverityRankSql,
} from '@kilocode/worker-utils';
import { SECURITY_SEVERITY_RANKS } from '@kilocode/worker-utils/security-severity';
import {
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  hasSupersededFindingIgnoredReason,
} from '@kilocode/worker-utils/security-finding-audit';
import { and, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH } from '@kilocode/sts-contracts';
import {
  webInternalSender,
  webInternalCredential,
  type WebInternalAuthEnv,
  type WebInternalCredential,
} from '@kilocode/worker-utils/web-internal-credential';
import {
  SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX,
  SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX,
  isOrganizationNotificationOwner,
  resolveNotificationRecipientUserIdsForOwners,
  securityNotificationOwnerKey,
  type SecurityNotificationOwner,
  type SecurityNotificationOwnerKey,
} from './recipients';
import { stsBrokerProof, secretsSource, type SecuritySyncSecretsEnv } from '../secrets';

const STUCK_CLAIM_RECOVERY_MINUTES = 5;
const MAX_SLA_MATERIALIZATION_PER_OWNER_PER_TICK = 250;
// Owners are evaluated in bounded batches so a small admission budget stops scanning owners
// once the tick's materialization budget is spent instead of joining every eligible owner.
const SLA_OWNER_QUERY_BATCH_SIZE = 50;
// Each dispatch costs one fetch subrequest, and the tick mints one STS token over a service
// binding. Workers allow 1,000 subrequests per invocation, so 250 dispatches leave headroom in
// the subrequest budget. Concurrency 10 with a 10 s timeout bounds worst-case wall time to 250 s,
// strictly inside the 300 s STS token TTL and the cron trigger's 15-minute duration limit; the
// CPU work per row is two small SQL statements and a tiny JSON exchange, far below the 30 s CPU
// limit.
const MAX_DISPATCH_PER_TICK = 250;
const MAX_DISPATCH_PER_OWNER_PER_TICK = 25;
const DISPATCH_CONCURRENCY = 10;
const DISPATCH_TIMEOUT_MS = 10_000;
// Admission stops at one dispatch batch of pending rows, so every tick's dispatch can drain the
// pending queue it admitted and an existing backlog shrinks by the dispatch cap per tick while
// admission waits for headroom.
const MAX_PENDING_BACKLOG = MAX_DISPATCH_PER_TICK;
const INVALID_POLICY_RETRY_DELAY_MINUTES = 60;
const STAGED_RECOVERY_LIMIT = 500;
const INELIGIBLE_EVALUATION_LIMIT = 5000;
const PENDING_SELECTION_LIMIT = MAX_DISPATCH_PER_TICK * 2;
const MAX_ATTEMPTS = 4;

const ACTIVE_NOTIFICATION_STATUSES = [
  SecurityFindingNotificationStatus.Staged,
  SecurityFindingNotificationStatus.Pending,
  SecurityFindingNotificationStatus.Sending,
] as const;

// Status values are closed enum members, so their SQL literal forms are derived
// from the canonical status contract rather than repeated as raw strings.
const ACTIVE_NOTIFICATION_STATUS_SQL = sql.raw(
  ACTIVE_NOTIFICATION_STATUSES.map(status => `'${status}'`).join(', ')
);
const PENDING_NOTIFICATION_STATUS_SQL = sql.raw(`'${SecurityFindingNotificationStatus.Pending}'`);
const CANCELLED_NOTIFICATION_STATUS_SQL = sql.raw(
  `'${SecurityFindingNotificationStatus.Cancelled}'`
);

export type SecurityNotificationSweepEnv = SecuritySyncSecretsEnv &
  WebInternalAuthEnv &
  Partial<Pick<CloudflareEnv, 'HYPERDRIVE' | 'BACKEND_API_URL' | 'INTERNAL_API_SECRET'>>;

/** The app credential the sweep read once for the tick, before claiming any row. */
type DispatchCredential = Extract<WebInternalCredential, { kind: 'ready' }>;

type OwnerKey = SecurityNotificationOwnerKey;

type OwnerConfigState =
  | { state: 'enabled'; owner: SecurityNotificationOwner; policy: SecurityNotificationPolicy }
  | { state: 'disabled'; owner: SecurityNotificationOwner }
  | { state: 'malformed'; owner: SecurityNotificationOwner };

type NotificationFindingRow = {
  notificationId: string;
  findingId: string;
  recipientUserId: string;
  kind: SecurityFindingNotificationKind;
  status: SecurityFindingNotificationStatus;
  attemptCount: number;
  ownedByOrganizationId: string | null;
  ownedByUserId: string | null;
  repoFullName: string;
  findingStatus: string;
  severity: string;
  slaDueAt: string | null;
  ignoredReason: string | null;
};

type KindCount = {
  kind: SecurityFindingNotificationKind;
  status: SecurityFindingNotificationStatus;
  count: number;
};

type SweepResult = {
  recovered: number;
  stagedRecovered: number;
  cancelled: number;
  materialized: number;
  reactivated: number;
  processed: number;
  sent: number;
  retried: number;
  failed: number;
  deferred: number;
  dispatchCapReached: boolean;
  materializationCapReached: boolean;
  countsByKindAndStatus: KindCount[];
  oldestStagedAgeMsByKind: Partial<Record<SecurityFindingNotificationKind, number>>;
  oldestPendingAgeMsByKind: Partial<Record<SecurityFindingNotificationKind, number>>;
  oldestEligibleSlaCandidateAgeMsByKind: Partial<Record<SlaNotificationKind, number>>;
  durationMs: number;
};

type EndpointResponse = SecurityNotificationDispatchResponse;

const ownerKey = securityNotificationOwnerKey;

function rowOwner(row: {
  ownedByOrganizationId: string | null;
  ownedByUserId: string | null;
}): SecurityNotificationOwner | null {
  if (row.ownedByOrganizationId) return { organizationId: row.ownedByOrganizationId };
  if (row.ownedByUserId) return { userId: row.ownedByUserId };
  return null;
}

function isSuperseded(row: { ignoredReason: string | null }): boolean {
  return hasSupersededFindingIgnoredReason(row.ignoredReason);
}

function getAgeMs(now: Date, value: string | Date | null): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(0, now.getTime() - date.getTime());
}

function recordOldestAge<K extends string>(
  target: Partial<Record<K, number>>,
  key: K,
  ageMs: number | null
): void {
  if (ageMs === null) return;
  target[key] = Math.max(target[key] ?? 0, ageMs);
}

async function loadBacklogObservability(
  db: Pick<WorkerDb, 'execute'>,
  now: Date
): Promise<
  Pick<
    SweepResult,
    'countsByKindAndStatus' | 'oldestStagedAgeMsByKind' | 'oldestPendingAgeMsByKind'
  >
> {
  const result = await db.execute<{
    kind: SecurityFindingNotificationKind;
    status: SecurityFindingNotificationStatus;
    count: number;
    oldestCreatedAt: string | Date | null;
  }>(sql`
    SELECT
      kind,
      status,
      count(*)::int AS count,
      min(created_at) AS "oldestCreatedAt"
    FROM security_finding_notifications
    WHERE status IN (${ACTIVE_NOTIFICATION_STATUS_SQL})
    GROUP BY kind, status
    ORDER BY kind, status
  `);

  const oldestStagedAgeMsByKind: SweepResult['oldestStagedAgeMsByKind'] = {};
  const oldestPendingAgeMsByKind: SweepResult['oldestPendingAgeMsByKind'] = {};
  const countsByKindAndStatus = result.rows.map(row => {
    const count = Number(row.count);
    const ageMs = getAgeMs(now, row.oldestCreatedAt);
    if (row.status === SecurityFindingNotificationStatus.Staged) {
      recordOldestAge(oldestStagedAgeMsByKind, row.kind, ageMs);
    }
    if (row.status === SecurityFindingNotificationStatus.Pending) {
      recordOldestAge(oldestPendingAgeMsByKind, row.kind, ageMs);
    }
    return { kind: row.kind, status: row.status, count };
  });

  return { countsByKindAndStatus, oldestStagedAgeMsByKind, oldestPendingAgeMsByKind };
}

async function countPendingNotifications(
  db: Pick<WorkerDb, 'execute'>,
  states: Map<OwnerKey, OwnerConfigState>
): Promise<number> {
  const organizationIds: string[] = [];
  const userIds: string[] = [];
  for (const state of states.values()) {
    if (state.state !== 'enabled') continue;
    if (isOrganizationNotificationOwner(state.owner)) {
      organizationIds.push(state.owner.organizationId);
    } else {
      userIds.push(state.owner.userId);
    }
  }
  const ownerCondition = or(
    ...(organizationIds.length > 0
      ? [
          sql`${security_findings.owned_by_organization_id} = ANY(${sql.param(organizationIds)}::uuid[])`,
        ]
      : []),
    ...(userIds.length > 0
      ? [sql`${security_findings.owned_by_user_id} = ANY(${sql.param(userIds)}::text[])`]
      : [])
  );
  if (!ownerCondition) return 0;
  const result = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count
    FROM security_finding_notifications
    INNER JOIN security_findings
      ON security_findings.id = security_finding_notifications.finding_id
    WHERE security_finding_notifications.status = ${PENDING_NOTIFICATION_STATUS_SQL}
      AND security_finding_notifications.next_attempt_at <= now()
      AND ${ownerCondition}
  `);
  return Number(result.rows[0]?.count ?? 0);
}

async function loadOwnerConfigStates(db: WorkerDb): Promise<Map<OwnerKey, OwnerConfigState>> {
  const rows = await db
    .select({
      ownedByOrganizationId: agent_configs.owned_by_organization_id,
      ownedByUserId: agent_configs.owned_by_user_id,
      isEnabled: agent_configs.is_enabled,
      config: agent_configs.config,
    })
    .from(agent_configs)
    .where(
      and(eq(agent_configs.agent_type, 'security_scan'), eq(agent_configs.platform, 'github'))
    );

  const states = new Map<OwnerKey, OwnerConfigState>();
  for (const row of rows) {
    const owner = rowOwner(row);
    if (!owner) continue;
    const key = ownerKey(owner);
    if (!row.isEnabled) {
      states.set(key, { state: 'disabled', owner });
      continue;
    }
    const parsed = SecurityNotificationPolicySchema.safeParse(row.config ?? {});
    if (!parsed.success) {
      console.warn('[security-notifications] malformed owner policy', {
        ownerType: isOrganizationNotificationOwner(owner) ? 'org' : 'user',
        error: parsed.error.message,
      });
      states.set(key, { state: 'malformed', owner });
      continue;
    }
    states.set(key, { state: 'enabled', owner, policy: parsed.data });
  }
  return states;
}

async function resolveRecipientsForEnabledOwners(
  db: WorkerDb,
  states: Map<OwnerKey, OwnerConfigState>
): Promise<Map<OwnerKey, Set<string>>> {
  const enabledOwners = [...states.values()].flatMap(state =>
    state.state === 'enabled' ? [state.owner] : []
  );
  return resolveNotificationRecipientUserIdsForOwners(db, enabledOwners);
}

function recipientIsAuthorized(
  row: NotificationFindingRow,
  recipients: Map<OwnerKey, Set<string>>
) {
  const owner = rowOwner(row);
  if (!owner) return false;
  return recipients.get(ownerKey(owner))?.has(row.recipientUserId) ?? false;
}

function notificationStillEligible(
  row: NotificationFindingRow,
  policy: SecurityNotificationPolicy,
  recipients: Map<OwnerKey, Set<string>>,
  now: Date
): boolean {
  if (!recipientIsAuthorized(row, recipients)) return false;
  if (row.findingStatus !== 'open' || isSuperseded(row)) return false;

  if (row.kind === 'new_finding') {
    return (
      policy.new_finding_notifications_enabled &&
      meetsSecurityNotificationSeverityMinimum(
        row.severity,
        policy.new_finding_notification_min_severity
      )
    );
  }

  const eligibleKind = getEligibleSlaNotificationKind({
    status: row.findingStatus,
    isAgentEnabled: true,
    slaEnabled: policy.sla_enabled,
    slaNotificationsEnabled: policy.sla_notifications_enabled,
    severity: row.severity,
    minimumSeverity: policy.sla_notification_min_severity,
    slaDueAt: row.slaDueAt,
    warningDays: policy.sla_notification_warning_days,
    now,
    isSuperseded: isSuperseded(row),
  });

  return eligibleKind === row.kind;
}

type NotificationCancellationReason = 'security_agent_disabled' | 'finding_ineligible';

type NotificationEligibilityDecision =
  | { outcome: 'eligible' }
  | { outcome: 'skip' }
  | { outcome: 'cancel'; reason: NotificationCancellationReason };

function classifyNotificationEligibility(
  row: NotificationFindingRow,
  states: Map<OwnerKey, OwnerConfigState>,
  recipients: Map<OwnerKey, Set<string>>,
  now: Date
): NotificationEligibilityDecision {
  const owner = rowOwner(row);
  if (!owner) return { outcome: 'cancel', reason: 'finding_ineligible' };
  const state = states.get(ownerKey(owner));
  if (!state || state.state === 'disabled') {
    return { outcome: 'cancel', reason: 'security_agent_disabled' };
  }
  if (state.state === 'malformed') return { outcome: 'skip' };
  return notificationStillEligible(row, state.policy, recipients, now)
    ? { outcome: 'eligible' }
    : { outcome: 'cancel', reason: 'finding_ineligible' };
}

async function recoverStuckClaims(db: WorkerDb): Promise<number> {
  const rows = await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Pending,
      claimed_at: null,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending),
        sql`${security_finding_notifications.claimed_at} < now() - (${STUCK_CLAIM_RECOVERY_MINUTES} * interval '1 minute')`
      )
    )
    .returning({ id: security_finding_notifications.id });
  return rows.length;
}

async function recoverStagedRows(
  db: WorkerDb,
  states: Map<OwnerKey, OwnerConfigState>,
  recipients: Map<OwnerKey, Set<string>>,
  now: Date,
  maxPublish: number
): Promise<{ stagedRecovered: number; cancelled: number }> {
  const rows = await selectNotificationRows(
    db,
    [SecurityFindingNotificationStatus.Staged],
    STAGED_RECOVERY_LIMIT
  );
  let stagedRecovered = 0;
  const cancellations = new Map<NotificationCancellationReason, string[]>();

  await canonicalizeStagedOwnerRepos(db, rows, states);

  for (const row of rows) {
    const decision = classifyNotificationEligibility(row, states, recipients, now);
    if (decision.outcome === 'skip') continue;
    if (decision.outcome === 'cancel') {
      const ids = cancellations.get(decision.reason);
      if (ids) {
        ids.push(row.notificationId);
      } else {
        cancellations.set(decision.reason, [row.notificationId]);
      }
      continue;
    }
    if (stagedRecovered >= maxPublish) continue;
    const updated = await db
      .update(security_finding_notifications)
      .set({ status: SecurityFindingNotificationStatus.Pending, updated_at: sql`now()` })
      .where(
        and(
          eq(security_finding_notifications.id, row.notificationId),
          eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Staged)
        )
      )
      .returning({ id: security_finding_notifications.id });
    stagedRecovered += updated.length;
  }
  const cancelled = await cancelNotificationsByReason(db, cancellations);
  return { stagedRecovered, cancelled };
}

async function canonicalizeStagedOwnerRepos(
  db: Pick<WorkerDb, 'transaction'>,
  rows: NotificationFindingRow[],
  states: Map<OwnerKey, OwnerConfigState>
): Promise<void> {
  const reposByOwner = new Map<
    OwnerKey,
    { owner: SecurityNotificationOwner; repoFullNames: Set<string> }
  >();
  for (const row of rows) {
    const owner = rowOwner(row);
    if (!owner) continue;

    const key = ownerKey(owner);
    const state = states.get(key);
    if (state?.state !== 'enabled') continue;

    let entry = reposByOwner.get(key);
    if (!entry) {
      entry = { owner, repoFullNames: new Set() };
      reposByOwner.set(key, entry);
    }
    entry.repoFullNames.add(row.repoFullName);
  }

  for (const { owner, repoFullNames } of reposByOwner.values()) {
    await supersedeDuplicateFindings(db, [...repoFullNames], owner);
  }
}

async function supersedeDuplicateFindings(
  db: Pick<WorkerDb, 'transaction'>,
  repoFullNames: string[],
  owner: SecurityNotificationOwner
): Promise<void> {
  await db.transaction(async tx => {
    await supersedeDuplicateFindingsInRepositories(tx, { owner, repoFullNames });
  });
}

const notificationFindingSelection = {
  notificationId: security_finding_notifications.id,
  findingId: security_finding_notifications.finding_id,
  recipientUserId: security_finding_notifications.recipient_user_id,
  kind: security_finding_notifications.kind,
  status: security_finding_notifications.status,
  attemptCount: security_finding_notifications.attempt_count,
  ownedByOrganizationId: security_findings.owned_by_organization_id,
  ownedByUserId: security_findings.owned_by_user_id,
  repoFullName: security_findings.repo_full_name,
  findingStatus: security_findings.status,
  severity: security_findings.severity,
  slaDueAt: security_findings.sla_due_at,
  ignoredReason: security_findings.ignored_reason,
};

function selectNotificationFindings(db: WorkerDb) {
  return db
    .select(notificationFindingSelection)
    .from(security_finding_notifications)
    .innerJoin(
      security_findings,
      eq(security_findings.id, security_finding_notifications.finding_id)
    );
}

async function selectNotificationRows(
  db: WorkerDb,
  statuses: SecurityFindingNotificationStatus[],
  limit: number
): Promise<NotificationFindingRow[]> {
  return selectNotificationFindings(db)
    .where(inArray(security_finding_notifications.status, statuses))
    .orderBy(security_finding_notifications.created_at, security_finding_notifications.id)
    .limit(limit);
}

async function cancelIneligibleRows(
  db: WorkerDb,
  states: Map<OwnerKey, OwnerConfigState>,
  recipients: Map<OwnerKey, Set<string>>,
  now: Date
): Promise<number> {
  const rows = await selectNotificationRows(
    db,
    [SecurityFindingNotificationStatus.Pending],
    INELIGIBLE_EVALUATION_LIMIT
  );
  const cancellations = new Map<NotificationCancellationReason, string[]>();
  for (const row of rows) {
    const decision = classifyNotificationEligibility(row, states, recipients, now);
    if (decision.outcome !== 'cancel') continue;
    const ids = cancellations.get(decision.reason);
    if (ids) {
      ids.push(row.notificationId);
    } else {
      cancellations.set(decision.reason, [row.notificationId]);
    }
  }
  return cancelNotificationsByReason(db, cancellations);
}

async function cancelNotificationsByReason(
  db: WorkerDb,
  notificationIdsByReason: Map<NotificationCancellationReason, string[]>
): Promise<number> {
  let cancelled = 0;
  for (const [reason, notificationIds] of notificationIdsByReason) {
    if (notificationIds.length === 0) continue;
    const rows = await db
      .update(security_finding_notifications)
      .set({
        status: SecurityFindingNotificationStatus.Cancelled,
        claimed_at: null,
        error_message: reason,
        updated_at: sql`now()`,
      })
      .where(
        and(
          inArray(security_finding_notifications.id, notificationIds),
          inArray(security_finding_notifications.status, [...ACTIVE_NOTIFICATION_STATUSES])
        )
      )
      .returning({ id: security_finding_notifications.id });
    cancelled += rows.length;
  }
  return cancelled;
}

async function cancelNotification(
  db: WorkerDb,
  notificationId: string,
  reason: string
): Promise<number> {
  const rows = await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Cancelled,
      claimed_at: null,
      error_message: reason,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.id, notificationId),
        inArray(security_finding_notifications.status, [...ACTIVE_NOTIFICATION_STATUSES])
      )
    )
    .returning({ id: security_finding_notifications.id });
  return rows.length;
}

async function materializeSlaNotifications(
  db: WorkerDb,
  states: Map<OwnerKey, OwnerConfigState>,
  recipients: Map<OwnerKey, Set<string>>,
  now: Date,
  maxAttempts: number
): Promise<{
  materialized: number;
  reactivated: number;
  capReached: boolean;
  oldestEligibleSlaCandidateAgeMsByKind: SweepResult['oldestEligibleSlaCandidateAgeMsByKind'];
}> {
  const oldestEligibleSlaCandidateAgeMsByKind: SweepResult['oldestEligibleSlaCandidateAgeMsByKind'] =
    {};

  const eligibleOwners: Array<{
    key: OwnerKey;
    state: Extract<OwnerConfigState, { state: 'enabled' }>;
    recipientIds: Set<string>;
  }> = [];
  for (const [key, state] of states) {
    if (state.state !== 'enabled') continue;
    if (!state.policy.sla_enabled) continue;
    if (!state.policy.sla_notifications_enabled) continue;
    const recipientIds = recipients.get(key);
    if (!recipientIds || recipientIds.size === 0) continue;
    eligibleOwners.push({ key, state, recipientIds });
  }

  if (eligibleOwners.length === 0) {
    return {
      materialized: 0,
      reactivated: 0,
      capReached: false,
      oldestEligibleSlaCandidateAgeMsByKind,
    };
  }
  if (maxAttempts <= 0) {
    return {
      materialized: 0,
      reactivated: 0,
      capReached: true,
      oldestEligibleSlaCandidateAgeMsByKind,
    };
  }

  const nowIso = now.toISOString();
  const rotation = Math.floor(now.getTime() / (60 * 60 * 1000)) % eligibleOwners.length;
  const orderedOwners = [...eligibleOwners.slice(rotation), ...eligibleOwners.slice(0, rotation)];

  let materialized = 0;
  let reactivated = 0;
  let attempted = 0;
  let capReached = false;
  const cancelledIds: string[] = [];
  const missing: Array<{
    findingId: string;
    recipientUserId: string;
    kind: SlaNotificationKind;
  }> = [];

  for (
    let chunkStart = 0;
    chunkStart < orderedOwners.length;
    chunkStart += SLA_OWNER_QUERY_BATCH_SIZE
  ) {
    const remainingGlobalBeforeChunk = maxAttempts - attempted;
    if (remainingGlobalBeforeChunk <= 0) {
      capReached = true;
      break;
    }

    const chunkOwners = orderedOwners.slice(chunkStart, chunkStart + SLA_OWNER_QUERY_BATCH_SIZE);
    const orgOwnerPositions: number[] = [];
    const orgOrganizationIds: string[] = [];
    const orgRecipientUserIds: string[] = [];
    const orgWarningDays: number[] = [];
    const orgMinSeverityRanks: number[] = [];
    const userOwnerPositions: number[] = [];
    const userUserIds: string[] = [];
    const userRecipientUserIds: string[] = [];
    const userWarningDays: number[] = [];
    const userMinSeverityRanks: number[] = [];

    for (let ownerPosition = 0; ownerPosition < chunkOwners.length; ownerPosition++) {
      const orderedOwner = chunkOwners[ownerPosition];
      if (!orderedOwner) continue;
      const { state, recipientIds } = orderedOwner;
      const warningDays = state.policy.sla_notification_warning_days;
      const minSeverityRank = SECURITY_SEVERITY_RANKS[state.policy.sla_notification_min_severity];
      if (isOrganizationNotificationOwner(state.owner)) {
        for (const recipientUserId of recipientIds) {
          orgOwnerPositions.push(ownerPosition);
          orgOrganizationIds.push(state.owner.organizationId);
          orgRecipientUserIds.push(recipientUserId);
          orgWarningDays.push(warningDays);
          orgMinSeverityRanks.push(minSeverityRank);
        }
      } else {
        for (const recipientUserId of recipientIds) {
          userOwnerPositions.push(ownerPosition);
          userUserIds.push(state.owner.userId);
          userRecipientUserIds.push(recipientUserId);
          userWarningDays.push(warningDays);
          userMinSeverityRanks.push(minSeverityRank);
        }
      }
    }

    const orgKindSql = classifySlaNotificationKindSql({
      now: sql`${nowIso}`,
      slaDueAt: security_findings.sla_due_at,
      warningDays: sql`org_owner.warning_days`,
    });
    const userKindSql = classifySlaNotificationKindSql({
      now: sql`${nowIso}`,
      slaDueAt: security_findings.sla_due_at,
      warningDays: sql`user_owner.warning_days`,
    });
    const severityRankSql = getSecurityNotificationSeverityRankSql(security_findings.severity);
    const perOwnerCap = Math.min(
      MAX_SLA_MATERIALIZATION_PER_OWNER_PER_TICK,
      remainingGlobalBeforeChunk
    );
    const perOwnerLimit = perOwnerCap + 1;
    const remainingLimit = remainingGlobalBeforeChunk + 1;

    // Each owner's candidates are ranked and capped by a LATERAL scan ordered by `sla_due_at`,
    // which matches the open-SLA index and the SLA kind priority (every breach is due at or before
    // every warning), so the per-owner LIMIT bounds the rows read for each owner.
    const result = await db.execute<{
      findingId: string;
      recipientUserId: string;
      kind: SlaNotificationKind;
      notificationId: string | null;
      slaDueAt: string | Date;
      ownerPosition: number;
    }>(sql`
      WITH org_owners AS (
        SELECT
          org_owner.owner_position,
          org_owner.organization_id,
          org_owner.warning_days,
          org_owner.min_severity_rank,
          array_agg(org_owner.recipient_user_id ORDER BY org_owner.recipient_user_id) AS recipient_user_ids
        FROM unnest(
          ${sql.param(orgOwnerPositions)}::int[],
          ${sql.param(orgOrganizationIds)}::uuid[],
          ${sql.param(orgRecipientUserIds)}::text[],
          ${sql.param(orgWarningDays)}::int[],
          ${sql.param(orgMinSeverityRanks)}::int[]
        ) AS org_owner(owner_position, organization_id, recipient_user_id, warning_days, min_severity_rank)
        GROUP BY
          org_owner.owner_position,
          org_owner.organization_id,
          org_owner.warning_days,
          org_owner.min_severity_rank
      ),
      user_owners AS (
        SELECT
          user_owner.owner_position,
          user_owner.user_id,
          user_owner.warning_days,
          user_owner.min_severity_rank,
          array_agg(user_owner.recipient_user_id ORDER BY user_owner.recipient_user_id) AS recipient_user_ids
        FROM unnest(
          ${sql.param(userOwnerPositions)}::int[],
          ${sql.param(userUserIds)}::text[],
          ${sql.param(userRecipientUserIds)}::text[],
          ${sql.param(userWarningDays)}::int[],
          ${sql.param(userMinSeverityRanks)}::int[]
        ) AS user_owner(owner_position, user_id, recipient_user_id, warning_days, min_severity_rank)
        GROUP BY
          user_owner.owner_position,
          user_owner.user_id,
          user_owner.warning_days,
          user_owner.min_severity_rank
      ),
      org_candidates AS (
        SELECT
          org_owner.owner_position AS owner_position,
          candidate.finding_id,
          candidate.recipient_user_id,
          candidate.kind,
          candidate.notification_id,
          candidate.sla_due_at
        FROM org_owners org_owner
        CROSS JOIN LATERAL (
          SELECT
            ${security_findings.id} AS finding_id,
            recipient.recipient_user_id AS recipient_user_id,
            ${orgKindSql} AS kind,
            n.id AS notification_id,
            ${security_findings.sla_due_at} AS sla_due_at
          FROM ${security_findings}
          CROSS JOIN unnest(org_owner.recipient_user_ids) AS recipient(recipient_user_id)
          LEFT JOIN ${security_finding_notifications} n
            ON n.finding_id = ${security_findings.id}
           AND n.recipient_user_id = recipient.recipient_user_id
           AND n.kind = ${orgKindSql}
          WHERE ${security_findings.owned_by_organization_id} = org_owner.organization_id
            AND ${security_findings.status} = 'open'
            AND ${security_findings.sla_due_at} IS NOT NULL
            AND COALESCE(${security_findings.ignored_reason}, '') NOT LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN}
            AND ${severityRankSql} <= org_owner.min_severity_rank
            AND (${orgKindSql}) IS NOT NULL
            AND (n.id IS NULL OR n.status = ${CANCELLED_NOTIFICATION_STATUS_SQL})
          ORDER BY
            ${security_findings.sla_due_at},
            ${security_findings.id},
            recipient.recipient_user_id
          LIMIT ${perOwnerLimit}
        ) candidate
      ),
      user_candidates AS (
        SELECT
          user_owner.owner_position AS owner_position,
          candidate.finding_id,
          candidate.recipient_user_id,
          candidate.kind,
          candidate.notification_id,
          candidate.sla_due_at
        FROM user_owners user_owner
        CROSS JOIN LATERAL (
          SELECT
            ${security_findings.id} AS finding_id,
            recipient.recipient_user_id AS recipient_user_id,
            ${userKindSql} AS kind,
            n.id AS notification_id,
            ${security_findings.sla_due_at} AS sla_due_at
          FROM ${security_findings}
          CROSS JOIN unnest(user_owner.recipient_user_ids) AS recipient(recipient_user_id)
          LEFT JOIN ${security_finding_notifications} n
            ON n.finding_id = ${security_findings.id}
           AND n.recipient_user_id = recipient.recipient_user_id
           AND n.kind = ${userKindSql}
          WHERE ${security_findings.owned_by_user_id} = user_owner.user_id
            AND ${security_findings.status} = 'open'
            AND ${security_findings.sla_due_at} IS NOT NULL
            AND COALESCE(${security_findings.ignored_reason}, '') NOT LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN}
            AND ${severityRankSql} <= user_owner.min_severity_rank
            AND (${userKindSql}) IS NOT NULL
            AND (n.id IS NULL OR n.status = ${CANCELLED_NOTIFICATION_STATUS_SQL})
          ORDER BY
            ${security_findings.sla_due_at},
            ${security_findings.id},
            recipient.recipient_user_id
          LIMIT ${perOwnerLimit}
        ) candidate
      ),
      candidate_rows AS (
        SELECT owner_position, finding_id, recipient_user_id, kind, notification_id, sla_due_at
        FROM org_candidates
        UNION ALL
        SELECT owner_position, finding_id, recipient_user_id, kind, notification_id, sla_due_at
        FROM user_candidates
      )
      SELECT
        finding_id AS "findingId",
        recipient_user_id AS "recipientUserId",
        kind,
        notification_id AS "notificationId",
        sla_due_at AS "slaDueAt",
        owner_position AS "ownerPosition"
      FROM candidate_rows
      ORDER BY
        owner_position,
        sla_due_at,
        finding_id,
        recipient_user_id
      LIMIT ${remainingLimit}
    `);

    const rowsByOwner = new Map<
      number,
      Array<{
        findingId: string;
        recipientUserId: string;
        kind: SlaNotificationKind;
        notificationId: string | null;
        slaDueAt: string | Date;
      }>
    >();
    for (const row of result.rows) {
      const ownerPosition = Number(row.ownerPosition);
      const rows = rowsByOwner.get(ownerPosition);
      if (rows) {
        rows.push(row);
      } else {
        rowsByOwner.set(ownerPosition, [row]);
      }
    }

    for (let ownerPosition = 0; ownerPosition < chunkOwners.length; ownerPosition++) {
      const remainingGlobal = maxAttempts - attempted;
      if (remainingGlobal <= 0) {
        capReached = true;
        break;
      }

      const ownerCap = Math.min(MAX_SLA_MATERIALIZATION_PER_OWNER_PER_TICK, remainingGlobal);
      const ownerRows = rowsByOwner.get(ownerPosition) ?? [];
      const overflowed = ownerRows.length > ownerCap;
      const candidates = overflowed ? ownerRows.slice(0, ownerCap) : ownerRows;
      if (overflowed) capReached = true;

      const orderedOwner = chunkOwners[ownerPosition];
      if (orderedOwner) {
        for (const candidate of candidates) {
          const eligibleAt =
            candidate.kind === 'sla_breach'
              ? candidate.slaDueAt
              : calculateSlaWarningBoundary(
                  candidate.slaDueAt,
                  orderedOwner.state.policy.sla_notification_warning_days
                );
          recordOldestAge(
            oldestEligibleSlaCandidateAgeMsByKind,
            candidate.kind,
            getAgeMs(now, eligibleAt)
          );
          if (candidate.notificationId) {
            cancelledIds.push(candidate.notificationId);
          } else {
            missing.push({
              findingId: candidate.findingId,
              recipientUserId: candidate.recipientUserId,
              kind: candidate.kind,
            });
          }
        }
      }

      attempted += candidates.length;
    }
  }

  if (cancelledIds.length > 0) {
    const reactivatedRows = await db
      .update(security_finding_notifications)
      .set({
        status: SecurityFindingNotificationStatus.Pending,
        attempt_count: 0,
        next_attempt_at: nowIso,
        claimed_at: null,
        sent_at: null,
        error_message: null,
        updated_at: sql`now()`,
      })
      .where(
        and(
          inArray(security_finding_notifications.id, cancelledIds),
          eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Cancelled)
        )
      )
      .returning({ id: security_finding_notifications.id });
    reactivated += reactivatedRows.length;
  }

  if (missing.length > 0) {
    const inserted = await db
      .insert(security_finding_notifications)
      .values(
        missing.map(candidate => ({
          finding_id: candidate.findingId,
          recipient_user_id: candidate.recipientUserId,
          kind: candidate.kind,
          status: SecurityFindingNotificationStatus.Pending,
          next_attempt_at: nowIso,
        }))
      )
      .onConflictDoNothing()
      .returning({ id: security_finding_notifications.id });
    materialized += inserted.length;
  }

  return { materialized, reactivated, capReached, oldestEligibleSlaCandidateAgeMsByKind };
}

async function selectPendingDue(db: WorkerDb): Promise<NotificationFindingRow[]> {
  const organizationOwnerPrefix = sql.raw(`'${SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX}'`);
  const userOwnerPrefix = sql.raw(`'${SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX}'`);
  const ownerPartition = sql`COALESCE(${organizationOwnerPrefix} || ${security_findings.owned_by_organization_id}::text, ${userOwnerPrefix} || ${security_findings.owned_by_user_id})`;
  const kindPriority = sql`CASE ${security_finding_notifications.kind}
    WHEN 'sla_breach' THEN 0
    WHEN 'sla_warning' THEN 1
    ELSE 2
  END`;
  const ownerRank = sql`ROW_NUMBER() OVER (
    PARTITION BY ${ownerPartition}
    ORDER BY ${kindPriority}, ${security_finding_notifications.next_attempt_at}, ${security_finding_notifications.created_at}, ${security_finding_notifications.id}
  )`;

  return selectNotificationFindings(db)
    .where(
      and(
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Pending),
        lte(security_finding_notifications.next_attempt_at, sql`now()`)
      )
    )
    .orderBy(
      ownerRank,
      kindPriority,
      security_finding_notifications.next_attempt_at,
      security_finding_notifications.created_at,
      security_finding_notifications.id
    )
    .limit(PENDING_SELECTION_LIMIT);
}

async function claimNotification(db: WorkerDb, notificationId: string): Promise<boolean> {
  const rows = await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Sending,
      claimed_at: sql`now()`,
      error_message: null,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.id, notificationId),
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Pending),
        lte(security_finding_notifications.next_attempt_at, sql`now()`)
      )
    )
    .returning({ id: security_finding_notifications.id });
  return rows.length > 0;
}

export async function dispatchNotification(
  backendUrl: string,
  credential: DispatchCredential,
  notificationId: string
): Promise<EndpointResponse> {
  try {
    const response = await fetch(`${backendUrl}/api/internal/security-agent/notifications`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        [credential.header]: credential.value,
      },
      body: JSON.stringify({ notificationId }),
    });
    const body: unknown = await response.json().catch(() => null);
    const parsed = SecurityNotificationDispatchResponseSchema.safeParse(body);
    if (!parsed.success) {
      return { outcome: 'retryable_failure', reason: 'unexpected_response' };
    }
    if (response.status !== getSecurityNotificationDispatchStatus(parsed.data.outcome)) {
      return { outcome: 'retryable_failure', reason: 'unexpected_response' };
    }
    return parsed.data;
  } catch (error) {
    const reason =
      error instanceof DOMException && error.name === 'TimeoutError'
        ? 'endpoint_timeout'
        : 'provider_unavailable';
    return { outcome: 'retryable_failure', reason };
  }
}

function retryDelayMs(attemptCountAfterFailure: number, notificationId: string): number {
  const baseDelays = [60_000, 5 * 60_000, 30 * 60_000] as const;
  const base =
    baseDelays[Math.max(0, Math.min(attemptCountAfterFailure - 1, baseDelays.length - 1))];
  const jitterSeed = [...notificationId].reduce((acc, char) => acc + char.charCodeAt(0), 0);
  return base + (jitterSeed % 30_000);
}

async function markSent(db: WorkerDb, notificationId: string): Promise<void> {
  await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Sent,
      sent_at: sql`now()`,
      claimed_at: null,
      error_message: null,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.id, notificationId),
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending)
      )
    );
}

async function markDeferredInvalidPolicy(db: WorkerDb, notificationId: string): Promise<void> {
  await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Pending,
      claimed_at: null,
      error_message: 'invalid_notification_config',
      next_attempt_at: sql`now() + (${INVALID_POLICY_RETRY_DELAY_MINUTES} * interval '1 minute')`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.id, notificationId),
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending)
      )
    );
}

async function markFailure(
  db: WorkerDb,
  row: NotificationFindingRow,
  reason: string,
  permanent: boolean,
  now: Date
): Promise<'retried' | 'failed'> {
  const attemptCount = row.attemptCount + 1;
  if (permanent || attemptCount >= MAX_ATTEMPTS) {
    await db
      .update(security_finding_notifications)
      .set({
        status: SecurityFindingNotificationStatus.Failed,
        attempt_count: attemptCount,
        claimed_at: null,
        error_message: reason,
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(security_finding_notifications.id, row.notificationId),
          eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending)
        )
      );
    return 'failed';
  }

  await db
    .update(security_finding_notifications)
    .set({
      status: SecurityFindingNotificationStatus.Pending,
      attempt_count: attemptCount,
      claimed_at: null,
      error_message: reason,
      next_attempt_at: new Date(
        now.getTime() + retryDelayMs(attemptCount, row.notificationId)
      ).toISOString(),
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_finding_notifications.id, row.notificationId),
        eq(security_finding_notifications.status, SecurityFindingNotificationStatus.Sending)
      )
    );
  return 'retried';
}

async function dispatchPendingRows(
  db: WorkerDb,
  states: Map<OwnerKey, OwnerConfigState>,
  recipients: Map<OwnerKey, Set<string>>,
  backendUrl: string,
  credential: DispatchCredential,
  now: Date
): Promise<
  Pick<
    SweepResult,
    'processed' | 'sent' | 'retried' | 'failed' | 'deferred' | 'cancelled' | 'dispatchCapReached'
  >
> {
  const pendingRows = await selectPendingDue(db);
  const rowsToDispatch: NotificationFindingRow[] = [];
  const ownerDispatchCounts = new Map<OwnerKey, number>();
  let cancelled = 0;
  let dispatchCapReached = false;

  for (const row of pendingRows) {
    if (rowsToDispatch.length >= MAX_DISPATCH_PER_TICK) {
      dispatchCapReached = true;
      break;
    }
    const decision = classifyNotificationEligibility(row, states, recipients, now);
    if (decision.outcome === 'skip') continue;
    if (decision.outcome === 'cancel') {
      cancelled += await cancelNotification(db, row.notificationId, decision.reason);
      continue;
    }
    const owner = rowOwner(row);
    if (!owner) continue;
    const key = ownerKey(owner);
    const ownerDispatched = ownerDispatchCounts.get(key) ?? 0;
    if (ownerDispatched >= MAX_DISPATCH_PER_OWNER_PER_TICK) {
      dispatchCapReached = true;
      continue;
    }
    ownerDispatchCounts.set(key, ownerDispatched + 1);
    rowsToDispatch.push(row);
  }

  let sent = 0;
  let retried = 0;
  let failed = 0;
  let deferred = 0;

  for (let i = 0; i < rowsToDispatch.length; i += DISPATCH_CONCURRENCY) {
    const batch = rowsToDispatch.slice(i, i + DISPATCH_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async row => {
        const claimed = await claimNotification(db, row.notificationId);
        if (!claimed) return 'skipped' as const;
        const outcome = await dispatchNotification(backendUrl, credential, row.notificationId);
        switch (outcome.outcome) {
          case 'sent':
            await markSent(db, row.notificationId);
            return 'sent' as const;
          case 'cancelled':
            await cancelNotification(db, row.notificationId, outcome.reason);
            return 'cancelled' as const;
          case 'deferred':
            await markDeferredInvalidPolicy(db, row.notificationId);
            return 'deferred' as const;
          case 'retryable_failure':
            return markFailure(db, row, outcome.reason, false, now);
          case 'permanent_failure':
            return markFailure(db, row, outcome.reason, true, now);
        }
      })
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('[security-notifications] dispatch settle rejected', {
          errorType: result.reason instanceof Error ? result.reason.name : 'UnknownError',
        });
        failed += 1;
        continue;
      }
      if (result.value === 'sent') sent += 1;
      if (result.value === 'retried') retried += 1;
      if (result.value === 'failed') failed += 1;
      if (result.value === 'deferred') deferred += 1;
      if (result.value === 'cancelled') cancelled += 1;
    }
  }

  return {
    processed: rowsToDispatch.length,
    sent,
    retried,
    failed,
    deferred,
    cancelled,
    dispatchCapReached,
  };
}

/**
 * The legacy dispatch secret, read only by a development deployment outside the local stack
 * (`webInternalSender`), or null when it cannot be used; null skips dispatch for this tick and
 * the rest of the sweep still runs.
 * The `secrets-store` source keeps its optional, fail-soft read. Production pins the STS token, so
 * the shared secret is granted to no policy and an `sts` source reads nothing.
 */
async function readInternalSecret(env: SecurityNotificationSweepEnv): Promise<string | null> {
  const source = secretsSource(env);
  if (source === undefined) {
    console.warn('[security-notifications] SECRETS_SOURCE is malformed; skipping dispatch read');
    return null;
  }
  if (source === 'sts') return null;
  if (!env.INTERNAL_API_SECRET) return null;
  try {
    const secret = await env.INTERNAL_API_SECRET.get();
    return secret || null;
  } catch {
    return null;
  }
}

export async function runSecurityNotificationSweep(
  env: SecurityNotificationSweepEnv
): Promise<SweepResult> {
  const startedAt = Date.now();
  const empty = {
    recovered: 0,
    stagedRecovered: 0,
    cancelled: 0,
    materialized: 0,
    reactivated: 0,
    processed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    deferred: 0,
    dispatchCapReached: false,
    materializationCapReached: false,
    countsByKindAndStatus: [],
    oldestStagedAgeMsByKind: {},
    oldestPendingAgeMsByKind: {},
    oldestEligibleSlaCandidateAgeMsByKind: {},
    durationMs: 0,
  };

  if (!env.HYPERDRIVE?.connectionString) {
    console.warn('[security-notifications] HYPERDRIVE not bound; skipping');
    return { ...empty, durationMs: Date.now() - startedAt };
  }

  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const now = new Date();

  const recovered = await recoverStuckClaims(db);
  let stagedRecovered = 0;
  let cancelled = 0;
  let materialized = 0;
  let reactivated = 0;
  let materializationCapReached = false;
  let oldestEligibleSlaCandidateAgeMsByKind: SweepResult['oldestEligibleSlaCandidateAgeMsByKind'] =
    {};

  const states = await loadOwnerConfigStates(db);
  const recipients = await resolveRecipientsForEnabledOwners(db, states);

  const pendingCount = await countPendingNotifications(db, states);
  const admissionBudget = Math.max(0, MAX_PENDING_BACKLOG - pendingCount);

  const staged = await recoverStagedRows(db, states, recipients, now, admissionBudget);
  stagedRecovered = staged.stagedRecovered;
  cancelled += staged.cancelled;
  cancelled += await cancelIneligibleRows(db, states, recipients, now);

  const materialization = await materializeSlaNotifications(
    db,
    states,
    recipients,
    now,
    Math.max(0, admissionBudget - staged.stagedRecovered)
  );
  materialized = materialization.materialized;
  reactivated = materialization.reactivated;
  materializationCapReached = materialization.capReached;
  oldestEligibleSlaCandidateAgeMsByKind = materialization.oldestEligibleSlaCandidateAgeMsByKind;

  let processed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;
  let deferred = 0;
  let dispatchCapReached = false;

  const backendUrl = env.BACKEND_API_URL;
  // Read once per tick, before any row is claimed: an STS outage or refusal, or a missing
  // secret, skips the dispatch phase and spends no attempt. A tick's requests are bounded
  // (MAX_DISPATCH_PER_TICK in batches, each within DISPATCH_TIMEOUT_MS); a token that expires in
  // a pathologically slow tick is refused by the app and retried like any unexpected answer.
  const credential = backendUrl
    ? await webInternalCredential(
        webInternalSender(env, env.ENVIRONMENT === 'production'),
        STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
        {
          header: 'X-Internal-Secret',
          secret: () => readInternalSecret(env),
        },
        `${backendUrl}/api/internal/security-agent/notifications`,
        { brokerProof: () => stsBrokerProof(env) }
      )
    : undefined;
  if (!backendUrl || credential?.kind !== 'ready') {
    console.warn(
      '[security-notifications] BACKEND_API_URL or app credential missing; skipping dispatch'
    );
  } else {
    const dispatchResult = await dispatchPendingRows(
      db,
      states,
      recipients,
      backendUrl,
      credential,
      now
    );
    processed = dispatchResult.processed;
    sent = dispatchResult.sent;
    retried = dispatchResult.retried;
    failed = dispatchResult.failed;
    deferred = dispatchResult.deferred;
    cancelled += dispatchResult.cancelled;
    dispatchCapReached = dispatchResult.dispatchCapReached;
  }

  const backlog = await loadBacklogObservability(db, now);

  const result = {
    recovered,
    stagedRecovered,
    cancelled,
    materialized,
    reactivated,
    processed,
    sent,
    retried,
    failed,
    deferred,
    dispatchCapReached,
    materializationCapReached,
    ...backlog,
    oldestEligibleSlaCandidateAgeMsByKind,
    durationMs: Date.now() - startedAt,
  };
  console.info('[security-notifications] sweep completed', result);
  return result;
}
