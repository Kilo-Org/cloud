import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_snapshots,
  agent_briefing_preferences,
  agent_briefing_context_preferences,
  cli_sessions_v2,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { briefingListItemSchema, briefingReportSchema } from '@kilocode/app-shared/agent-briefing';
import { briefingFactsSchema, buildBriefingSnapshot } from './evidence';
import {
  briefingContextSettings,
  emptySummary,
  getBriefingPreferences,
  getBriefingReport,
  getBriefingSummaryStatus,
  listBriefings,
  openBriefingReport,
  requireBriefingContext,
  saveBriefingPreferences,
} from './store';

beforeEach(cleanupDbForTest);
async function fixture(organization = false) {
  const user = await insertTestUser();
  const org = organization ? await createTestOrganization('Snapshot context', user.id, 0) : null;
  const captured = new Date().toISOString();
  const [session] = await db
    .insert(cli_sessions_v2)
    .values({
      session_id: `ses_${crypto.randomUUID()}`,
      kilo_user_id: user.id,
      organization_id: org?.id ?? null,
      title: 'Captured title',
      status: 'idle',
      last_activity_at: captured,
    })
    .returning();
  if (!session) throw new Error('Missing session fixture');
  const facts = buildBriefingSnapshot([session]);
  const [row] = await db
    .insert(agent_briefing_snapshots)
    .values({
      kilo_user_id: user.id,
      context_key: org?.id ?? 'personal',
      organization_id: org?.id ?? null,
      timezone: 'UTC',
      language: 'en',
      local_date: captured.slice(0, 10),
      night_start_at: captured,
      cutoff_at: captured,
      morning_end_at: new Date(Date.now() + 3600_000).toISOString(),
      captured_at: captured,
      published_at: captured,
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      facts,
      summary: { ...emptySummary, status: 'ready', text: 'Captured private summary' },
    })
    .returning();
  if (!row) throw new Error('Missing snapshot fixture');
  return { user, org, session, row };
}
it('reads defaults without creating or mutating scheduling preferences', async () => {
  const user = await insertTestUser();
  const defaults = await getBriefingPreferences(user.id, 'Europe/Berlin', 'de');
  expect(defaults.contexts.every(context => !context.enabled)).toBe(true);
  expect(await db.select().from(agent_briefing_preferences)).toHaveLength(0);
  await saveBriefingPreferences(user.id, { timezone: 'UTC', language: 'en' });
  const before = await db.select().from(agent_briefing_preferences);
  await getBriefingPreferences(user.id, 'Europe/Berlin', 'de');
  expect(await db.select().from(agent_briefing_preferences)).toEqual(before);
  expect(before[0]?.next_run_at).toBeDefined();
});
it('uses initialTimezone only to initialize a missing preferences row', async () => {
  const user = await insertTestUser();
  await saveBriefingPreferences(user.id, {
    notificationsEnabled: true,
    initialTimezone: 'America/New_York',
  });
  const [created] = await db.select().from(agent_briefing_preferences);
  expect(created?.timezone).toBe('America/New_York');
  expect(created?.notifications_enabled).toBe(true);
  await saveBriefingPreferences(user.id, {
    timezone: 'Europe/Berlin',
    nightStart: '22:00',
    morningStart: '08:00',
    morningEnd: '12:00',
  });
  const [scheduled] = await db.select().from(agent_briefing_preferences);
  await saveBriefingPreferences(user.id, {
    notificationsEnabled: false,
    initialTimezone: 'Asia/Tokyo',
  });
  const [after] = await db.select().from(agent_briefing_preferences);
  expect(after).toMatchObject({
    timezone: 'Europe/Berlin',
    night_start: '22:00',
    morning_start: '08:00',
    morning_end: '12:00',
    notifications_enabled: false,
  });
  expect(after?.next_run_at).toBe(scheduled?.next_run_at);
});

it('preserves captured facts on reads when live metadata changes', async () => {
  const { user, session, row } = await fixture();
  await db
    .update(cli_sessions_v2)
    .set({
      title: 'Later title',
      status: 'error',
      briefing_excerpt: {
        messageId: 'later',
        completedAt: new Date().toISOString(),
        text: 'Later response',
      },
    })
    .where(eq(cli_sessions_v2.session_id, session.session_id));
  const report = await getBriefingReport(user.id, row.id);
  expect(report.sessions[0]?.title).toBe('Captured title');
  expect(report.sessions[0]?.status).toBe('idle');
  expect(report.capturedAt).toBe(new Date(row.captured_at).toISOString());
  expect((await db.select().from(agent_briefing_snapshots))[0]?.facts).toEqual(row.facts);
});
it.each(['delete', 'move'] as const)(
  'refuses an entire immutable report after source %s without refreshing facts',
  async action => {
    const { user, session, row } = await fixture();
    if (action === 'delete')
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, session.session_id));
    else {
      const org = await createTestOrganization('Other context', user.id, 0);
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: org.id })
        .where(eq(cli_sessions_v2.session_id, session.session_id));
    }
    await expect(getBriefingReport(user.id, row.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await listBriefings(user.id)).reports).toEqual([]);
    expect((await db.select().from(agent_briefing_snapshots))[0]?.facts).toEqual(row.facts);
  }
);
it('rejects membership revocation before disclosing summary or evidence', async () => {
  const { user, org, row } = await fixture(true);
  if (!org) throw new Error('Missing organization');
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, org.id));
  await expect(getBriefingReport(user.id, row.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await listBriefings(user.id)).reports).toEqual([]);
});
it('retains history after the morning window but refuses expired and foreign-owner reports', async () => {
  const { user, row } = await fixture();
  await db
    .update(agent_briefing_snapshots)
    .set({ morning_end_at: new Date(Date.now() - 3600_000).toISOString() })
    .where(eq(agent_briefing_snapshots.id, row.id));
  expect((await listBriefings(user.id)).reports).toHaveLength(1);
  expect((await listBriefings(user.id, { currentOnly: true })).reports).toHaveLength(0);
  const other = await insertTestUser();
  await expect(getBriefingReport(other.id, row.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await db
    .update(agent_briefing_snapshots)
    .set({ expires_at: new Date(Date.now() - 1).toISOString() })
    .where(eq(agent_briefing_snapshots.id, row.id));
  await expect(getBriefingReport(user.id, row.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('refuses stale captured evidence after a source moves away and back to the same context', async () => {
  const { user, session, row } = await fixture();
  const org = await createTestOrganization('Temporary context', user.id, 0);
  const boundary = new Date(Date.parse(row.captured_at) + 1000).toISOString();
  await db
    .update(cli_sessions_v2)
    .set({ organization_id: org.id, briefing_excerpt_scope_changed_at: boundary })
    .where(eq(cli_sessions_v2.session_id, session.session_id));
  await db
    .update(cli_sessions_v2)
    .set({ organization_id: null })
    .where(eq(cli_sessions_v2.session_id, session.session_id));
  await expect(getBriefingReport(user.id, row.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await listBriefings(user.id)).reports).toEqual([]);
  expect((await db.select().from(agent_briefing_snapshots))[0]?.facts).toEqual(row.facts);
});

it('reads only summary status and still checks captured sources', async () => {
  const { user, row } = await fixture();
  await db
    .update(agent_briefing_snapshots)
    .set({
      summary: { ...emptySummary, status: 'running', text: 'Private summary text' },
    })
    .where(eq(agent_briefing_snapshots.id, row.id));
  const authorize = jest.fn().mockResolvedValue(undefined);
  const select = jest.spyOn(db, 'select');
  try {
    await expect(getBriefingSummaryStatus(user.id, row.id, { authorize })).resolves.toEqual({
      status: 'running',
    });
    expect(select).toHaveBeenCalledTimes(2);
    const selection = select.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selection).toHaveProperty('status');
    expect(selection).toHaveProperty('membershipRole');
    expect(selection).toHaveProperty('facts');
    expect(selection).not.toHaveProperty('summary');
    expect(selection).not.toHaveProperty('text');
    expect(authorize).toHaveBeenCalledWith({
      context: { id: 'personal', organizationId: null, name: 'Personal' },
      membershipRole: null,
    });
  } finally {
    select.mockRestore();
  }
});

it.each(['delete', 'move'] as const)(
  'refuses summary status after a source %s without disclosing its state',
  async action => {
    const { user, session, row } = await fixture();
    if (action === 'delete')
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, session.session_id));
    else {
      const org = await createTestOrganization('Other context', user.id, 0);
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: org.id })
        .where(eq(cli_sessions_v2.session_id, session.session_id));
    }
    await expect(getBriefingSummaryStatus(user.id, row.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  }
);

it('returns NOT_FOUND for missing, foreign, unpublished and expired summary status reports', async () => {
  const { user, row } = await fixture();
  const other = await insertTestUser();
  const authorize = jest.fn().mockResolvedValue(undefined);
  for (const [userId, reportId] of [
    [user.id, crypto.randomUUID()],
    [other.id, row.id],
  ] as const) {
    await expect(getBriefingSummaryStatus(userId, reportId, { authorize })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  }
  await db
    .update(agent_briefing_snapshots)
    .set({ published_at: null })
    .where(eq(agent_briefing_snapshots.id, row.id));
  await expect(getBriefingSummaryStatus(user.id, row.id, { authorize })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await db
    .update(agent_briefing_snapshots)
    .set({ published_at: row.published_at, expires_at: new Date(Date.now() - 1).toISOString() })
    .where(eq(agent_briefing_snapshots.id, row.id));
  await expect(getBriefingSummaryStatus(user.id, row.id, { authorize })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  expect(authorize).not.toHaveBeenCalled();
});

it('returns FORBIDDEN for deleted organizations, revoked memberships and context mismatches', async () => {
  const authorize = jest.fn().mockResolvedValue(undefined);
  const revoked = await fixture(true);
  if (!revoked.org) throw new Error('Missing organization fixture');
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, revoked.org.id));
  await expect(
    getBriefingSummaryStatus(revoked.user.id, revoked.row.id, { authorize })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const deleted = await fixture(true);
  if (!deleted.org) throw new Error('Missing organization fixture');
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, deleted.org.id));
  await expect(
    getBriefingSummaryStatus(deleted.user.id, deleted.row.id, { authorize })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const mismatched = await fixture();
  await db
    .update(agent_briefing_snapshots)
    .set({ context_key: crypto.randomUUID() })
    .where(eq(agent_briefing_snapshots.id, mismatched.row.id));
  await expect(
    getBriefingSummaryStatus(mismatched.user.id, mismatched.row.id, { authorize })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  expect(authorize).not.toHaveBeenCalled();
});

it('opens an unread organization report in one pass and marks it read once', async () => {
  const { user, row } = await fixture(true);
  const select = jest.spyOn(db, 'select');
  const update = jest.spyOn(db, 'update');
  try {
    const result = await openBriefingReport(user.id, row.id);
    expect(select).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenCalledTimes(1);
    expect(result.readMarkFailed).toBe(false);
    expect(result.report.id).toBe(row.id);
    expect(result.report.readAt).toEqual(expect.any(String));
    const [stored] = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.id, row.id));
    expect(new Date(stored?.read_at ?? 0).toISOString()).toBe(result.report.readAt);
  } finally {
    select.mockRestore();
    update.mockRestore();
  }
});

it('keeps an already-read briefing timestamp without issuing a write', async () => {
  const { user, row } = await fixture();
  const originalReadAt = '2024-01-02T03:04:05.000Z';
  await db
    .update(agent_briefing_snapshots)
    .set({ read_at: originalReadAt })
    .where(eq(agent_briefing_snapshots.id, row.id));
  const update = jest.spyOn(db, 'update');
  try {
    const result = await openBriefingReport(user.id, row.id);
    expect(update).not.toHaveBeenCalled();
    expect(result).toEqual({
      report: expect.objectContaining({
        id: row.id,
        readAt: new Date(originalReadAt).toISOString(),
      }),
      readMarkFailed: false,
    });
  } finally {
    update.mockRestore();
  }
});

it('does not mark read before authorization succeeds and keeps source NOT_FOUND precedence', async () => {
  const { user, session, row } = await fixture();
  const update = jest.spyOn(db, 'update');
  try {
    await expect(
      openBriefingReport(user.id, row.id, {
        authorize: async () => {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
        },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(update).not.toHaveBeenCalled();

    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, session.session_id));
    await expect(
      openBriefingReport(user.id, row.id, {
        authorize: async () => {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
        },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(update).not.toHaveBeenCalled();
    const [stored] = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.id, row.id));
    expect(stored?.read_at).toBeNull();
  } finally {
    update.mockRestore();
  }
});

it('preserves the first writer timestamp when concurrent opens race the conditional update', async () => {
  const { user, row } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let arrived = 0;
  const authorize = async () => {
    arrived += 1;
    if (arrived === 2) release();
    await gate;
  };
  const [first, second] = await Promise.all([
    openBriefingReport(user.id, row.id, { authorize }),
    openBriefingReport(user.id, row.id, { authorize }),
  ]);
  expect(first.readMarkFailed).toBe(false);
  expect(second.readMarkFailed).toBe(false);
  expect(first.report.readAt).not.toBeNull();
  expect(second.report.readAt).toBe(first.report.readAt);
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, row.id));
  expect(new Date(stored?.read_at ?? 0).toISOString()).toBe(first.report.readAt);
});

it('returns the report with readMarkFailed when the read_at update fails', async () => {
  const { user, row } = await fixture();
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const update = jest.spyOn(db, 'update').mockImplementationOnce(() => {
    throw new Error('write failed');
  });
  try {
    const result = await openBriefingReport(user.id, row.id);
    expect(result.readMarkFailed).toBe(true);
    expect(result.report.readAt).toBeNull();
    expect(log).toHaveBeenCalledWith('Agent briefing read mark failed', { reportId: row.id });
  } finally {
    update.mockRestore();
    log.mockRestore();
  }
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, row.id));
  expect(stored?.read_at).toBeNull();
});

it('authorizes a bounded report page with one context query and one batched source query', async () => {
  const { user, row } = await fixture();
  await db.insert(agent_briefing_snapshots).values({
    ...row,
    id: crypto.randomUUID(),
    local_date: 'previous-occurrence',
    cutoff_at: new Date(Date.parse(row.cutoff_at) - 86400_000).toISOString(),
  });
  const select = jest.spyOn(db, 'select');
  try {
    expect((await listBriefings(user.id)).reports).toHaveLength(2);
    expect(select).toHaveBeenCalledTimes(3);
    select.mockClear();
    await getBriefingReport(user.id, row.id);
    expect(select).toHaveBeenCalledTimes(2);
  } finally {
    select.mockRestore();
  }
});

it('keeps server-derived report fields authoritative over extra stored facts keys', async () => {
  const { user, row } = await fixture();
  await db
    .update(agent_briefing_snapshots)
    .set({
      facts: {
        ...row.facts,
        id: 'forged-id',
        timezone: 'Pacific/Kiritimati',
        context: { id: 'forged-context', organizationId: null, name: 'Forged' },
        createdAt: '2000-01-01T00:00:00.000Z',
        summary: { ...emptySummary, status: 'disabled', text: 'Forged summary' },
      } as unknown as typeof row.facts,
    })
    .where(eq(agent_briefing_snapshots.id, row.id));
  const [report] = (await listBriefings(user.id)).reports;
  expect(report).toMatchObject({
    id: row.id,
    timezone: row.timezone,
    context: { id: 'personal', organizationId: null, name: 'Personal' },
    createdAt: new Date(row.created_at).toISOString(),
    summary: { status: 'ready', text: 'Captured private summary' },
  });
  expect(report).not.toHaveProperty('sessions');
  expect(report).not.toHaveProperty('sources');
  expect(report).not.toHaveProperty('coverage');
  expect(report).not.toHaveProperty('truncated');
  const fetched = await getBriefingReport(user.id, row.id);
  expect(fetched).toMatchObject({
    id: row.id,
    timezone: row.timezone,
    context: { id: 'personal', organizationId: null, name: 'Personal' },
    createdAt: new Date(row.created_at).toISOString(),
    summary: { status: 'ready', text: 'Captured private summary' },
  });
});

it('validates each returned report once and skips malformed stored facts row by row', async () => {
  const { user, row } = await fixture();
  await db.insert(agent_briefing_snapshots).values({
    ...row,
    id: crypto.randomUUID(),
    local_date: 'malformed-validation-occurrence',
    cutoff_at: new Date(Date.parse(row.cutoff_at) + 1000).toISOString(),
    facts: { scorecard: 'unparseable' } as unknown as typeof row.facts,
  });
  const listItemParse = jest.spyOn(briefingListItemSchema, 'parse');
  const listItemSafeParse = jest.spyOn(briefingListItemSchema, 'safeParse');
  const reportParse = jest.spyOn(briefingReportSchema, 'parse');
  const reportSafeParse = jest.spyOn(briefingReportSchema, 'safeParse');
  const factsParse = jest.spyOn(briefingFactsSchema, 'parse');
  const factsSafeParse = jest.spyOn(briefingFactsSchema, 'safeParse');
  try {
    const listed = await listBriefings(user.id);
    expect(listed.reports.map(report => report.id)).toEqual([row.id]);
    expect(listItemSafeParse).toHaveBeenCalledTimes(1);
    expect(listItemParse).not.toHaveBeenCalled();
    expect(reportSafeParse).not.toHaveBeenCalled();
    expect(reportParse).not.toHaveBeenCalled();
    expect(factsParse).not.toHaveBeenCalled();
    expect(factsSafeParse).not.toHaveBeenCalled();

    listItemSafeParse.mockClear();
    reportSafeParse.mockClear();
    reportParse.mockClear();
    await getBriefingReport(user.id, row.id);
    expect(listItemSafeParse).not.toHaveBeenCalled();
    expect(reportParse).toHaveBeenCalledTimes(1);
    expect(reportSafeParse).not.toHaveBeenCalled();
    expect(factsParse).not.toHaveBeenCalled();
    expect(factsSafeParse).not.toHaveBeenCalled();
  } finally {
    listItemSafeParse.mockRestore();
    listItemParse.mockRestore();
    reportParse.mockRestore();
    reportSafeParse.mockRestore();
    factsParse.mockRestore();
    factsSafeParse.mockRestore();
  }
});

it('skips malformed nested facts without failing the page and keeps valid rows', async () => {
  const { user, row } = await fixture();
  const validFacts = briefingFactsSchema.parse(row.facts);
  const session = validFacts.sessions[0];
  if (!session) throw new Error('Missing session facts');
  const source = validFacts.sources[0];
  if (!source) throw new Error('Missing source facts');
  const malformedFacts: unknown[] = [
    { ...validFacts, sessions: [null] },
    { ...validFacts, sessions: [{ ...session, sources: 'not-an-array' }] },
    { ...validFacts, sessions: [{ ...session, sessionId: 42 }] },
    { ...validFacts, sessions: [{ ...session, sources: [null] }] },
    { ...validFacts, sessions: [{ ...session, sources: [{ ...source, sessionId: 7 }] }] },
    { ...validFacts, sources: [{ ...source, sessionId: null }] },
    { ...validFacts, sources: 'not-an-array' },
    ['not-an-object'],
  ];
  for (const [index, facts] of malformedFacts.entries()) {
    await db.insert(agent_briefing_snapshots).values({
      ...row,
      id: crypto.randomUUID(),
      local_date: `malformed-facts-${index}`,
      cutoff_at: new Date(Date.parse(row.cutoff_at) + (index + 1) * 1000).toISOString(),
      facts: facts as typeof row.facts,
    });
  }
  const listed = await listBriefings(user.id);
  expect(listed.reports.map(report => report.id)).toEqual([row.id]);
});

it('does not authorize a source in another accessible context through the batched owner lookup', async () => {
  const { user, row } = await fixture();
  const org = await createTestOrganization('Other accessible context', user.id, 0);
  await db.insert(agent_briefing_snapshots).values({
    ...row,
    id: crypto.randomUUID(),
    context_key: org.id,
    organization_id: org.id,
  });
  const listed = await listBriefings(user.id);
  expect(listed.reports.map(report => report.id)).toEqual([row.id]);
});

it('skips an unparseable snapshot without hiding the rest of the page', async () => {
  const { user, row } = await fixture();
  await db.insert(agent_briefing_snapshots).values({
    ...row,
    id: crypto.randomUUID(),
    local_date: 'unparseable-occurrence',
    cutoff_at: new Date(Date.parse(row.cutoff_at) + 1000).toISOString(),
    facts: { scorecard: 'unparseable' } as unknown as typeof row.facts,
  });
  expect((await listBriefings(user.id)).reports.map(report => report.id)).toEqual([row.id]);
});

it('excludes quiet snapshots before limiting current reports while retaining quiet history', async () => {
  const { user, row } = await fixture();
  const [quiet] = await db
    .insert(agent_briefing_snapshots)
    .values({
      ...row,
      id: crypto.randomUUID(),
      local_date: 'quiet-occurrence',
      cutoff_at: new Date(Date.parse(row.cutoff_at) + 1000).toISOString(),
      facts: buildBriefingSnapshot([]),
      summary: { ...emptySummary, status: 'unavailable' },
    })
    .returning();
  if (!quiet) throw new Error('Missing quiet report');
  expect(
    (await listBriefings(user.id, { currentOnly: true, limit: 1 })).reports.map(report => report.id)
  ).toEqual([row.id]);
  expect((await listBriefings(user.id, { limit: 2 })).reports.map(report => report.id)).toEqual([
    quiet.id,
    row.id,
  ]);
});
it('reads context settings by primary key and reuses preloaded contexts', async () => {
  const { user, org } = await fixture(true);
  if (!org) throw new Error('Missing organization fixture');
  await db.insert(agent_briefing_context_preferences).values([
    {
      kilo_user_id: user.id,
      context_key: 'personal',
      enabled: false,
      model: 'personal-model',
    },
    {
      kilo_user_id: user.id,
      context_key: org.id,
      organization_id: org.id,
      enabled: true,
      model: 'organization-model',
    },
  ]);
  const select = jest.spyOn(db, 'select');
  try {
    const settings = await briefingContextSettings(user.id, org.id);
    expect(select).toHaveBeenCalledTimes(2);
    expect(settings).toEqual(
      expect.objectContaining({
        context: { id: org.id, organizationId: org.id, name: org.name },
        enabled: true,
        model: 'organization-model',
      })
    );
    select.mockClear();
    const contexts = [
      { id: 'personal', organizationId: null, name: 'Personal' },
      { id: org.id, organizationId: org.id, name: org.name },
    ];
    const reused = await briefingContextSettings(user.id, org.id, { contexts });
    expect(select).toHaveBeenCalledTimes(1);
    expect(reused).toEqual(
      expect.objectContaining({
        context: contexts[1],
        enabled: true,
        model: 'organization-model',
      })
    );
    select.mockClear();
    await expect(requireBriefingContext(user.id, org.id, { contexts })).resolves.toEqual(
      contexts[1]
    );
    expect(select).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
  }
});

it('normalizes uppercase organization IDs in tenant-scoped reads and context settings', async () => {
  const { user, org, row } = await fixture(true);
  if (!org) throw new Error('Missing organization fixture');
  const upper = org.id.toUpperCase();
  await db.insert(agent_briefing_context_preferences).values({
    kilo_user_id: user.id,
    context_key: org.id,
    organization_id: org.id,
    enabled: true,
    model: 'organization-model',
  });
  const preferences = await getBriefingPreferences(user.id, 'UTC', 'en', {
    kind: 'organization',
    organizationId: upper,
  });
  expect(preferences.contexts).toEqual([
    expect.objectContaining({
      context: { id: org.id, organizationId: org.id, name: org.name },
      enabled: true,
      model: 'organization-model',
    }),
  ]);
  await expect(briefingContextSettings(user.id, upper)).resolves.toMatchObject({
    context: { id: org.id, organizationId: org.id },
    enabled: true,
    model: 'organization-model',
  });
  await expect(requireBriefingContext(user.id, upper)).resolves.toMatchObject({ id: org.id });
  const listed = await listBriefings(user.id, { organizationId: upper });
  expect(listed.reports.map(report => report.id)).toEqual([row.id]);
});
it('dispatches preference queries concurrently and indexes context settings by key', async () => {
  const { user, org } = await fixture(true);
  if (!org) throw new Error('Missing organization fixture');
  await db.insert(agent_briefing_preferences).values({
    kilo_user_id: user.id,
    timezone: 'Europe/Berlin',
    language: 'de',
    next_run_at: new Date().toISOString(),
  });
  await db.insert(agent_briefing_context_preferences).values([
    {
      kilo_user_id: user.id,
      context_key: 'personal',
      enabled: true,
      model: 'personal-model',
    },
    {
      kilo_user_id: user.id,
      context_key: org.id,
      organization_id: org.id,
      enabled: true,
      model: 'organization-model',
    },
  ]);
  const select = jest.spyOn(db, 'select');
  try {
    const pending = getBriefingPreferences(user.id, 'UTC', 'en', {
      kind: 'organization',
      organizationId: org.id,
    });
    const dispatched = select.mock.calls.length;
    const preferences = await pending;
    expect(dispatched).toBe(3);
    expect(preferences.timezone).toBe('Europe/Berlin');
    expect(preferences.language).toBe('de');
    expect(preferences.contexts).toEqual([
      expect.objectContaining({
        context: { id: org.id, organizationId: org.id, name: org.name },
        enabled: true,
        model: 'organization-model',
      }),
    ]);
  } finally {
    select.mockRestore();
  }
});
