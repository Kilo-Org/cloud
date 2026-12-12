import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_context_preferences,
  agent_briefing_preferences,
  cli_sessions_v2,
  organization_memberships,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { eq } from 'drizzle-orm';
import { agentBriefingRouter } from './agent-briefing-router';

jest.mock('@/lib/agent-briefing/summary', () => ({
  estimateBriefingSummary: jest.fn().mockResolvedValue({ canGenerate: true }),
  verifyBriefingEstimate: jest.fn().mockResolvedValue(undefined),
}));

beforeEach(cleanupDbForTest);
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
