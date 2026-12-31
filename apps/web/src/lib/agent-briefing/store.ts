import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_preferences,
  agent_briefing_context_preferences,
  agent_briefing_snapshots,
  cli_sessions_v2,
  organizations,
  organization_memberships,
} from '@kilocode/db/schema';
import {
  briefingListItemSchema,
  briefingReportSchema,
  briefingSummaryStatusSchema,
  type briefingSummarySchema,
  DEFAULT_BRIEFING_SCHEDULE,
  DEFAULT_BRIEFING_MAX_DURATION_SECONDS,
  DEFAULT_BRIEFING_MAX_SPEND_MICRODOLLARS,
  type BriefingContext,
  type BriefingPreferences,
  type BriefingReport,
} from '@kilocode/app-shared/agent-briefing';
import {
  ORGANIZATION_SESSION_ACCESS_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { activeMembershipAccountCondition } from '@kilocode/worker-utils/organization-membership';
import { briefingFactsSchema, type BriefingFacts } from './evidence';
import { nextBriefingTime, validateBriefingSchedule } from './schedule';
const DEFAULT_BRIEFING_MODEL = '~deepseek/deepseek-flash-latest';
export type BriefingReportRow = typeof agent_briefing_snapshots.$inferSelect;
export const emptySummary = {
  status: 'disabled',
  text: null,
  model: null,
  costMicrodollars: 0,
  chargeStatus: 'settled',
  estimatedCostMicrodollars: null,
  startedAt: null,
  finishedAt: null,
  error: null,
} satisfies z.infer<typeof briefingSummarySchema>;

type BriefingSelector = Pick<typeof db, 'select'>;

export const personalBriefingContext: BriefingContext = {
  id: 'personal',
  organizationId: null,
  name: 'Personal',
};

/** Accessible briefing contexts for many users in one membership query. */
export async function briefingContextsByUsers(
  userIds: readonly string[],
  executor: BriefingSelector = db
): Promise<Map<string, BriefingContext[]>> {
  const uniqueIds = [...new Set(userIds)];
  const contexts = new Map<string, BriefingContext[]>();
  for (const userId of uniqueIds) {
    contexts.set(userId, [personalBriefingContext]);
  }
  if (!uniqueIds.length) return contexts;
  const rows = await executor
    .select({
      userId: organization_memberships.kilo_user_id,
      id: organizations.id,
      name: organizations.name,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        inArray(organization_memberships.kilo_user_id, uniqueIds)
      )
    )
    .where(
      and(
        isNull(organizations.deleted_at),
        activeMembershipAccountCondition(organization_memberships),
        inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES])
      )
    );
  for (const row of rows) {
    contexts.get(row.userId)?.push({
      id: row.id,
      organizationId: row.id,
      name: row.name,
    });
  }
  return contexts;
}

/**
 * The tenant a preferences read may expose: a delegated personal grant sees
 * only the personal context, an organization-bound credential only its own
 * organization. Absent for an ordinary first-party session (all contexts).
 */
export type BriefingTenantScope =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export async function briefingContexts(
  userId: string,
  tenant?: BriefingTenantScope
): Promise<BriefingContext[]> {
  if (tenant?.kind === 'personal') {
    return [personalBriefingContext];
  }
  const organizationId =
    tenant?.kind === 'organization' ? tenant.organizationId.toLowerCase() : undefined;
  const rows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, userId),
        organizationId ? eq(organization_memberships.organization_id, organizationId) : undefined
      )
    )
    .where(
      and(
        isNull(organizations.deleted_at),
        activeMembershipAccountCondition(organization_memberships),
        inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES]),
        organizationId ? eq(organizations.id, organizationId) : undefined
      )
    );
  return [
    personalBriefingContext,
    ...rows.map(row => ({ id: row.id, organizationId: row.id, name: row.name })),
  ];
}

export type BriefingOrganizationContext = {
  context: BriefingContext;
  membershipRole: OrganizationRole;
};

/**
 * Loads one accessible organization briefing context together with the
 * caller's direct membership role, so authorization can reuse the same read.
 */
export async function loadBriefingOrganizationContext(
  userId: string,
  organizationId: string
): Promise<BriefingOrganizationContext | null> {
  const canonicalOrganizationId = organizationId.toLowerCase();
  const [row] = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      role: organization_memberships.role,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, canonicalOrganizationId)
      )
    )
    .where(
      and(
        isNull(organizations.deleted_at),
        eq(organizations.id, canonicalOrganizationId),
        activeMembershipAccountCondition(organization_memberships),
        inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES])
      )
    );
  if (!row) return null;
  return {
    context: { id: row.id, organizationId: row.id, name: row.name },
    membershipRole: row.role,
  };
}
export async function requireBriefingContext(
  userId: string,
  organizationId?: string | null,
  options?: { contexts?: readonly BriefingContext[] }
): Promise<BriefingContext> {
  const contexts = options?.contexts ?? (await briefingContexts(userId));
  const context = contexts.find(
    value => value.organizationId === normalizeOrganizationId(organizationId)
  );
  if (!context)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  return context;
}
export type BriefingPreferencesRow = typeof agent_briefing_preferences.$inferSelect;
export type BriefingContextPreferenceRow = typeof agent_briefing_context_preferences.$inferSelect;

export type BriefingPreferencesState = {
  preferences: BriefingPreferencesRow | undefined;
  contexts: BriefingContext[];
  settings: BriefingContextPreferenceRow[];
};

export type BriefingContextSetting = {
  context: BriefingContext;
  enabled: boolean;
  model: string;
  maxDurationSeconds: number;
  maxSpendMicrodollars: number;
};

function normalizeOrganizationId(organizationId: string | null | undefined): string | null {
  return organizationId === undefined || organizationId === null
    ? null
    : organizationId.toLowerCase();
}

function tenantContextKey(tenant: BriefingTenantScope): string {
  return tenant.kind === 'personal' ? 'personal' : tenant.organizationId.toLowerCase();
}

export async function loadBriefingPreferencesState(
  userId: string,
  tenant?: BriefingTenantScope
): Promise<BriefingPreferencesState> {
  const [[row], accessibleContexts, settings] = await Promise.all([
    db
      .select()
      .from(agent_briefing_preferences)
      .where(eq(agent_briefing_preferences.kilo_user_id, userId)),
    briefingContexts(userId, tenant),
    db
      .select()
      .from(agent_briefing_context_preferences)
      .where(
        and(
          eq(agent_briefing_context_preferences.kilo_user_id, userId),
          tenant === undefined
            ? undefined
            : eq(agent_briefing_context_preferences.context_key, tenantContextKey(tenant))
        )
      ),
  ]);
  const contexts =
    tenant === undefined
      ? accessibleContexts
      : accessibleContexts.filter(context =>
          tenant.kind === 'personal'
            ? context.organizationId === null
            : context.organizationId === tenant.organizationId.toLowerCase()
        );
  return { preferences: row, contexts, settings };
}

export function briefingContextSettingFromState(
  state: BriefingPreferencesState,
  organizationId?: string | null
): BriefingContextSetting {
  const context = state.contexts.find(
    value => value.organizationId === normalizeOrganizationId(organizationId)
  );
  if (!context)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const setting = state.settings.find(value => value.context_key === context.id);
  return {
    context,
    enabled: setting?.enabled ?? false,
    model: setting?.model ?? DEFAULT_BRIEFING_MODEL,
    maxDurationSeconds: setting?.max_duration_seconds ?? DEFAULT_BRIEFING_MAX_DURATION_SECONDS,
    maxSpendMicrodollars:
      setting?.max_spend_microdollars ?? DEFAULT_BRIEFING_MAX_SPEND_MICRODOLLARS,
  };
}

export function formatBriefingPreferences(
  state: BriefingPreferencesState,
  timezone = 'UTC',
  language = 'en'
): BriefingPreferences {
  const { preferences: row, contexts, settings } = state;
  const settingsByContext = new Map(settings.map(setting => [setting.context_key, setting]));
  return {
    timezone: row?.timezone ?? timezone,
    nightStart: row?.night_start ?? DEFAULT_BRIEFING_SCHEDULE.nightStart,
    morningStart: row?.morning_start ?? DEFAULT_BRIEFING_SCHEDULE.morningStart,
    morningEnd: row?.morning_end ?? DEFAULT_BRIEFING_SCHEDULE.morningEnd,
    language: row?.language ?? language,
    notificationsEnabled: row?.notifications_enabled ?? false,
    defaultModel: DEFAULT_BRIEFING_MODEL,
    contexts: contexts.map(context => {
      const setting = settingsByContext.get(context.id);
      return {
        context,
        enabled: setting?.enabled ?? false,
        model: setting?.model ?? DEFAULT_BRIEFING_MODEL,
        maxDurationSeconds: setting?.max_duration_seconds ?? DEFAULT_BRIEFING_MAX_DURATION_SECONDS,
        maxSpendMicrodollars:
          setting?.max_spend_microdollars ?? DEFAULT_BRIEFING_MAX_SPEND_MICRODOLLARS,
      };
    }),
  };
}

export async function getBriefingPreferences(
  userId: string,
  timezone = 'UTC',
  language = 'en',
  tenant?: BriefingTenantScope
): Promise<BriefingPreferences> {
  const state = await loadBriefingPreferencesState(userId, tenant);
  return formatBriefingPreferences(state, timezone, language);
}
export async function saveBriefingPreferences(
  userId: string,
  input: Partial<
    Pick<
      BriefingPreferences,
      | 'timezone'
      | 'nightStart'
      | 'morningStart'
      | 'morningEnd'
      | 'language'
      | 'notificationsEnabled'
    >
  > & { initialTimezone?: string },
  tenant?: BriefingTenantScope
) {
  await db.transaction(async tx => {
    const initialTimezone = input.timezone ?? input.initialTimezone ?? 'UTC';
    await tx
      .insert(agent_briefing_preferences)
      .values({
        kilo_user_id: userId,
        timezone: initialTimezone,
        next_run_at: nextBriefingTime(
          input.morningStart ?? DEFAULT_BRIEFING_SCHEDULE.morningStart,
          initialTimezone,
          new Date()
        ).toISOString(),
      })
      .onConflictDoNothing();
    const [current] = await tx
      .select()
      .from(agent_briefing_preferences)
      .where(eq(agent_briefing_preferences.kilo_user_id, userId))
      .for('update');
    if (!current) throw new Error('Briefing preferences unavailable');
    const timezone = input.timezone ?? current.timezone;
    const nightStart = input.nightStart ?? current.night_start;
    const morningStart = input.morningStart ?? current.morning_start;
    const morningEnd = input.morningEnd ?? current.morning_end;
    try {
      validateBriefingSchedule({
        timezone,
        night_start: nightStart,
        morning_start: morningStart,
        morning_end: morningEnd,
      });
    } catch (error) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid schedule',
      });
    }
    const scheduleChanged =
      timezone !== current.timezone ||
      morningStart !== current.morning_start ||
      nightStart !== current.night_start ||
      morningEnd !== current.morning_end;
    await tx
      .update(agent_briefing_preferences)
      .set({
        timezone,
        night_start: nightStart,
        morning_start: morningStart,
        morning_end: morningEnd,
        language: input.language ?? current.language,
        notifications_enabled: input.notificationsEnabled ?? current.notifications_enabled,
        updated_at: new Date().toISOString(),
        ...(scheduleChanged
          ? { next_run_at: nextBriefingTime(morningStart, timezone, new Date()).toISOString() }
          : {}),
      })
      .where(eq(agent_briefing_preferences.kilo_user_id, userId));
  });
  return getBriefingPreferences(userId, 'UTC', 'en', tenant);
}
export async function briefingContextSettings(
  userId: string,
  organizationId?: string | null,
  options?: { contexts?: readonly BriefingContext[] }
): Promise<BriefingContextSetting> {
  const canonicalOrganizationId = normalizeOrganizationId(organizationId);
  const tenant: BriefingTenantScope = canonicalOrganizationId
    ? { kind: 'organization', organizationId: canonicalOrganizationId }
    : { kind: 'personal' };
  const [contexts, settings] = await Promise.all([
    options?.contexts ?? briefingContexts(userId, tenant),
    db
      .select()
      .from(agent_briefing_context_preferences)
      .where(
        and(
          eq(agent_briefing_context_preferences.kilo_user_id, userId),
          eq(agent_briefing_context_preferences.context_key, tenantContextKey(tenant))
        )
      ),
  ]);
  const context = contexts.find(value => value.organizationId === canonicalOrganizationId);
  if (!context)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const setting = settings[0];
  return {
    context,
    enabled: setting?.enabled ?? false,
    model: setting?.model ?? DEFAULT_BRIEFING_MODEL,
    maxDurationSeconds: setting?.max_duration_seconds ?? DEFAULT_BRIEFING_MAX_DURATION_SECONDS,
    maxSpendMicrodollars:
      setting?.max_spend_microdollars ?? DEFAULT_BRIEFING_MAX_SPEND_MICRODOLLARS,
  };
}
export type BriefingSourceSession = Pick<
  typeof cli_sessions_v2.$inferSelect,
  'session_id' | 'organization_id' | 'briefing_excerpt_scope_changed_at'
>;

export function briefingSourceIds(facts: Pick<BriefingFacts, 'sessions' | 'sources'>): string[] {
  return [
    ...new Set([
      ...facts.sessions.map(session => session.sessionId),
      ...facts.sources.map(source => source.sessionId),
      ...facts.sessions.flatMap(session => session.sources.map(source => source.sessionId)),
    ]),
  ];
}

async function sourceSessionsById(
  userId: string,
  ids: string[]
): Promise<Map<string, BriefingSourceSession>> {
  if (!ids.length) return new Map();
  const sessions = await db
    .select({
      session_id: cli_sessions_v2.session_id,
      organization_id: cli_sessions_v2.organization_id,
      briefing_excerpt_scope_changed_at: cli_sessions_v2.briefing_excerpt_scope_changed_at,
    })
    .from(cli_sessions_v2)
    .where(and(eq(cli_sessions_v2.kilo_user_id, userId), inArray(cli_sessions_v2.session_id, ids)));
  return new Map(sessions.map(session => [session.session_id, session]));
}

// All-or-nothing source-scope check: every captured source must still exist in the report's
// same context (not deleted or moved to another context, matched here by organization_id) and
// must not have had its excerpt scope changed (briefing_excerpt_scope_changed_at) after
// row.captured_at. If any source fails this check, the entire report is withheld (never
// partially disclosed or refreshed).
function sourcesRemainAccessible(
  row: Pick<BriefingReportRow, 'captured_at' | 'organization_id'>,
  ids: readonly string[],
  sessions: ReadonlyMap<string, BriefingSourceSession>
): boolean {
  const capturedAt = Date.parse(row.captured_at);
  return ids.every(id => {
    const session = sessions.get(id);
    return (
      session !== undefined &&
      session.organization_id === row.organization_id &&
      (session.briefing_excerpt_scope_changed_at === null ||
        Date.parse(session.briefing_excerpt_scope_changed_at) <= capturedAt)
    );
  });
}

/** Prefetches source-scope state for many (user, session) pairs in one query. */
export async function sourceSessionsByUserIds(
  userIds: readonly string[],
  ids: readonly string[]
): Promise<Map<string, Map<string, BriefingSourceSession>>> {
  const uniqueUserIds = [...new Set(userIds)];
  const uniqueIds = [...new Set(ids)];
  const byUser = new Map<string, Map<string, BriefingSourceSession>>();
  if (!uniqueUserIds.length || !uniqueIds.length) return byUser;
  const sessions = await db
    .select({
      kilo_user_id: cli_sessions_v2.kilo_user_id,
      session_id: cli_sessions_v2.session_id,
      organization_id: cli_sessions_v2.organization_id,
      briefing_excerpt_scope_changed_at: cli_sessions_v2.briefing_excerpt_scope_changed_at,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        inArray(cli_sessions_v2.kilo_user_id, uniqueUserIds),
        inArray(cli_sessions_v2.session_id, uniqueIds)
      )
    );
  for (const session of sessions) {
    let userSessions = byUser.get(session.kilo_user_id);
    if (!userSessions) {
      userSessions = new Map();
      byUser.set(session.kilo_user_id, userSessions);
    }
    userSessions.set(session.session_id, session);
  }
  return byUser;
}

export function briefingSourcesRemainAccessible(
  row: Pick<BriefingReportRow, 'captured_at' | 'organization_id'>,
  ids: readonly string[],
  sessions: ReadonlyMap<string, BriefingSourceSession> | undefined
): boolean {
  return (
    ids.length === 0 || (sessions !== undefined && sourcesRemainAccessible(row, ids, sessions))
  );
}

export async function assertBriefingSourcesAccessible(
  row: BriefingReportRow,
  options?: { contexts?: readonly BriefingContext[]; facts?: BriefingFacts }
) {
  const context = await requireBriefingContext(
    row.kilo_user_id,
    row.organization_id,
    options?.contexts ? { contexts: options.contexts } : undefined
  );
  if (context.id !== row.context_key)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const facts = options?.facts ?? briefingFactsSchema.parse(row.facts);
  const ids = briefingSourceIds(facts);
  const sessions = await sourceSessionsById(row.kilo_user_id, ids);
  if (!briefingSourcesRemainAccessible(row, ids, sessions))
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Briefing sources are no longer accessible',
    });
  return { context, facts };
}

export type BriefingSnapshotTarget = {
  contextKey: string;
  organizationId: string | null;
  organizationIsLive: boolean;
  membershipRole: (typeof organization_memberships.$inferSelect)['role'] | null;
};

/**
 * Lightweight ownership and authorization target for read/dismiss mutations:
 * selects only the context keys and the caller's direct organization session
 * access role, never snapshot facts, summaries, or source sessions.
 */
export async function getBriefingSnapshotTargets(
  userId: string,
  reportIds: readonly string[]
): Promise<Map<string, BriefingSnapshotTarget>> {
  const uniqueIds = [...new Set(reportIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: agent_briefing_snapshots.id,
      contextKey: agent_briefing_snapshots.context_key,
      organizationId: agent_briefing_snapshots.organization_id,
      liveOrganizationId: organizations.id,
      organizationDeletedAt: organizations.deleted_at,
      membershipRole: organization_memberships.role,
    })
    .from(agent_briefing_snapshots)
    .leftJoin(organizations, eq(organizations.id, agent_briefing_snapshots.organization_id))
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, agent_briefing_snapshots.organization_id),
        eq(organization_memberships.kilo_user_id, userId),
        activeMembershipAccountCondition(organization_memberships),
        inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES])
      )
    )
    .where(
      and(
        inArray(agent_briefing_snapshots.id, uniqueIds),
        eq(agent_briefing_snapshots.kilo_user_id, userId),
        isNotNull(agent_briefing_snapshots.published_at),
        gt(agent_briefing_snapshots.expires_at, new Date().toISOString())
      )
    );
  return new Map(
    rows.map((row): [string, BriefingSnapshotTarget] => [
      row.id.toLowerCase(),
      {
        contextKey: row.contextKey,
        organizationId: row.organizationId,
        organizationIsLive:
          row.organizationId === null ||
          (row.liveOrganizationId !== null && row.organizationDeletedAt === null),
        membershipRole: row.organizationId === null ? null : (row.membershipRole ?? null),
      },
    ])
  );
}

export async function getBriefingSnapshotTarget(
  userId: string,
  reportId: string
): Promise<BriefingSnapshotTarget> {
  const targets = await getBriefingSnapshotTargets(userId, [reportId]);
  const target = targets.get(reportId.toLowerCase());
  if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: 'Briefing not found' });
  return target;
}

type BriefingReportAuthorizationOptions = {
  authorize?: (access: {
    context: BriefingContext;
    membershipRole: OrganizationRole | null;
  }) => Promise<void>;
};

export async function getBriefingSummaryStatus(
  userId: string,
  reportId: string,
  options?: BriefingReportAuthorizationOptions
): Promise<z.infer<typeof briefingSummaryStatusSchema>> {
  const [row] = await db
    .select({
      capturedAt: agent_briefing_snapshots.captured_at,
      facts: agent_briefing_snapshots.facts,
      contextKey: agent_briefing_snapshots.context_key,
      organizationId: agent_briefing_snapshots.organization_id,
      liveOrganizationId: organizations.id,
      organizationName: organizations.name,
      organizationDeletedAt: organizations.deleted_at,
      membershipRole: organization_memberships.role,
      status: sql<string>`${agent_briefing_snapshots.summary}->>'status'`,
    })
    .from(agent_briefing_snapshots)
    .leftJoin(organizations, eq(organizations.id, agent_briefing_snapshots.organization_id))
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, agent_briefing_snapshots.organization_id),
        eq(organization_memberships.kilo_user_id, userId),
        activeMembershipAccountCondition(organization_memberships),
        inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES])
      )
    )
    .where(
      and(
        eq(agent_briefing_snapshots.id, reportId),
        eq(agent_briefing_snapshots.kilo_user_id, userId),
        gt(agent_briefing_snapshots.expires_at, new Date().toISOString()),
        isNotNull(agent_briefing_snapshots.published_at)
      )
    );
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Briefing not found' });
  const organizationId = normalizeOrganizationId(row.organizationId);
  let context: BriefingContext;
  let membershipRole: OrganizationRole | null;
  if (organizationId === null) {
    context = personalBriefingContext;
    membershipRole = null;
  } else {
    if (
      row.liveOrganizationId === null ||
      row.organizationDeletedAt !== null ||
      row.membershipRole === null
    )
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Briefing context is no longer accessible',
      });
    context = {
      id: row.liveOrganizationId,
      organizationId: row.liveOrganizationId,
      name: row.organizationName ?? '',
    };
    membershipRole = row.membershipRole;
  }
  if (context.id !== row.contextKey)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const authorization = options?.authorize?.({ context, membershipRole });
  // Prevent an authorization failure from surfacing as unhandled while the
  // source check below keeps its existing precedence.
  authorization?.catch(() => {});
  const ids = briefingSourceIds(briefingFactsSchema.parse(row.facts));
  const sessions = await sourceSessionsById(userId, ids);
  if (
    !briefingSourcesRemainAccessible(
      { captured_at: row.capturedAt, organization_id: row.organizationId },
      ids,
      sessions
    )
  )
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Briefing sources are no longer accessible',
    });
  await authorization;
  return briefingSummaryStatusSchema.parse({ status: row.status });
}

async function loadAuthorizedBriefingReport(
  userId: string,
  reportId: string,
  options?: BriefingReportAuthorizationOptions
): Promise<{ row: BriefingReportRow; report: BriefingReport }> {
  const [row] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(
      and(
        eq(agent_briefing_snapshots.id, reportId),
        eq(agent_briefing_snapshots.kilo_user_id, userId),
        gt(agent_briefing_snapshots.expires_at, new Date().toISOString()),
        isNotNull(agent_briefing_snapshots.published_at)
      )
    );
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Briefing not found' });
  const organizationId = normalizeOrganizationId(row.organization_id);
  let context: BriefingContext;
  let membershipRole: OrganizationRole | null;
  if (organizationId === null) {
    context = personalBriefingContext;
    membershipRole = null;
  } else {
    const access = await loadBriefingOrganizationContext(userId, organizationId);
    if (!access)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Briefing context is no longer accessible',
      });
    context = access.context;
    membershipRole = access.membershipRole;
  }
  if (context.id !== row.context_key)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const report = parseBriefingReport(row, context);
  const ids = briefingSourceIds(report);
  const authorization = options?.authorize?.({ context, membershipRole });
  // Prevent an authorization failure from surfacing as unhandled while the
  // source check below keeps its existing precedence.
  authorization?.catch(() => {});
  const sessions = await sourceSessionsById(userId, ids);
  if (!briefingSourcesRemainAccessible(row, ids, sessions))
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Briefing sources are no longer accessible',
    });
  await authorization;
  return { row, report };
}

export async function getBriefingReport(
  userId: string,
  reportId: string,
  options?: BriefingReportAuthorizationOptions
): Promise<BriefingReport> {
  const { report } = await loadAuthorizedBriefingReport(userId, reportId, options);
  return report;
}

export type OpenBriefingReportResult = {
  report: BriefingReport;
  readMarkFailed: boolean;
};

/**
 * Loads an authorized briefing and marks an unread snapshot as read in the
 * same pass. Already-read snapshots perform no write; a failed write returns
 * the loaded report with `readMarkFailed` so viewing is never blocked.
 */
export async function openBriefingReport(
  userId: string,
  reportId: string,
  options?: BriefingReportAuthorizationOptions
): Promise<OpenBriefingReportResult> {
  const { row, report } = await loadAuthorizedBriefingReport(userId, reportId, options);
  if (row.read_at !== null) {
    return { report, readMarkFailed: false };
  }
  try {
    const [updated] = await db
      .update(agent_briefing_snapshots)
      .set({ read_at: new Date().toISOString() })
      .where(
        and(
          eq(agent_briefing_snapshots.id, row.id),
          eq(agent_briefing_snapshots.kilo_user_id, userId),
          isNull(agent_briefing_snapshots.read_at)
        )
      )
      .returning({ read_at: agent_briefing_snapshots.read_at });
    if (updated?.read_at) {
      return {
        report: { ...report, readAt: new Date(updated.read_at).toISOString() },
        readMarkFailed: false,
      };
    }
    const [current] = await db
      .select({ read_at: agent_briefing_snapshots.read_at })
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.id, row.id));
    return {
      report: current?.read_at
        ? { ...report, readAt: new Date(current.read_at).toISOString() }
        : report,
      readMarkFailed: false,
    };
  } catch {
    console.error('Agent briefing read mark failed', { reportId: row.id });
    return { report, readMarkFailed: true };
  }
}

function briefingReportPayload(row: BriefingReportRow, context: BriefingContext) {
  const iso = (value: string) => new Date(value).toISOString();
  return {
    ...row.facts,
    id: row.id,
    createdAt: iso(row.created_at),
    capturedAt: iso(row.captured_at),
    timezone: row.timezone,
    context,
    localDate: row.local_date,
    nightStartAt: iso(row.night_start_at),
    cutoffAt: iso(row.cutoff_at),
    morningEndAt: iso(row.morning_end_at),
    publishedAt: row.published_at ? iso(row.published_at) : null,
    updatedAt: iso(row.updated_at),
    readAt: row.read_at ? iso(row.read_at) : null,
    dismissedAt: row.dismissed_at ? iso(row.dismissed_at) : null,
    summary: row.summary,
    expiresAt: iso(row.morning_end_at),
  };
}

function parseBriefingReport(row: BriefingReportRow, context: BriefingContext): BriefingReport {
  return briefingReportSchema.parse(briefingReportPayload(row, context));
}

type BriefingListItemRow = Pick<
  BriefingReportRow,
  | 'id'
  | 'created_at'
  | 'captured_at'
  | 'timezone'
  | 'context_key'
  | 'organization_id'
  | 'local_date'
  | 'night_start_at'
  | 'cutoff_at'
  | 'morning_end_at'
  | 'published_at'
  | 'dismissed_at'
  | 'summary'
> & {
  scorecard: unknown;
  sourceIds: string[] | null;
};

function briefingListItemPayload(row: BriefingListItemRow, context: BriefingContext) {
  const iso = (value: string) => new Date(value).toISOString();
  return {
    id: row.id,
    createdAt: iso(row.created_at),
    capturedAt: iso(row.captured_at),
    timezone: row.timezone,
    context,
    localDate: row.local_date,
    nightStartAt: iso(row.night_start_at),
    cutoffAt: iso(row.cutoff_at),
    morningEndAt: iso(row.morning_end_at),
    publishedAt: row.published_at ? iso(row.published_at) : null,
    dismissedAt: row.dismissed_at ? iso(row.dismissed_at) : null,
    scorecard: row.scorecard,
    summary: row.summary,
    expiresAt: iso(row.morning_end_at),
  };
}

/**
 * Extracts the deduplicated source session IDs from snapshot facts in SQL.
 * Returns NULL when any container or element is malformed so the row is
 * skipped without failing the whole page or selecting the facts blob.
 */
const briefingSourceIdsSql = sql<string[] | null>`case
  when jsonb_typeof(${agent_briefing_snapshots.facts}) is distinct from 'object' then null
  when jsonb_typeof(${agent_briefing_snapshots.facts}->'sessions') is distinct from 'array' then null
  when jsonb_typeof(${agent_briefing_snapshots.facts}->'sources') is distinct from 'array' then null
  when exists (
    select 1 from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sessions') as s(value)
    where jsonb_typeof(s.value) is distinct from 'object'
      or jsonb_typeof(s.value->'sessionId') is distinct from 'string'
      or jsonb_typeof(s.value->'sources') is distinct from 'array'
  ) then null
  when exists (
    select 1 from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sources') as src(value)
    where jsonb_typeof(src.value) is distinct from 'object'
      or jsonb_typeof(src.value->'sessionId') is distinct from 'string'
  ) then null
  when exists (
    select 1
    from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sessions') as s(value),
         jsonb_array_elements(s.value->'sources') as nested(value)
    where jsonb_typeof(nested.value) is distinct from 'object'
      or jsonb_typeof(nested.value->'sessionId') is distinct from 'string'
  ) then null
  else array(
    select distinct source_id from (
      select s.value->>'sessionId' as source_id
      from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sessions') as s(value)
      union
      select src.value->>'sessionId' as source_id
      from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sources') as src(value)
      union
      select nested.value->>'sessionId' as source_id
      from jsonb_array_elements(${agent_briefing_snapshots.facts}->'sessions') as s(value),
           jsonb_array_elements(s.value->'sources') as nested(value)
    ) ids
  )
end`;
export async function listBriefings(
  userId: string,
  input: {
    scope?: 'all' | 'personal' | 'organization';
    organizationId?: string;
    cursor?: string;
    limit?: number;
    currentOnly?: boolean;
  } = {},
  options?: { contexts?: readonly BriefingContext[] }
) {
  const contexts = new Map(
    (options?.contexts ?? (await briefingContexts(userId))).map(context => [context.id, context])
  );
  const organizationId = input.organizationId?.toLowerCase();
  if (organizationId && !contexts.has(organizationId))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Briefing context is no longer accessible' });
  const now = new Date().toISOString();
  const limit = Math.max(1, Math.min(30, Math.trunc(input.limit ?? 20)));
  const rows = await db
    .select({
      id: agent_briefing_snapshots.id,
      created_at: agent_briefing_snapshots.created_at,
      captured_at: agent_briefing_snapshots.captured_at,
      timezone: agent_briefing_snapshots.timezone,
      context_key: agent_briefing_snapshots.context_key,
      organization_id: agent_briefing_snapshots.organization_id,
      local_date: agent_briefing_snapshots.local_date,
      night_start_at: agent_briefing_snapshots.night_start_at,
      cutoff_at: agent_briefing_snapshots.cutoff_at,
      morning_end_at: agent_briefing_snapshots.morning_end_at,
      published_at: agent_briefing_snapshots.published_at,
      dismissed_at: agent_briefing_snapshots.dismissed_at,
      summary: agent_briefing_snapshots.summary,
      scorecard: sql<unknown>`${agent_briefing_snapshots.facts}->'scorecard'`,
      sourceIds: briefingSourceIdsSql,
    })
    .from(agent_briefing_snapshots)
    .where(
      and(
        eq(agent_briefing_snapshots.kilo_user_id, userId),
        inArray(agent_briefing_snapshots.context_key, [...contexts.keys()]),
        input.scope === 'personal'
          ? isNull(agent_briefing_snapshots.organization_id)
          : organizationId
            ? eq(agent_briefing_snapshots.organization_id, organizationId)
            : undefined,
        isNotNull(agent_briefing_snapshots.published_at),
        gt(agent_briefing_snapshots.expires_at, now),
        input.currentOnly
          ? and(
              gt(agent_briefing_snapshots.morning_end_at, now),
              isNull(agent_briefing_snapshots.dismissed_at),
              sql`case
                when jsonb_typeof(${agent_briefing_snapshots.facts}->'scorecard') = 'object'
                  and jsonb_typeof(${agent_briefing_snapshots.facts}->'scorecard'->'sessions') = 'number'
                then (${agent_briefing_snapshots.facts}->'scorecard'->>'sessions')::numeric > 0
                else false
              end`
            )
          : undefined,
        input.cursor
          ? sql`(${agent_briefing_snapshots.cutoff_at}, ${agent_briefing_snapshots.id}) < (SELECT cutoff_at, id FROM agent_briefing_snapshots WHERE id = ${input.cursor} AND kilo_user_id = ${userId})`
          : undefined
      )
    )
    .orderBy(desc(agent_briefing_snapshots.cutoff_at), desc(agent_briefing_snapshots.id))
    .limit(limit + 1);
  const candidates = rows.slice(0, limit).flatMap(row => {
    const context = contexts.get(row.context_key);
    if (!context || context.organizationId !== row.organization_id) return [];
    if (row.sourceIds === null) return [];
    const parsed = briefingListItemSchema.safeParse(briefingListItemPayload(row, context));
    if (!parsed.success) return [];
    return [{ row, report: parsed.data, ids: row.sourceIds }];
  });
  const ids = [...new Set(candidates.flatMap(candidate => candidate.ids))];
  const sessions = await sourceSessionsById(userId, ids);
  const reports = candidates
    .filter(candidate => sourcesRemainAccessible(candidate.row, candidate.ids, sessions))
    .map(candidate => candidate.report);
  return { reports, nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null };
}
