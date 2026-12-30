import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type RouterCaller } from '@/routers/router-test-caller';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  type Organization,
  type User,
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
} from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { REQUEST_LOGS_LIMIT } from '@/lib/request-logs/filters';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requestLogsRouter } from '@/routers/request-logs-router';

type UsageInsert = typeof microdollar_usage.$inferInsert;
type MetadataInsert = typeof microdollar_usage_metadata.$inferInsert;
const testRouter = createTRPCRouter({ requestLogs: requestLogsRouter });

type ListFilters = Parameters<RouterCaller<typeof testRouter>['requestLogs']['list']>[0];

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

let user: User;
let otherUser: User;
let organization: Organization;

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE_MS).toISOString();
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function usageRow(
  overrides: Partial<UsageInsert> = {}
): UsageInsert & { id: string; created_at: string } {
  return {
    id: randomUUID(),
    kilo_user_id: user.id,
    organization_id: null,
    cost: 1000,
    input_tokens: 100,
    output_tokens: 50,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: minutesAgo(5),
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4.6',
    requested_model: 'anthropic/claude-sonnet-4.6',
    inference_provider: 'anthropic',
    ...overrides,
  };
}

function metadataRow(id: string, overrides: Partial<MetadataInsert> = {}): MetadataInsert {
  return { id, ...overrides };
}

async function listIds(filters: ListFilters = {}, userId = user.id): Promise<string[]> {
  const caller = await createCallerForRouter(testRouter, userId);
  const rows = await caller.requestLogs.list(filters);
  return rows.map(row => row.id);
}

describe('requestLogs trpc router', () => {
  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'personal-request-logs@example.com',
      google_user_name: 'Personal Request Logs User',
    });
    otherUser = await insertTestUser({ google_user_name: 'Other Personal Request Logs User' });
    organization = await createTestOrganization('Personal Request Logs Org', user.id, 0, {}, false);
  });

  afterEach(async () => {
    const usage = await db
      .select({ id: microdollar_usage.id })
      .from(microdollar_usage)
      .where(inArray(microdollar_usage.kilo_user_id, [user.id, otherUser.id]));
    const usageIds = usage.map(row => row.id);
    if (usageIds.length > 0) {
      await db
        .delete(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds));
      await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
    }
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  describe('list', () => {
    it("returns only the caller's personal requests, newest first", async () => {
      const older = usageRow({ created_at: minutesAgo(30) });
      const newest = usageRow({ created_at: minutesAgo(2) });
      const middle = usageRow({ created_at: minutesAgo(10) });
      const otherUsersPersonal = usageRow({ kilo_user_id: otherUser.id });
      const ownOrganizationRow = usageRow({ organization_id: organization.id });
      await db
        .insert(microdollar_usage)
        .values([older, otherUsersPersonal, newest, ownOrganizationRow, middle]);

      await expect(listIds()).resolves.toEqual([newest.id, middle.id, older.id]);
      await expect(listIds({}, otherUser.id)).resolves.toEqual([otherUsersPersonal.id]);
    });

    it('returns the caller as the row user', async () => {
      const row = usageRow({ cost: 4200, model: 'openai/gpt-5', requested_model: 'openai/gpt-5' });
      await db.insert(microdollar_usage).values(row);

      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(caller.requestLogs.list({})).resolves.toMatchObject([
        {
          id: row.id,
          user: { id: user.id, name: user.google_user_name, email: user.google_user_email },
          model: 'openai/gpt-5',
          cost_microdollars: 4200,
        },
      ]);
    });

    it('returns an empty list without personal requests', async () => {
      await db.insert(microdollar_usage).values(usageRow({ organization_id: organization.id }));

      await expect(listIds()).resolves.toEqual([]);
    });

    it('does not accept a user filter to widen or redirect the scope', async () => {
      const own = usageRow();
      const others = usageRow({ kilo_user_id: otherUser.id });
      await db.insert(microdollar_usage).values([own, others]);

      const caller = await createCallerForRouter(testRouter, user.id);
      const rows = await caller.requestLogs.list({ userId: otherUser.id } as ListFilters);

      expect(rows.map(row => row.id)).toEqual([own.id]);
    });

    it('filters by model prefix', async () => {
      const anthropic = usageRow({ created_at: minutesAgo(2) });
      const openai = usageRow({
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
        created_at: minutesAgo(3),
      });
      const otherUsersOpenai = usageRow({
        kilo_user_id: otherUser.id,
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
      });
      await db.insert(microdollar_usage).values([anthropic, openai, otherUsersOpenai]);

      await expect(listIds({ modelPrefix: 'openai/' })).resolves.toEqual([openai.id]);
      await expect(listIds({ modelPrefix: 'anthropic/' })).resolves.toEqual([anthropic.id]);
      await expect(listIds({ modelPrefix: 'Anthropic/' })).resolves.toEqual([]);
    });

    it('filters by exact project ID', async () => {
      const match = usageRow({ project_id: 'Team/Repo_%' });
      const sameCharacters = usageRow({ project_id: 'Team/RepoXX' });
      const otherProject = usageRow({ project_id: 'other-project' });
      const noProject = usageRow({ project_id: null });
      const otherUsersMatch = usageRow({ kilo_user_id: otherUser.id, project_id: 'Team/Repo_%' });
      await db
        .insert(microdollar_usage)
        .values([match, sameCharacters, otherProject, noProject, otherUsersMatch]);

      await expect(listIds({ projectId: 'Team/Repo_%' })).resolves.toEqual([match.id]);
    });

    it('returns the hour leading up to the start time, including the start', async () => {
      const start = Date.now() - 3 * HOUR_MS;
      const atStart = usageRow({ created_at: isoAt(start) });
      const insideWindow = usageRow({ created_at: isoAt(start - 59 * MINUTE_MS) });
      const atBoundary = usageRow({ created_at: isoAt(start - HOUR_MS) });
      const afterStart = usageRow({ created_at: isoAt(start + MINUTE_MS) });
      const recent = usageRow({ created_at: minutesAgo(1) });
      await db
        .insert(microdollar_usage)
        .values([atStart, insideWindow, atBoundary, afterStart, recent]);

      await expect(listIds({ startTime: isoAt(start) })).resolves.toEqual([
        atStart.id,
        insideWindow.id,
      ]);
      await expect(listIds()).resolves.toEqual([recent.id]);
    });

    it('filters by task type from request metadata', async () => {
      const debugging = usageRow();
      const untagged = usageRow();
      await db.insert(microdollar_usage).values([debugging, untagged]);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(debugging.id, { task_type: TASK_TYPE_CODES.debugging }));

      await expect(listIds({ taskType: 'debugging' })).resolves.toEqual([debugging.id]);
    });

    it('combines filters', async () => {
      const start = Date.now() - 2 * HOUR_MS;
      const match = usageRow({
        project_id: 'project-a',
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const wrongProject = usageRow({
        project_id: 'project-b',
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const wrongModel = usageRow({
        project_id: 'project-a',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const outsideWindow = usageRow({
        project_id: 'project-a',
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
        created_at: minutesAgo(5),
      });
      await db.insert(microdollar_usage).values([match, wrongProject, wrongModel, outsideWindow]);

      await expect(
        listIds({ startTime: isoAt(start), modelPrefix: 'openai/', projectId: 'project-a' })
      ).resolves.toEqual([match.id]);
    });

    it(`returns at most ${REQUEST_LOGS_LIMIT} requests, newest first`, async () => {
      const rows = Array.from({ length: REQUEST_LOGS_LIMIT + 1 }, (_, index) =>
        usageRow({ created_at: isoAt(Date.now() - (index + 1) * 10_000) })
      );
      await db.insert(microdollar_usage).values(rows);

      await expect(listIds()).resolves.toEqual(
        rows.slice(0, REQUEST_LOGS_LIMIT).map(row => row.id)
      );
    });
  });

  describe('getDetails', () => {
    it('returns the details of the callers own personal request', async () => {
      const row = usageRow({
        provider: 'openrouter',
        inference_provider: 'deepinfra',
        model: 'moonshotai/kimi-k2',
        requested_model: 'moonshotai/kimi-k2',
        cache_write_tokens: 42,
      });
      await db.insert(microdollar_usage).values(row);
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(row.id, {
          status_code: 200,
          streamed: true,
          session_id: 'ses_personal_request_logs',
          parent_session_id: 'ses_personal_parent',
        })
      );

      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(caller.requestLogs.getDetails({ usageId: row.id })).resolves.toMatchObject({
        request: {
          model: 'moonshotai/kimi-k2',
          requested_model: 'moonshotai/kimi-k2',
          provider: 'openrouter',
          inference_provider: 'deepinfra',
          cache_write_tokens: 42,
          status_code: 200,
          streamed: true,
          session_id: 'ses_personal_request_logs',
          parent_session_id: 'ses_personal_parent',
          auto_routing: null,
        },
        metadata: { status: 'not-configured' },
        upstream_id: null,
        gateway_region: null,
      });
    });

    it('returns a request older than 24 hours', async () => {
      const row = usageRow({ created_at: minutesAgo(3 * 24 * 60) });
      await db.insert(microdollar_usage).values(row);

      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(caller.requestLogs.getDetails({ usageId: row.id })).resolves.toMatchObject({
        request: { model: row.model },
      });
    });

    it("returns NOT_FOUND for another user's personal request", async () => {
      const row = usageRow({ kilo_user_id: otherUser.id });
      await db.insert(microdollar_usage).values(row);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(row.id, { parent_session_id: 'ses_other_user' }));

      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(caller.requestLogs.getDetails({ usageId: row.id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('returns NOT_FOUND for the callers own organization request', async () => {
      const row = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(row);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(row.id, { parent_session_id: 'ses_own_org' }));

      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(caller.requestLogs.getDetails({ usageId: row.id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('returns NOT_FOUND for an unknown request', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);

      await expect(caller.requestLogs.getDetails({ usageId: randomUUID() })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('rejects a usage id that is not a UUID', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);

      await expect(caller.requestLogs.getDetails({ usageId: 'not-a-uuid' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });
  });

  describe('organization-bound credentials', () => {
    it('rejects personal list and getDetails for signed organization scopes', async () => {
      const row = usageRow();
      await db.insert(microdollar_usage).values(row);

      for (const scope of [
        { signedOrganizationId: organization.id },
        { utsSignedOrganizationId: organization.id },
      ]) {
        const caller = requestLogsRouter.createCaller({ user, ...scope });

        await expect(caller.list({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(caller.getDetails({ usageId: row.id })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      }
    });

    it('allows personal-only credentials to list and view personal requests', async () => {
      const row = usageRow();
      await db.insert(microdollar_usage).values(row);
      const caller = requestLogsRouter.createCaller({ user, utsPersonalScopeOnly: true });

      await expect(caller.list({})).resolves.toMatchObject([{ id: row.id }]);
      await expect(caller.getDetails({ usageId: row.id })).resolves.toMatchObject({
        request: { model: row.model },
      });
    });
  });
});
