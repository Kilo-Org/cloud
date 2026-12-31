import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_context_preferences,
  agent_briefing_preferences,
  agent_briefing_snapshots,
  cli_sessions_v2,
  organization_memberships,
  organization_service_accounts,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { eq } from 'drizzle-orm';
import { briefingListItemSchema, briefingReportSchema } from '@kilocode/app-shared/agent-briefing';
import { briefingFactsSchema, buildBriefingSnapshot } from '@/lib/agent-briefing/evidence';
import { emptySummary } from '@/lib/agent-briefing/store';
import { verifyBriefingEstimate } from '@/lib/agent-briefing/summary';
import { agentBriefingRouter } from './agent-briefing-router';

const mockResolveEffectiveOrganizationSsoPolicies = jest.fn<Promise<unknown>, unknown[]>();

jest.mock('@/lib/agent-briefing/summary', () => ({
  estimateBriefingSummary: jest.fn().mockResolvedValue({ canGenerate: true }),
  verifyBriefingEstimate: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
  };
});

const actualResolveEffectiveOrganizationSsoPolicies = jest.requireActual<{
  resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) => Promise<unknown>;
}>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
).resolveEffectiveOrganizationSsoPolicies;

beforeEach(async () => {
  await cleanupDbForTest();
  mockResolveEffectiveOrganizationSsoPolicies.mockReset();
  mockResolveEffectiveOrganizationSsoPolicies.mockImplementation((...args: unknown[]) =>
    actualResolveEffectiveOrganizationSsoPolicies(...args)
  );
});

async function insertBriefingReport(options: {
  userId: string;
  organizationId: string | null;
  cutoffAt: string;
  localDate: string;
}) {
  const [row] = await db
    .insert(agent_briefing_snapshots)
    .values({
      kilo_user_id: options.userId,
      context_key: options.organizationId ?? 'personal',
      organization_id: options.organizationId,
      timezone: 'UTC',
      language: 'en',
      local_date: options.localDate,
      night_start_at: options.cutoffAt,
      cutoff_at: options.cutoffAt,
      morning_end_at: new Date(Date.now() + 3600_000).toISOString(),
      captured_at: options.cutoffAt,
      published_at: options.cutoffAt,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      facts: buildBriefingSnapshot([]),
      summary: { ...emptySummary, status: 'ready', text: 'Briefing report' },
    })
    .returning();
  if (!row) throw new Error('Missing briefing snapshot fixture');
  return row;
}

async function addSsoDomain(organizationId: string, domain: string) {
  await db.insert(organization_sso_domains).values({ organization_id: organizationId, domain });
}
it('reads context settings without opting in or initializing a schedule', async () => {
  const user = await insertTestUser();
  const preferences = await agentBriefingRouter
    .createCaller({ user })
    .preferences({ timezone: 'Europe/Berlin', language: 'de' });
  expect(preferences.timezone).toBe('Europe/Berlin');
  expect(preferences.contexts[0]?.enabled).toBe(false);
  expect(await db.select().from(agent_briefing_preferences)).toHaveLength(0);
  expect(await db.select().from(agent_briefing_context_preferences)).toHaveLength(0);
});
it('schedules only through an explicit settings mutation and validates the whole overnight window', async () => {
  const user = await insertTestUser();
  const caller = agentBriefingRouter.createCaller({ user });
  await expect(
    caller.updatePreferences({ nightStart: '08:00', morningStart: '08:00' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await db.select().from(agent_briefing_preferences)).toHaveLength(0);
  await caller.updatePreferences({
    timezone: 'UTC',
    nightStart: '22:00',
    morningStart: '08:00',
    morningEnd: '12:00',
  });
  const [row] = await db.select().from(agent_briefing_preferences);
  expect(new Date(row?.next_run_at ?? '').getUTCHours()).toBe(8);
});

it('refuses account-wide preference changes from a tenant-bound credential', async () => {
  const user = await insertTestUser();
  for (const scope of [
    { utsPersonalScopeOnly: true as const },
    { signedOrganizationId: crypto.randomUUID() },
  ]) {
    await expect(
      agentBriefingRouter.createCaller({ user, ...scope }).updatePreferences({ timezone: 'UTC' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(await db.select().from(agent_briefing_preferences)).toHaveLength(0);
});
it('requires a reviewed cost disclosure before enabling a paid scheduled context', async () => {
  const user = await insertTestUser();
  await expect(
    agentBriefingRouter.createCaller({ user }).updateContextPreferences({ enabled: true })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await db.select().from(agent_briefing_context_preferences)).toHaveLength(0);
});
it('disables only the chosen context and clears live excerpts without changing source scope', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Separate scope', user.id, 0);
  const completedAt = new Date(Date.now() - 60_000).toISOString();
  await db.insert(agent_briefing_context_preferences).values([
    { kilo_user_id: user.id, context_key: 'personal', enabled: true, model: 'test/model' },
    {
      kilo_user_id: user.id,
      context_key: org.id,
      organization_id: org.id,
      enabled: true,
      model: 'test/model',
    },
  ]);
  await db.insert(cli_sessions_v2).values([
    {
      session_id: 'ses_personal',
      kilo_user_id: user.id,
      briefing_excerpt: { messageId: 'done', completedAt, text: 'Personal final' },
    },
    {
      session_id: 'ses_org',
      kilo_user_id: user.id,
      organization_id: org.id,
      briefing_excerpt: { messageId: 'done', completedAt, text: 'Organization final' },
    },
  ]);
  await agentBriefingRouter.createCaller({ user }).updateContextPreferences({ enabled: false });
  const sessions = await db.select().from(cli_sessions_v2);
  expect(
    sessions.find(session => session.session_id === 'ses_personal')?.briefing_excerpt
  ).toBeNull();
  expect(
    sessions.find(session => session.session_id === 'ses_personal')
      ?.briefing_excerpt_scope_changed_at
  ).toBeNull();
  expect(sessions.find(session => session.session_id === 'ses_org')?.briefing_excerpt?.text).toBe(
    'Organization final'
  );
  const settings = await db.select().from(agent_briefing_context_preferences);
  expect(settings.find(setting => setting.context_key === org.id)?.enabled).toBe(true);
  expect(settings.find(setting => setting.context_key === 'personal')?.enabled).toBe(false);
});
it('normalizes uppercase organization IDs for tenant preferences and context updates', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Uppercase briefing scope', user.id, 0);
  const upper = org.id.toUpperCase();
  await agentBriefingRouter
    .createCaller({ user, signedOrganizationId: upper })
    .updateContextPreferences({ organizationId: upper, enabled: false });
  const contexts = await db
    .select()
    .from(agent_briefing_context_preferences)
    .where(eq(agent_briefing_context_preferences.kilo_user_id, user.id));
  expect(contexts).toEqual([
    expect.objectContaining({
      context_key: org.id,
      organization_id: org.id,
      enabled: false,
    }),
  ]);
  const preferences = await agentBriefingRouter
    .createCaller({ user, signedOrganizationId: upper })
    .preferences();
  expect(preferences.contexts).toEqual([
    expect.objectContaining({
      context: expect.objectContaining({ id: org.id, organizationId: org.id }),
    }),
  ]);
});

it('re-reads the committed preferences row when the transaction has no returning row', async () => {
  const user = await insertTestUser();
  jest.mocked(verifyBriefingEstimate).mockImplementationOnce(async () => {
    await db.insert(agent_briefing_preferences).values({
      kilo_user_id: user.id,
      timezone: 'Europe/Berlin',
      language: 'de',
      next_run_at: new Date().toISOString(),
    });
  });
  const preferences = await agentBriefingRouter
    .createCaller({ user })
    .updateContextPreferences({ enabled: true, estimateToken: 'reviewed-cost-estimate' });
  expect(preferences).toMatchObject({ timezone: 'Europe/Berlin', language: 'de' });
});

it('persists the language sent with updateContextPreferences when the preferences row exists', async () => {
  const user = await insertTestUser();
  await db.insert(agent_briefing_preferences).values({
    kilo_user_id: user.id,
    timezone: 'UTC',
    language: 'en',
    next_run_at: new Date().toISOString(),
  });
  const preferences = await agentBriefingRouter
    .createCaller({ user })
    .updateContextPreferences({ organizationId: undefined, enabled: false, language: 'de' });
  const [row] = await db
    .select()
    .from(agent_briefing_preferences)
    .where(eq(agent_briefing_preferences.kilo_user_id, user.id));
  expect(row?.language).toBe('de');
  expect(preferences.language).toBe('de');
});
it('keeps tenant-bound context updates out of account-wide preferences', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Delegated briefing scope', user.id, 0);
  await agentBriefingRouter
    .createCaller({ user })
    .updatePreferences({ language: 'en', timezone: 'UTC' });

  await agentBriefingRouter
    .createCaller({ user, signedOrganizationId: org.id })
    .updateContextPreferences({
      organizationId: org.id,
      enabled: false,
      language: 'de',
      timezone: 'Europe/Berlin',
      model: 'test/model',
    });

  const [account] = await db
    .select()
    .from(agent_briefing_preferences)
    .where(eq(agent_briefing_preferences.kilo_user_id, user.id));
  expect(account).toMatchObject({ language: 'en', timezone: 'UTC' });
  const contexts = await db
    .select()
    .from(agent_briefing_context_preferences)
    .where(eq(agent_briefing_context_preferences.kilo_user_id, user.id));
  expect(contexts).toEqual([
    expect.objectContaining({ organization_id: org.id, model: 'test/model' }),
  ]);
});

it('initializes a default schedule for a fresh tenant-bound enable without adopting input preferences', async () => {
  const user = await insertTestUser();
  const caller = agentBriefingRouter.createCaller({ user, utsPersonalScopeOnly: true });
  const enabledAt = Date.now();
  const result = await caller.updateContextPreferences({
    enabled: true,
    estimateToken: 'reviewed-cost-estimate',
    language: 'de',
    timezone: 'Europe/Berlin',
  });

  expect(result.contexts[0]?.enabled).toBe(true);
  const [schedule] = await db.select().from(agent_briefing_preferences);
  expect(schedule).toMatchObject({ kilo_user_id: user.id, language: 'en', timezone: 'UTC' });
  expect(Date.parse(schedule?.next_run_at ?? '')).toBeGreaterThan(enabledAt);
});

it('clears only the signed organization excerpts when a delegated caller disables a context', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Delegated excerpt scope', user.id, 0);
  const excerpt = { messageId: 'done', completedAt: new Date().toISOString(), text: 'Final' };
  await db.insert(cli_sessions_v2).values([
    { session_id: 'ses_personal', kilo_user_id: user.id, briefing_excerpt: excerpt },
    {
      session_id: 'ses_org',
      kilo_user_id: user.id,
      organization_id: org.id,
      briefing_excerpt: excerpt,
    },
  ]);

  await agentBriefingRouter
    .createCaller({ user, signedOrganizationId: org.id })
    .updateContextPreferences({ organizationId: org.id, enabled: false });

  const sessions = await db.select().from(cli_sessions_v2);
  expect(sessions.find(session => session.session_id === 'ses_org')?.briefing_excerpt).toBeNull();
  expect(sessions.find(session => session.session_id === 'ses_personal')?.briefing_excerpt).toEqual(
    excerpt
  );
});

it('leaves sessions without a briefing excerpt untouched when disabling briefings', async () => {
  const user = await insertTestUser();
  const staleUpdatedAt = '2020-01-01T00:00:00.000Z';
  await db.insert(cli_sessions_v2).values([
    {
      session_id: 'ses_without_excerpt',
      kilo_user_id: user.id,
      briefing_excerpt: null,
      updated_at: staleUpdatedAt,
    },
    {
      session_id: 'ses_with_excerpt',
      kilo_user_id: user.id,
      briefing_excerpt: { messageId: 'done', completedAt: staleUpdatedAt, text: 'Final' },
      updated_at: staleUpdatedAt,
    },
  ]);

  await agentBriefingRouter.createCaller({ user }).updateContextPreferences({ enabled: false });

  const sessions = await db.select().from(cli_sessions_v2);
  const untouched = sessions.find(session => session.session_id === 'ses_without_excerpt');
  expect(new Date(untouched?.updated_at ?? 0).toISOString()).toBe(staleUpdatedAt);
  const cleared = sessions.find(session => session.session_id === 'ses_with_excerpt');
  expect(cleared?.briefing_excerpt).toBeNull();
  expect(new Date(cleared?.updated_at ?? 0).toISOString()).not.toBe(staleUpdatedAt);
});

it('reads and dismisses organization reports without loading facts or source sessions', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Lightweight briefing target', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'lightweight-day',
  });
  const caller = agentBriefingRouter.createCaller({ user });
  await expect(caller.read({ reportId: report.id })).resolves.toEqual({ success: true });
  await expect(caller.dismiss({ reportId: report.id })).resolves.toEqual({ success: true });
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(stored?.read_at).not.toBeNull();
  expect(stored?.dismissed_at).not.toBeNull();
});

it('opens an unread organization report in one pass and leaves already-read timestamps alone', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Single-pass briefing target', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'single-pass-day',
  });
  const caller = agentBriefingRouter.createCaller({ user });
  const select = jest.spyOn(db, 'select');
  const update = jest.spyOn(db, 'update');
  let firstReadAt: string | null = null;
  try {
    const first = await caller.open({ reportId: report.id });
    firstReadAt = first.report.readAt;
    expect(first.readMarkFailed).toBe(false);
    expect(firstReadAt).toEqual(expect.any(String));
    expect(select).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);

    select.mockClear();
    update.mockClear();
    const second = await caller.open({ reportId: report.id });
    expect(second.readMarkFailed).toBe(false);
    expect(second.report.readAt).toBe(firstReadAt);
    expect(select).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
    update.mockRestore();
  }
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(new Date(stored?.read_at ?? 0).toISOString()).toBe(firstReadAt);
});

it('refuses SSO-denied, outsider, and revoked-membership opens without marking read', async () => {
  const user = await insertTestUser();
  const otherUser = await insertTestUser();
  const org = await createTestOrganization('Open denied org', user.id, 0);
  await addSsoDomain(org.id, 'open-denied-sso.example');
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'open-denied-day',
  });
  const update = jest.spyOn(db, 'update');
  try {
    await expect(
      agentBriefingRouter.createCaller({ user, browserSso: {} }).open({ reportId: report.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      agentBriefingRouter
        .createCaller({ user, signedOrganizationId: crypto.randomUUID() })
        .open({ reportId: report.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      agentBriefingRouter.createCaller({ user: otherUser }).open({ reportId: report.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, org.id));
    await expect(
      agentBriefingRouter.createCaller({ user }).open({ reportId: report.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(update).not.toHaveBeenCalled();
  } finally {
    update.mockRestore();
  }
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(stored?.read_at).toBeNull();
});

it('refuses a deleted-source open without marking read', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Open source org', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'open-deleted-source-day',
  });
  const [session] = await db
    .insert(cli_sessions_v2)
    .values({
      session_id: `ses_${crypto.randomUUID()}`,
      kilo_user_id: user.id,
      organization_id: org.id,
      title: 'Captured session',
      status: 'idle',
      last_activity_at: report.captured_at,
    })
    .returning();
  if (!session) throw new Error('Missing session fixture');
  await db
    .update(agent_briefing_snapshots)
    .set({ facts: buildBriefingSnapshot([session]) })
    .where(eq(agent_briefing_snapshots.id, report.id));
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, session.session_id));

  const update = jest.spyOn(db, 'update');
  try {
    await expect(
      agentBriefingRouter.createCaller({ user }).open({ reportId: report.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(update).not.toHaveBeenCalled();
  } finally {
    update.mockRestore();
  }
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(stored?.read_at).toBeNull();
});

it('returns the opened report with readMarkFailed when the read_at update fails', async () => {
  const user = await insertTestUser();
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'open-write-failure-day',
  });
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const update = jest.spyOn(db, 'update').mockImplementationOnce(() => {
    throw new Error('write failed');
  });
  try {
    const result = await agentBriefingRouter.createCaller({ user }).open({ reportId: report.id });
    expect(result.readMarkFailed).toBe(true);
    expect(result.report.id).toBe(report.id);
    expect(result.report.readAt).toBeNull();
    expect(log).toHaveBeenCalledWith('Agent briefing read mark failed', { reportId: report.id });
  } finally {
    update.mockRestore();
    log.mockRestore();
  }
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(stored?.read_at).toBeNull();
});

it('accepts uppercase report IDs for open, read, dismiss, and dismissBatch', async () => {
  const user = await insertTestUser();
  const openReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'uppercase-open-day',
  });
  const readReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'uppercase-read-day',
  });
  const dismissReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'uppercase-dismiss-day',
  });
  const batchReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'uppercase-batch-day',
  });
  const caller = agentBriefingRouter.createCaller({ user });
  const upperOpenId = openReport.id.toUpperCase();
  const upperReadId = readReport.id.toUpperCase();
  const upperDismissId = dismissReport.id.toUpperCase();
  const upperBatchId = batchReport.id.toUpperCase();

  await expect(caller.open({ reportId: upperOpenId })).resolves.toMatchObject({
    report: { id: openReport.id, readAt: expect.any(String) },
    readMarkFailed: false,
  });
  await expect(caller.read({ reportId: upperReadId })).resolves.toEqual({ success: true });
  await expect(caller.dismiss({ reportId: upperDismissId })).resolves.toEqual({ success: true });
  await expect(caller.dismissBatch({ reportIds: [upperBatchId] })).resolves.toEqual({
    dismissedIds: [upperBatchId],
    missingIds: [],
    forbiddenIds: [],
  });

  const stored = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.kilo_user_id, user.id));
  for (const report of stored) {
    if (report.id === openReport.id || report.id === readReport.id)
      expect(report.read_at).not.toBeNull();
    if (report.id === dismissReport.id || report.id === batchReport.id)
      expect(report.dismissed_at).not.toBeNull();
  }
});

it('rejects suspended and deleted service accounts for organization briefing reads and mutations', async () => {
  const user = await insertTestUser({ is_bot: true });
  const org = await createTestOrganization('Service account briefing scope', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'service-account-day',
  });
  const [account] = await db
    .insert(organization_service_accounts)
    .values({ organization_id: org.id, kilo_user_id: user.id, name: 'Briefing bot' })
    .returning();
  if (!account) throw new Error('Missing service account fixture');
  for (const state of [
    { status: 'suspended' as const, deleted_at: null },
    { status: 'active' as const, deleted_at: new Date().toISOString() },
  ]) {
    await db
      .update(organization_service_accounts)
      .set(state)
      .where(eq(organization_service_accounts.id, account.id));
    const caller = agentBriefingRouter.createCaller({ user });
    await expect(
      caller.list({ scope: 'organization', organizationId: org.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(caller.get({ reportId: report.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.open({ reportId: report.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.read({ reportId: report.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
});

it('refuses context settings after membership revocation', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Revoked scope', user.id, 0);
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, org.id));
  await expect(
    agentBriefingRouter
      .createCaller({ user })
      .updateContextPreferences({ organizationId: org.id, enabled: false })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('filters SSO-enforced organization briefings from unscoped all and omitted listings', async () => {
  const user = await insertTestUser();
  const ssoOrg = await createTestOrganization('Briefing SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'briefing-sso.example');
  const otherOrg = await createTestOrganization('Briefing non-SSO org', user.id, 0);
  const now = Date.now();
  const ssoReport = await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date(now).toISOString(),
    localDate: 'sso-day',
  });
  const otherReport = await insertBriefingReport({
    userId: user.id,
    organizationId: otherOrg.id,
    cutoffAt: new Date(now - 1000).toISOString(),
    localDate: 'other-day',
  });
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date(now - 2000).toISOString(),
    localDate: 'personal-day',
  });

  const nonSsoCaller = agentBriefingRouter.createCaller({ user, browserSso: {} });
  for (const input of [undefined, { scope: 'all' as const }]) {
    const result = await nonSsoCaller.list(input);
    expect(result.reports.map(report => report.id)).toEqual([otherReport.id, personalReport.id]);
  }

  const ssoBrowserCaller = agentBriefingRouter.createCaller({
    user,
    browserSso: { ssoOrganizationId: ssoOrg.id },
  });
  expect((await ssoBrowserCaller.list()).reports.map(report => report.id)).toEqual([
    ssoReport.id,
    otherReport.id,
    personalReport.id,
  ]);

  const nonSsoUtsCaller = agentBriefingRouter.createCaller({
    user,
    userBearerFamily: 'uts',
    utsInteractiveSso: { amr: ['pwd'] },
    browserSso: { ssoOrganizationId: ssoOrg.id },
  });
  expect((await nonSsoUtsCaller.list()).reports.map(report => report.id)).toEqual([
    otherReport.id,
    personalReport.id,
  ]);

  const ssoUtsCaller = agentBriefingRouter.createCaller({
    user,
    userBearerFamily: 'uts',
    utsInteractiveSso: { amr: ['sso'] },
  });
  expect((await ssoUtsCaller.list()).reports.map(report => report.id)).toEqual([
    ssoReport.id,
    otherReport.id,
    personalReport.id,
  ]);
});

it('requires organization access and SSO for an explicit organizationId outside personal scope', async () => {
  const user = await insertTestUser();
  const ssoOrg = await createTestOrganization('Explicit SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'explicit-sso.example');
  const ssoReport = await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'explicit-day',
  });

  const nonSsoCaller = agentBriefingRouter.createCaller({ user, browserSso: {} });
  for (const input of [
    { scope: 'all' as const, organizationId: ssoOrg.id },
    { organizationId: ssoOrg.id },
  ]) {
    await expect(nonSsoCaller.list(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  }

  const ssoBrowserCaller = agentBriefingRouter.createCaller({
    user,
    browserSso: { ssoOrganizationId: ssoOrg.id },
  });
  expect(
    (await ssoBrowserCaller.list({ scope: 'all', organizationId: ssoOrg.id })).reports.map(
      report => report.id
    )
  ).toEqual([ssoReport.id]);
});

it('filters SSO-blocked briefings before pagination so they cannot consume the page limit', async () => {
  const user = await insertTestUser();
  const ssoOrg = await createTestOrganization('Paged SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'paged-sso.example');
  const now = Date.now();
  await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date(now).toISOString(),
    localDate: 'paged-sso-day',
  });
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date(now - 1000).toISOString(),
    localDate: 'paged-personal-day',
  });

  const result = await agentBriefingRouter.createCaller({ user }).list({ scope: 'all', limit: 1 });
  expect(result.reports.map(report => report.id)).toEqual([personalReport.id]);
  expect(result.nextCursor).toBeNull();
});

it('inherits a parent organization SSO policy when filtering briefing contexts', async () => {
  const user = await insertTestUser();
  const parentOrg = await createTestOrganization('Briefing SSO parent', user.id, 0);
  await addSsoDomain(parentOrg.id, 'briefing-parent-sso.example');
  const childOrg = await createTestOrganization('Briefing SSO child', user.id, 0);
  await db
    .update(organizations)
    .set({ parent_organization_id: parentOrg.id })
    .where(eq(organizations.id, childOrg.id));
  const childReport = await insertBriefingReport({
    userId: user.id,
    organizationId: childOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'child-day',
  });

  expect((await agentBriefingRouter.createCaller({ user }).list()).reports).toEqual([]);
  const matchedCaller = agentBriefingRouter.createCaller({
    user,
    browserSso: { ssoOrganizationId: parentOrg.id },
  });
  expect((await matchedCaller.list()).reports.map(report => report.id)).toEqual([childReport.id]);
});

it('fails closed with SERVICE_UNAVAILABLE when SSO policy lookup fails', async () => {
  const user = await insertTestUser();
  await createTestOrganization('Unavailable SSO org', user.id, 0);
  mockResolveEffectiveOrganizationSsoPolicies.mockRejectedValueOnce(
    new Error('synthetic policy failure')
  );

  await expect(agentBriefingRouter.createCaller({ user }).list()).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Organization SSO policy is unavailable',
  });
});

it('performs no SSO policy lookup for a user without organization memberships', async () => {
  const user = await insertTestUser();
  await agentBriefingRouter.createCaller({ user }).list();
  expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
});

it('serves personal list and get without organization queries and validates once', async () => {
  const user = await insertTestUser();
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'personal-read-day',
  });
  const caller = agentBriefingRouter.createCaller({ user });
  const select = jest.spyOn(db, 'select');
  const listItemParse = jest.spyOn(briefingListItemSchema, 'parse');
  const listItemSafeParse = jest.spyOn(briefingListItemSchema, 'safeParse');
  const reportParse = jest.spyOn(briefingReportSchema, 'parse');
  const reportSafeParse = jest.spyOn(briefingReportSchema, 'safeParse');
  const factsParse = jest.spyOn(briefingFactsSchema, 'parse');
  const factsSafeParse = jest.spyOn(briefingFactsSchema, 'safeParse');
  try {
    const listed = await caller.list({ scope: 'personal' });
    expect(listed.reports.map(item => item.id)).toEqual([report.id]);
    expect(listed.reports[0]).not.toHaveProperty('sessions');
    expect(listed.reports[0]).not.toHaveProperty('sources');
    expect(listed.reports[0]).not.toHaveProperty('coverage');
    expect(listed.reports[0]).not.toHaveProperty('truncated');
    expect(select).toHaveBeenCalledTimes(1);
    expect(listItemSafeParse).toHaveBeenCalledTimes(1);
    expect(listItemParse).not.toHaveBeenCalled();
    expect(reportSafeParse).not.toHaveBeenCalled();
    expect(reportParse).not.toHaveBeenCalled();
    expect(factsParse).not.toHaveBeenCalled();
    expect(factsSafeParse).not.toHaveBeenCalled();
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();

    select.mockClear();
    listItemSafeParse.mockClear();
    reportSafeParse.mockClear();
    const fetched = await caller.get({ reportId: report.id });
    expect(fetched.id).toBe(report.id);
    expect(select).toHaveBeenCalledTimes(1);
    expect(listItemSafeParse).not.toHaveBeenCalled();
    expect(reportSafeParse).not.toHaveBeenCalled();
    expect(reportParse).toHaveBeenCalledTimes(1);
    expect(factsParse).not.toHaveBeenCalled();
    expect(factsSafeParse).not.toHaveBeenCalled();
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
    listItemParse.mockRestore();
    listItemSafeParse.mockRestore();
    reportParse.mockRestore();
    reportSafeParse.mockRestore();
    factsParse.mockRestore();
    factsSafeParse.mockRestore();
  }
});

it('polls summary status with one query and preserves tenant and SSO refusals', async () => {
  const user = await insertTestUser();
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'summary-status-personal-day',
  });
  const org = await createTestOrganization('Summary status org', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'summary-status-day',
  });
  const select = jest.spyOn(db, 'select');
  try {
    await expect(
      agentBriefingRouter.createCaller({ user }).summaryStatus({ reportId: personalReport.id })
    ).resolves.toEqual({ status: 'ready' });
    expect(select).toHaveBeenCalledTimes(1);
  } finally {
    select.mockRestore();
  }

  const caller = agentBriefingRouter.createCaller({ user });
  await expect(caller.summaryStatus({ reportId: report.id })).resolves.toEqual({ status: 'ready' });
  await expect(
    agentBriefingRouter
      .createCaller({ user, signedOrganizationId: crypto.randomUUID() })
      .summaryStatus({ reportId: report.id })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    agentBriefingRouter
      .createCaller({ user, utsPersonalScopeOnly: true })
      .summaryStatus({ reportId: report.id })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    agentBriefingRouter
      .createCaller({ user: await insertTestUser() })
      .summaryStatus({ reportId: report.id })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const ssoOrg = await createTestOrganization('Summary status SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'summary-status-sso.example');
  const ssoReport = await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'summary-status-sso-day',
  });
  await expect(
    agentBriefingRouter
      .createCaller({ user, browserSso: {} })
      .summaryStatus({ reportId: ssoReport.id })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    agentBriefingRouter
      .createCaller({ user, browserSso: { ssoOrganizationId: ssoOrg.id } })
      .summaryStatus({ reportId: ssoReport.id })
  ).resolves.toEqual({ status: 'ready' });
});

it('loads organization context and membership once for explicit and signed list and get reads', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Reusable briefing context', user.id, 0);
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'organization-read-day',
  });
  const callers = [
    {
      caller: agentBriefingRouter.createCaller({ user }),
      listInput: { scope: 'organization' as const, organizationId: org.id },
    },
    {
      caller: agentBriefingRouter.createCaller({ user, signedOrganizationId: org.id }),
      listInput: {},
    },
  ];
  const select = jest.spyOn(db, 'select');
  try {
    for (const { caller, listInput } of callers) {
      select.mockClear();
      const listed = await caller.list(listInput);
      expect(listed.reports.map(item => item.id)).toEqual([report.id]);
      expect(select).toHaveBeenCalledTimes(2);

      select.mockClear();
      const fetched = await caller.get({ reportId: report.id });
      expect(fetched.id).toBe(report.id);
      expect(select).toHaveBeenCalledTimes(2);
    }
  } finally {
    select.mockRestore();
  }
});

it('dismisses a mixed personal and organization batch with one target query and one update', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Batch target org', user.id, 0);
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-personal-day',
  });
  const orgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-org-day',
  });
  const select = jest.spyOn(db, 'select');
  const update = jest.spyOn(db, 'update');
  try {
    const result = await agentBriefingRouter
      .createCaller({ user })
      .dismissBatch({ reportIds: [personalReport.id, orgReport.id, personalReport.id] });

    expect(result).toEqual({
      dismissedIds: [personalReport.id, orgReport.id],
      missingIds: [],
      forbiddenIds: [],
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.kilo_user_id, user.id));
    expect(stored.every(row => row.dismissed_at !== null)).toBe(true);
  } finally {
    select.mockRestore();
    update.mockRestore();
  }
});

it('preserves the original dismissed_at on an already-dismissed report', async () => {
  const user = await insertTestUser();
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-idempotent-day',
  });
  const originalDismissedAt = '2024-01-02T03:04:05.000Z';
  await db
    .update(agent_briefing_snapshots)
    .set({ dismissed_at: originalDismissedAt })
    .where(eq(agent_briefing_snapshots.id, report.id));

  const result = await agentBriefingRouter
    .createCaller({ user })
    .dismissBatch({ reportIds: [report.id] });

  expect(result).toEqual({ dismissedIds: [report.id], missingIds: [], forbiddenIds: [] });
  const [stored] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, report.id));
  expect(new Date(stored?.dismissed_at ?? 0).toISOString()).toBe(originalDismissedAt);
});

it('classifies expired, unpublished, and deleted-organization reports without updating rows', async () => {
  const user = await insertTestUser();
  const deletedOrg = await createTestOrganization('Batch deleted org', user.id, 0);
  const expired = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-expired-day',
  });
  const unpublished = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-unpublished-day',
  });
  const deletedOrgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: deletedOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-deleted-org-day',
  });
  await db
    .update(agent_briefing_snapshots)
    .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
    .where(eq(agent_briefing_snapshots.id, expired.id));
  await db
    .update(agent_briefing_snapshots)
    .set({ published_at: null })
    .where(eq(agent_briefing_snapshots.id, unpublished.id));
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, deletedOrg.id));

  const update = jest.spyOn(db, 'update');
  try {
    const result = await agentBriefingRouter
      .createCaller({ user })
      .dismissBatch({ reportIds: [expired.id, unpublished.id, deletedOrgReport.id] });

    expect(result).toEqual({
      dismissedIds: [],
      missingIds: [expired.id, unpublished.id],
      forbiddenIds: [deletedOrgReport.id],
    });
    expect(update).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.kilo_user_id, user.id));
    expect(stored.every(row => row.dismissed_at === null)).toBe(true);
  } finally {
    update.mockRestore();
  }
});

it('enforces the SSO policy for interactive UTS credentials in a batch', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Batch UTS SSO org', user.id, 0);
  await addSsoDomain(org.id, 'batch-uts-sso.example');
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-uts-sso-day',
  });

  const admitted = await agentBriefingRouter
    .createCaller({
      user,
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'] },
    })
    .dismissBatch({ reportIds: [report.id] });
  expect(admitted).toEqual({
    dismissedIds: [report.id],
    missingIds: [],
    forbiddenIds: [],
  });
  expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledTimes(1);

  const denied = await agentBriefingRouter
    .createCaller({
      user,
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['pwd'] },
    })
    .dismissBatch({ reportIds: [report.id] });
  expect(denied).toEqual({
    dismissedIds: [],
    missingIds: [],
    forbiddenIds: [report.id],
  });
  expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledTimes(2);
});

it('classifies missing, forbidden, and SSO-denied reports without blocking a valid batch', async () => {
  const user = await insertTestUser();
  const otherUser = await insertTestUser();
  const validOrg = await createTestOrganization('Batch valid org', user.id, 0);
  const revokedOrg = await createTestOrganization('Batch revoked org', user.id, 0);
  const ssoOrg = await createTestOrganization('Batch SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'batch-sso.example');
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, revokedOrg.id));

  const validPersonal = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-personal',
  });
  const validOrgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: validOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-valid',
  });
  const revokedOrgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: revokedOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-revoked',
  });
  const ssoReport = await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-sso',
  });
  const contextMismatch = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-context',
  });
  await db
    .update(agent_briefing_snapshots)
    .set({ context_key: 'mismatched-context' })
    .where(eq(agent_briefing_snapshots.id, contextMismatch.id));
  const otherUserReport = await insertBriefingReport({
    userId: otherUser.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-mixed-other-user',
  });
  const missingId = crypto.randomUUID();

  const update = jest.spyOn(db, 'update');
  try {
    const caller = agentBriefingRouter.createCaller({
      user,
      browserSso: { ssoOrganizationId: '00000000-0000-4000-8000-000000000099' },
    });
    const result = await caller.dismissBatch({
      reportIds: [
        validPersonal.id,
        missingId,
        validOrgReport.id,
        revokedOrgReport.id,
        contextMismatch.id,
        ssoReport.id,
        otherUserReport.id,
      ],
    });

    expect(result).toEqual({
      dismissedIds: [validPersonal.id, validOrgReport.id],
      missingIds: [missingId, otherUserReport.id],
      forbiddenIds: [revokedOrgReport.id, contextMismatch.id, ssoReport.id],
    });
    expect(update).toHaveBeenCalledTimes(1);
    const stored = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.kilo_user_id, user.id));
    for (const row of stored) {
      const shouldBeDismissed = row.id === validPersonal.id || row.id === validOrgReport.id;
      expect(row.dismissed_at !== null).toBe(shouldBeDismissed);
    }
  } finally {
    update.mockRestore();
  }
});

it('runs one SSO policy lookup for a batch of reports in the same organization', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Batch SSO shared org', user.id, 0);
  await addSsoDomain(org.id, 'batch-shared-sso.example');
  const first = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-shared-day-1',
  });
  const second = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-shared-day-2',
  });

  const result = await agentBriefingRouter
    .createCaller({ user, browserSso: { ssoOrganizationId: org.id } })
    .dismissBatch({ reportIds: [first.id, second.id] });

  expect(result).toEqual({
    dismissedIds: [first.id, second.id],
    missingIds: [],
    forbiddenIds: [],
  });
  expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledTimes(1);
});

it('fails closed with SERVICE_UNAVAILABLE when batch SSO policy lookup fails without dismissing rows', async () => {
  const user = await insertTestUser();
  const org = await createTestOrganization('Batch unavailable SSO org', user.id, 0);
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-unavailable-personal',
  });
  const orgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: org.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-unavailable-org',
  });
  mockResolveEffectiveOrganizationSsoPolicies.mockRejectedValueOnce(
    new Error('synthetic batch policy failure')
  );
  const update = jest.spyOn(db, 'update');
  try {
    await expect(
      agentBriefingRouter
        .createCaller({ user, browserSso: {} })
        .dismissBatch({ reportIds: [personalReport.id, orgReport.id] })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
    expect(update).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(agent_briefing_snapshots)
      .where(eq(agent_briefing_snapshots.kilo_user_id, user.id));
    expect(stored.every(row => row.dismissed_at === null)).toBe(true);
  } finally {
    update.mockRestore();
  }
});

it('keeps the single-report dismiss bypass when browser SSO provenance is absent', async () => {
  const user = await insertTestUser();
  const ssoOrg = await createTestOrganization('Batch bypass SSO org', user.id, 0);
  await addSsoDomain(ssoOrg.id, 'batch-bypass-sso.example');
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: ssoOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-bypass-day',
  });

  const result = await agentBriefingRouter
    .createCaller({ user })
    .dismissBatch({ reportIds: [report.id] });

  expect(result).toEqual({ dismissedIds: [report.id], missingIds: [], forbiddenIds: [] });
  expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
});

it('places reports outside a signed organization scope in forbiddenIds', async () => {
  const user = await insertTestUser();
  const signedOrg = await createTestOrganization('Batch signed org', user.id, 0);
  const personalReport = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-signed-personal',
  });
  const orgReport = await insertBriefingReport({
    userId: user.id,
    organizationId: signedOrg.id,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-signed-org',
  });

  const result = await agentBriefingRouter
    .createCaller({ user, signedOrganizationId: signedOrg.id })
    .dismissBatch({ reportIds: [personalReport.id, orgReport.id] });

  expect(result).toEqual({
    dismissedIds: [orgReport.id],
    missingIds: [],
    forbiddenIds: [personalReport.id],
  });
});

it('validates dismissBatch input bounds and deduplicates report IDs', async () => {
  const user = await insertTestUser();
  const report = await insertBriefingReport({
    userId: user.id,
    organizationId: null,
    cutoffAt: new Date().toISOString(),
    localDate: 'batch-bounds-day',
  });
  const caller = agentBriefingRouter.createCaller({ user });

  await expect(caller.dismissBatch({ reportIds: [] })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await expect(
    caller.dismissBatch({
      reportIds: Array.from({ length: 9 }, () => crypto.randomUUID()),
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  await expect(caller.dismissBatch({ reportIds: [report.id, report.id] })).resolves.toEqual({
    dismissedIds: [report.id],
    missingIds: [],
    forbiddenIds: [],
  });
});
