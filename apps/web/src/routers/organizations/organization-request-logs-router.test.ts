import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { organizationRequestLogsRouter } from './organization-request-logs-router';
import { provisionEnkryptUsagePartitions } from '@/lib/usage-partitions';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { readRequestLogMetadata } from '@/lib/request-logs/request-log-queries';
import {
  type Organization,
  type User,
  ai_gateway_config,
  api_kind,
  auto_model,
  byok_api_keys,
  enkrypt_usage_decision,
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  feature,
  finish_reason,
  http_user_agent,
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
  reasoning_setting,
  routing_model,
  routing_table_version,
  routing_variant,
  usage_model,
  usage_session,
} from '@kilocode/db/schema';
import {
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_MODE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { REQUEST_LOGS_LIMIT } from '@/lib/request-logs/filters';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ requestLogs: organizationRequestLogsRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

jest.mock('@/lib/request-logs/request-log-queries', () => {
  const actual = jest.requireActual<{
    readRequestLogMetadata: typeof readRequestLogMetadata;
  }>('@/lib/request-logs/request-log-queries');
  return {
    ...actual,
    readRequestLogMetadata: jest.fn((usageId: string) => actual.readRequestLogMetadata(usageId)),
  };
});

type UsageInsert = typeof microdollar_usage.$inferInsert;
type MetadataInsert = typeof microdollar_usage_metadata.$inferInsert;
type EnkryptUsageInsert = typeof enkrypt_usage_v2.$inferInsert;
type ApiKind = (typeof api_kind.$inferInsert)['api_kind'];
type EnkryptDecision = (typeof enkrypt_usage_decision.$inferInsert)['decision'];
type ListFilters = Omit<
  Parameters<
    Awaited<ReturnType<typeof createCallerForUser>>['organizations']['requestLogs']['list']
  >[0],
  'organizationId'
>;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

let owner: User;
let admin: User;
let billingManager: User;
let member: User;
let organization: Organization;
let otherOrganization: Organization;

async function featureId(name: string): Promise<number> {
  await db
    .insert(feature)
    .values({ feature: name })
    .onConflictDoNothing({ target: feature.feature });
  const [row] = await db
    .select({ id: feature.feature_id })
    .from(feature)
    .where(eq(feature.feature, name));
  return row.id;
}

async function finishReasonId(name: string): Promise<number> {
  await db
    .insert(finish_reason)
    .values({ finish_reason: name })
    .onConflictDoNothing({ target: finish_reason.finish_reason });
  const [row] = await db
    .select({ id: finish_reason.finish_reason_id })
    .from(finish_reason)
    .where(eq(finish_reason.finish_reason, name));
  return row.id;
}

async function autoModelId(name: string): Promise<number> {
  await db
    .insert(auto_model)
    .values({ auto_model: name })
    .onConflictDoNothing({ target: auto_model.auto_model });
  const [row] = await db
    .select({ id: auto_model.auto_model_id })
    .from(auto_model)
    .where(eq(auto_model.auto_model, name));
  return row.id;
}

async function httpUserAgentId(userAgent: string): Promise<number> {
  await db
    .insert(http_user_agent)
    .values({ http_user_agent: userAgent })
    .onConflictDoNothing({ target: http_user_agent.http_user_agent });
  const [row] = await db
    .select({ id: http_user_agent.http_user_agent_id })
    .from(http_user_agent)
    .where(eq(http_user_agent.http_user_agent, userAgent));
  return row.id;
}

async function apiKindId(name: ApiKind): Promise<number> {
  await db
    .insert(api_kind)
    .values({ api_kind: name })
    .onConflictDoNothing({ target: api_kind.api_kind });
  const [row] = await db
    .select({ id: api_kind.api_kind_id })
    .from(api_kind)
    .where(eq(api_kind.api_kind, name));
  return row.id;
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE_MS).toISOString();
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function isoWithPlusTwoOffset(ms: number): string {
  return `${new Date(ms + 2 * HOUR_MS).toISOString().slice(0, -1)}+02:00`;
}

function usageRow(
  overrides: Partial<UsageInsert> & { organization_id: string }
): UsageInsert & { id: string; created_at: string } {
  return {
    id: randomUUID(),
    kilo_user_id: owner.id,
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

async function listIds(filters: ListFilters = {}): Promise<string[]> {
  const caller = await createCallerForUser(owner.id);
  const rows = await caller.organizations.requestLogs.list({
    organizationId: organization.id,
    ...filters,
  });
  return rows.map(row => row.id);
}

async function enkryptDecisionId(decision: EnkryptDecision): Promise<number> {
  await db
    .insert(enkrypt_usage_decision)
    .values({ decision })
    .onConflictDoNothing({ target: enkrypt_usage_decision.decision });
  const [row] = await db
    .select({ id: enkrypt_usage_decision.decision_id })
    .from(enkrypt_usage_decision)
    .where(eq(enkrypt_usage_decision.decision, decision));
  return row.id;
}

async function enkryptGuardrailId(guardrail: 'input' | 'output'): Promise<number> {
  await db
    .insert(enkrypt_usage_guardrail)
    .values({ guardrail })
    .onConflictDoNothing({ target: enkrypt_usage_guardrail.guardrail });
  const [row] = await db
    .select({ id: enkrypt_usage_guardrail.guardrail_id })
    .from(enkrypt_usage_guardrail)
    .where(eq(enkrypt_usage_guardrail.guardrail, guardrail));
  return row.id;
}

async function enkryptDetectorId(detector: 'pii' | 'toxicity' | 'injection_attack') {
  await db
    .insert(enkrypt_usage_detector)
    .values({ detector })
    .onConflictDoNothing({ target: enkrypt_usage_detector.detector });
  const [row] = await db
    .select({ id: enkrypt_usage_detector.detector_id })
    .from(enkrypt_usage_detector)
    .where(eq(enkrypt_usage_detector.detector, detector));
  return row.id;
}

async function usageSessionId(sessionId: string): Promise<number> {
  await db
    .insert(usage_session)
    .values({ session_id: sessionId })
    .onConflictDoNothing({ target: usage_session.session_id });
  const [row] = await db
    .select({ id: usage_session.session_numeric_id })
    .from(usage_session)
    .where(eq(usage_session.session_id, sessionId));
  return row.id;
}

async function usageModelId(model: string): Promise<number> {
  await db
    .insert(usage_model)
    .values({ usage_model: model })
    .onConflictDoNothing({ target: usage_model.usage_model });
  const [row] = await db
    .select({ id: usage_model.usage_model_id })
    .from(usage_model)
    .where(eq(usage_model.usage_model, model));
  return row.id;
}

type EnkryptLookups = {
  decision: Record<'allowed' | 'blocked' | 'error', number>;
  guardrail: Record<'input' | 'output', number>;
  detector: Record<'pii' | 'toxicity' | 'injection_attack', number>;
};

async function enkryptLookups(): Promise<EnkryptLookups> {
  return {
    decision: {
      allowed: await enkryptDecisionId('allowed'),
      blocked: await enkryptDecisionId('blocked'),
      error: await enkryptDecisionId('error'),
    },
    guardrail: {
      input: await enkryptGuardrailId('input'),
      output: await enkryptGuardrailId('output'),
    },
    detector: {
      pii: await enkryptDetectorId('pii'),
      toxicity: await enkryptDetectorId('toxicity'),
      injection_attack: await enkryptDetectorId('injection_attack'),
    },
  };
}

async function listEnkryptIds(
  filters: Omit<
    Parameters<
      Awaited<
        ReturnType<typeof createCallerForUser>
      >['organizations']['requestLogs']['listEnkryptUsage']
    >[0],
    'organizationId'
  > = {}
): Promise<string[]> {
  const caller = await createCallerForUser(owner.id);
  const rows = await caller.organizations.requestLogs.listEnkryptUsage({
    organizationId: organization.id,
    ...filters,
  });
  return rows.map(row => row.id);
}

function enkryptRow(
  lookups: EnkryptLookups,
  overrides: Partial<Omit<EnkryptUsageInsert, 'microdollar_usage_id'>> & {
    organization_numeric_id: number;
    microdollar_usage_id?: string;
  }
): EnkryptUsageInsert & { id: string; created_at: string; microdollar_usage_id: string } {
  return {
    id: randomUUID(),
    user_numeric_id: owner.user_numeric_id,
    microdollar_usage_id: randomUUID(),
    session_numeric_id: null,
    requested_model_id: null,
    project_id: null,
    decision_id: lookups.decision.allowed,
    guardrail_id: lookups.guardrail.input,
    fired_detector_ids: null,
    enkrypt_credits_cost: 1,
    charged_microdollars: 100,
    latency_ms: 10,
    scanned_characters: 100,
    created_at: hoursAgo(1),
    ...overrides,
  };
}

describe('organizations.requestLogs trpc router', () => {
  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-request-logs@example.com',
      google_user_name: 'Request Logs Owner',
    });
    admin = await insertTestUser({ google_user_name: 'Request Logs Admin' });
    billingManager = await insertTestUser({ google_user_name: 'Request Logs Billing Manager' });
    member = await insertTestUser({
      google_user_email: 'member-request-logs@example.com',
      google_user_name: 'Request Logs Member',
    });

    organization = await createTestOrganization('Request Logs Org', owner.id, 0, {}, false);
    otherOrganization = await createTestOrganization(
      'Other Request Logs Org',
      owner.id,
      0,
      {},
      false
    );

    await addUserToOrganization(organization.id, admin.id, 'admin');
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, member.id, 'member');
  });

  afterEach(async () => {
    const usage = await db
      .select({ id: microdollar_usage.id })
      .from(microdollar_usage)
      .where(inArray(microdollar_usage.organization_id, [organization.id, otherOrganization.id]));
    const usageIds = usage.map(row => row.id);
    if (usageIds.length > 0) {
      await db
        .delete(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds));
      await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
    }
    await db
      .delete(enkrypt_usage_v2)
      .where(
        inArray(enkrypt_usage_v2.organization_numeric_id, [
          organization.organization_numeric_id,
          otherOrganization.organization_numeric_id,
        ])
      );
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  afterAll(async () => {
    await db
      .delete(organizations)
      .where(inArray(organizations.id, [organization.id, otherOrganization.id]));
  });

  describe('general availability', () => {
    it.each([false, true])(
      'allows request logs with legacy configuration present=%s',
      async hasConfig => {
        const usage = usageRow({ organization_id: organization.id });
        await db.insert(microdollar_usage).values(usage);
        if (hasConfig) {
          await db.insert(ai_gateway_config).values({
            config: { organization_features: { request_logs: [otherOrganization.id] } },
          });
        }
        const caller = await createCallerForUser(owner.id);

        await expect(
          caller.organizations.requestLogs.isAvailable({ organizationId: organization.id })
        ).resolves.toEqual({ available: true });
        await expect(
          caller.organizations.requestLogs.list({ organizationId: organization.id })
        ).resolves.toMatchObject([{ id: usage.id }]);
        await expect(
          caller.organizations.requestLogs.list({
            organizationId: organization.id,
            startTime: minutesAgo(1),
            userId: owner.id,
            modelPrefix: 'anthropic/',
          })
        ).resolves.toMatchObject([{ id: usage.id }]);
        await expect(
          caller.organizations.requestLogs.getDetails({
            organizationId: organization.id,
            usageId: usage.id,
          })
        ).resolves.toMatchObject({ request: { model: usage.model } });
      }
    );
  });

  describe('access control', () => {
    it('rejects a plain member with UNAUTHORIZED', async () => {
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.organizations.requestLogs.list({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      });
      await expect(
        caller.organizations.requestLogs.list({
          organizationId: organization.id,
          userId: member.id,
          projectId: 'project-a',
          autoModel: 'kilo-auto/efficient',
          taskType: 'implementation',
          subtask: 'feature_development',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.organizations.requestLogs.isAvailable({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('rejects a user outside the organization with UNAUTHORIZED', async () => {
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.organizations.requestLogs.list({ organizationId: otherOrganization.id })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      });
      await expect(
        caller.organizations.requestLogs.isAvailable({ organizationId: otherOrganization.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: otherOrganization.id,
          usageId: randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it.each([
      ['admin', () => admin],
      ['billing manager', () => billingManager],
    ])('allows an organization %s', async (_role, user) => {
      await db.insert(microdollar_usage).values(usageRow({ organization_id: organization.id }));
      const caller = await createCallerForUser(user().id);

      const rows = await caller.organizations.requestLogs.list({ organizationId: organization.id });
      expect(rows).toHaveLength(1);
      const filtered = await caller.organizations.requestLogs.list({
        organizationId: organization.id,
        userId: owner.id,
        modelPrefix: 'anthropic/',
      });
      expect(filtered).toHaveLength(1);
    });
  });

  describe('list', () => {
    it('matches the stored project ID exactly, including legacy requests with no metadata', async () => {
      const projectId = 'Team/Repo_%';
      const exact = usageRow({
        organization_id: organization.id,
        project_id: projectId,
        cost: 5678,
      });
      await db
        .insert(microdollar_usage)
        .values([
          exact,
          usageRow({ organization_id: organization.id, project_id: 'team/Repo_%' }),
          usageRow({ organization_id: organization.id, project_id: 'Team/Repo_ab' }),
          usageRow({ organization_id: organization.id, project_id: `${projectId}-suffix` }),
          usageRow({ organization_id: organization.id, project_id: ` ${projectId}` }),
          usageRow({ organization_id: organization.id, project_id: null }),
          usageRow({ organization_id: otherOrganization.id, project_id: projectId }),
        ]);

      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.organizations.requestLogs.list({ organizationId: organization.id, projectId })
      ).resolves.toMatchObject([{ id: exact.id, project_id: projectId, cost_microdollars: 5678 }]);
      await expect(listIds({ projectId: 'missing' })).resolves.toEqual([]);
    });

    it('combines project, user, model prefix, and each routing filter before returning matches', async () => {
      const projectId = 'project-a';
      const autoModel = 'kilo-auto/efficient';
      const taskType = 'implementation';
      const subtask = 'feature_development';
      const metadata = {
        auto_model_id: await autoModelId(autoModel),
        task_type: TASK_TYPE_CODES[taskType],
        subtask_type: SUBTASK_TYPE_CODES[subtask],
      };
      const usage = {
        organization_id: organization.id,
        project_id: projectId,
        kilo_user_id: member.id,
      };
      const match = usageRow({ ...usage, created_at: minutesAgo(10) });
      const otherProject = usageRow({ ...usage, project_id: 'project-b' });
      const otherUser = usageRow({ ...usage, kilo_user_id: owner.id });
      const otherModel = usageRow({ ...usage, requested_model: 'openai/gpt-5' });
      const otherAuto = usageRow(usage);
      const otherTask = usageRow(usage);
      const otherSubtask = usageRow(usage);
      const legacyAuto = usageRow(usage);
      const noMetadata = usageRow(usage);
      const tooOld = usageRow({ ...usage, created_at: minutesAgo(61) });
      await db
        .insert(microdollar_usage)
        .values([
          match,
          otherProject,
          otherUser,
          otherModel,
          otherAuto,
          otherTask,
          otherSubtask,
          legacyAuto,
          noMetadata,
          tooOld,
        ]);
      await db.insert(microdollar_usage_metadata).values([
        metadataRow(match.id, metadata),
        metadataRow(otherProject.id, metadata),
        metadataRow(otherUser.id, metadata),
        metadataRow(otherModel.id, metadata),
        metadataRow(otherAuto.id, {
          ...metadata,
          auto_model_id: await autoModelId('kilo-auto/frontier'),
        }),
        metadataRow(otherTask.id, { ...metadata, task_type: TASK_TYPE_CODES.debugging }),
        metadataRow(otherSubtask.id, {
          ...metadata,
          subtask_type: SUBTASK_TYPE_CODES.test_creation,
        }),
        metadataRow(legacyAuto.id, { auto_model_id: metadata.auto_model_id }),
        metadataRow(tooOld.id, metadata),
      ]);

      const filters = { projectId, userId: member.id, modelPrefix: 'anthropic/' };
      expect(new Set(await listIds(filters))).toEqual(
        new Set([
          match.id,
          otherAuto.id,
          otherTask.id,
          otherSubtask.id,
          legacyAuto.id,
          noMetadata.id,
        ])
      );
      expect(new Set(await listIds({ ...filters, autoModel }))).toEqual(
        new Set([match.id, otherTask.id, otherSubtask.id, legacyAuto.id])
      );
      expect(new Set(await listIds({ ...filters, taskType }))).toEqual(
        new Set([match.id, otherAuto.id, otherSubtask.id])
      );
      expect(new Set(await listIds({ ...filters, subtask }))).toEqual(
        new Set([match.id, otherAuto.id, otherTask.id])
      );
      await expect(listIds({ ...filters, autoModel, taskType, subtask })).resolves.toEqual([
        match.id,
      ]);
    });

    it.each([
      { projectId: '' },
      { projectId: 'a'.repeat(257) },
      { projectId: 'bad\0id' },
      { autoModel: 'other-provider/model' },
      { taskType: 'unknown' },
      { subtask: 'unknown' },
    ])('rejects invalid filter input %j', async filters => {
      // Exercise the tRPC boundary with values that a typed client would reject.
      await expect(listIds(filters as ListFilters)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it("returns the organization's requests from the last hour, newest first", async () => {
      const vscodeFeatureId = await featureId('vscode-extension');

      const openRouter = usageRow({
        organization_id: organization.id,
        kilo_user_id: member.id,
        created_at: minutesAgo(10),
        provider: 'openrouter',
        inference_provider: 'deepinfra',
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
        cost: 1234,
        input_tokens: 1000,
        output_tokens: 200,
        cache_hit_tokens: 300,
        has_error: false,
        project_id: 'project-a',
      });
      const vercel = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(30),
        provider: 'vercel',
        inference_provider: 'amazon-bedrock',
        model: 'anthropic/claude-sonnet-4.6',
        requested_model: null,
        has_error: true,
      });
      const withoutMetadata = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(45),
        inference_provider: null,
      });
      const custom = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(59),
        provider: 'custom',
        inference_provider: 'novita',
      });
      const tooOld = usageRow({ organization_id: organization.id, created_at: minutesAgo(61) });
      const otherOrgRow = usageRow({
        organization_id: otherOrganization.id,
        created_at: minutesAgo(10),
      });
      await db
        .insert(microdollar_usage)
        .values([custom, tooOld, openRouter, otherOrgRow, withoutMetadata, vercel]);
      await db.insert(microdollar_usage_metadata).values([
        metadataRow(openRouter.id, {
          is_user_byok: true,
          feature_id: vscodeFeatureId,
          latency: 123.5,
          generation_time: 4567,
          http_user_agent_id: await httpUserAgentId(
            'Kilo-Code/1.2.3 ai-sdk/provider-utils/1.0.0 runtime/bun/1.0.0'
          ),
        }),
        metadataRow(vercel.id, { is_user_byok: false, latency: 50, generation_time: 900 }),
        metadataRow(custom.id, { is_user_byok: false }),
      ]);

      const caller = await createCallerForUser(owner.id);
      const rows = await caller.organizations.requestLogs.list({ organizationId: organization.id });

      expect(rows.map(row => row.id)).toEqual([
        openRouter.id,
        vercel.id,
        withoutMetadata.id,
        custom.id,
      ]);
      expect(rows[0]).toEqual({
        id: openRouter.id,
        created_at: new Date(openRouter.created_at).toISOString(),
        user: { id: member.id, name: member.google_user_name, email: member.google_user_email },
        model: 'kilo-auto/balanced',
        provider: 'DeepInfra',
        user_agent_name: 'Kilo Code',
        cost_microdollars: 1234,
        input_tokens: 1000,
        output_tokens: 200,
        cache_hit_tokens: 300,
        is_user_byok: true,
        has_error: false,
        project_id: 'project-a',
        feature: 'vscode-extension',
        latency_ms: 123.5,
        generation_time_ms: 4567,
      });
      expect(rows[1]).toMatchObject({
        model: 'anthropic/claude-sonnet-4.6',
        provider: 'Amazon Bedrock',
        user: { id: owner.id, name: owner.google_user_name, email: owner.google_user_email },
        is_user_byok: false,
        has_error: true,
        feature: null,
        latency_ms: 50,
        generation_time_ms: 900,
      });
      expect(rows[2]).toMatchObject({
        provider: null,
        is_user_byok: null,
        feature: null,
        latency_ms: null,
        generation_time_ms: null,
      });
      expect(rows[3]).toMatchObject({ provider: 'Novita AI' });
      for (const row of rows) {
        expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
    });

    it("names the organization's private providers, and only its own", async () => {
      const ownProvider = 'private-a1b2c3d4e5';
      const otherOrgProvider = 'private-f6g7h8i9j0';
      const deletedProvider = 'private-k1l2m3n4o5';
      const privateProvider = (name: string) => ({
        type: 'standard' as const,
        credentials_type: 'api_key' as const,
        name,
        base_url: 'https://llm.example.com/v1',
        api_kinds: ['chat_completions' as const],
        reasoning_format: 'reasoning-content' as const,
        send_prompt_cache_key: false,
        send_max_completion_tokens: false,
        disable_url_suffix: false,
        models: [{ id: 'm', internal_id: 'm', context_length: 1, max_completion_tokens: 1 }],
      });
      await db.insert(byok_api_keys).values([
        {
          organization_id: organization.id,
          provider_id: ownProvider,
          settings: { private_provider: privateProvider('Internal gateway') },
          created_by: owner.id,
        },
        {
          organization_id: otherOrganization.id,
          provider_id: otherOrgProvider,
          settings: { private_provider: privateProvider('Other org gateway') },
          created_by: owner.id,
        },
      ]);
      const own = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(10),
        provider: 'direct-byok',
        inference_provider: ownProvider,
      });
      const other = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(20),
        provider: 'direct-byok',
        inference_provider: otherOrgProvider,
      });
      const deleted = usageRow({
        organization_id: organization.id,
        created_at: minutesAgo(30),
        provider: 'direct-byok',
        inference_provider: deletedProvider,
      });
      await db.insert(microdollar_usage).values([own, other, deleted]);

      const caller = await createCallerForUser(owner.id);
      const rows = await caller.organizations.requestLogs.list({ organizationId: organization.id });

      expect(rows.map(row => row.provider)).toEqual([
        'Internal gateway',
        'Private F6g7h8i9j0',
        'Private K1l2m3n4o5',
      ]);
    });

    it.each([false, true])(
      'returns Unknown when user agent is absent with metadata present=%s',
      async hasMetadata => {
        const usage = usageRow({ organization_id: organization.id });
        await db.insert(microdollar_usage).values(usage);
        if (hasMetadata) {
          await db.insert(microdollar_usage_metadata).values(metadataRow(usage.id));
        }

        const caller = await createCallerForUser(owner.id);
        const result = await caller.organizations.requestLogs.list({
          organizationId: organization.id,
        });

        expect(result).toMatchObject([{ id: usage.id, user_agent_name: 'Unknown' }]);
      }
    );

    describe.each(['openai-chatgpt', 'claude-billing'])('%s legacy requests', provider => {
      it.each([false, true])('returns BYOK when metadata exists=%s', async hasMetadata => {
        const usage = usageRow({ organization_id: organization.id, provider });
        await db.insert(microdollar_usage).values(usage);
        if (hasMetadata) {
          await db
            .insert(microdollar_usage_metadata)
            .values(metadataRow(usage.id, { is_user_byok: false }));
        }

        const caller = await createCallerForUser(owner.id);
        const [row] = await caller.organizations.requestLogs.list({
          organizationId: organization.id,
        });

        expect(row.is_user_byok).toBe(true);
        const storedMetadata = await db
          .select({ is_user_byok: microdollar_usage_metadata.is_user_byok })
          .from(microdollar_usage_metadata)
          .where(eq(microdollar_usage_metadata.id, usage.id));
        expect(storedMetadata).toEqual(hasMetadata ? [{ is_user_byok: false }] : []);
      });
    });

    it('returns null user details for a user that no longer exists', async () => {
      const deletedUserId = `deleted-user-${randomUUID()}`;
      await db
        .insert(microdollar_usage)
        .values(usageRow({ organization_id: organization.id, kilo_user_id: deletedUserId }));

      const caller = await createCallerForUser(owner.id);
      const [row] = await caller.organizations.requestLogs.list({
        organizationId: organization.id,
      });

      expect(row.user).toEqual({ id: deletedUserId, name: null, email: null });
    });

    it(`returns at most ${REQUEST_LOGS_LIMIT} requests after filtering`, async () => {
      const projectId = 'project-a';
      const rows = Array.from({ length: REQUEST_LOGS_LIMIT + 1 }, (_, index) =>
        usageRow({
          organization_id: organization.id,
          project_id: projectId,
          created_at: isoAt(Date.now() - (index + 1) * 10_000),
        })
      );
      await db.insert(microdollar_usage).values([
        ...rows,
        usageRow({
          organization_id: organization.id,
          project_id: 'other',
          created_at: isoAt(Date.now() - 1_000),
        }),
      ]);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.list({
        organizationId: organization.id,
        projectId,
      });

      expect(result).toHaveLength(REQUEST_LOGS_LIMIT);
      expect(result.map(row => row.id)).toEqual(
        rows.slice(0, REQUEST_LOGS_LIMIT).map(row => row.id)
      );
    });

    describe('startTime', () => {
      it('returns the hour leading up to the start time, including the start and excluding the hour boundary', async () => {
        const start = Date.now() - 3 * HOUR_MS - 123;
        const atStart = usageRow({ organization_id: organization.id, created_at: isoAt(start) });
        const justAfterStart = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start + 1),
        });
        const atHourBoundary = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start - HOUR_MS),
        });
        const justInsideHourBoundary = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start - HOUR_MS + 1),
        });
        const middle = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start - 30 * MINUTE_MS),
        });
        const recent = usageRow({
          organization_id: organization.id,
          created_at: isoAt(Date.now()),
        });
        await db
          .insert(microdollar_usage)
          .values([
            atHourBoundary,
            recent,
            justInsideHourBoundary,
            atStart,
            middle,
            justAfterStart,
          ]);

        await expect(listIds({ startTime: isoAt(start) })).resolves.toEqual([
          atStart.id,
          middle.id,
          justInsideHourBoundary.id,
        ]);
        await expect(listIds()).resolves.toEqual([recent.id]);
      });

      it('interprets a start time with a non-UTC offset as the same instant', async () => {
        const start = Date.now() - 4 * HOUR_MS;
        const inside = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start - 30 * MINUTE_MS),
        });
        const atStart = usageRow({ organization_id: organization.id, created_at: isoAt(start) });
        const after = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start + 30 * MINUTE_MS),
        });
        const before = usageRow({
          organization_id: organization.id,
          created_at: isoAt(start - 90 * MINUTE_MS),
        });
        await db.insert(microdollar_usage).values([inside, atStart, after, before]);

        const startTime = isoWithPlusTwoOffset(start);
        expect(startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+02:00$/);
        expect(new Date(startTime).getTime()).toBe(start);
        await expect(listIds({ startTime })).resolves.toEqual([atStart.id, inside.id]);
      });

      it.each([
        ['is not an ISO timestamp', () => 'yesterday'],
        ['has no offset', () => new Date(Date.now() - HOUR_MS).toISOString().slice(0, -1)],
        ['is older than 365 days', () => isoAt(Date.now() - 366 * DAY_MS)],
        ['is more than 5 minutes in the future', () => isoAt(Date.now() + HOUR_MS)],
      ])('rejects a start time that %s with BAD_REQUEST', async (_case, startTime) => {
        const caller = await createCallerForUser(owner.id);

        await expect(
          caller.organizations.requestLogs.list({
            organizationId: organization.id,
            startTime: startTime(),
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });

      it('accepts a start time slightly in the future and close to the 365-day limit', async () => {
        const row = usageRow({ organization_id: organization.id, created_at: minutesAgo(1) });
        await db.insert(microdollar_usage).values(row);

        await expect(listIds({ startTime: isoAt(Date.now() + MINUTE_MS) })).resolves.toEqual([
          row.id,
        ]);
        await expect(listIds({ startTime: isoAt(Date.now() - 364 * DAY_MS) })).resolves.toEqual([]);
      });
    });

    describe('userId', () => {
      it("returns only the given user's requests", async () => {
        const memberNewer = usageRow({
          organization_id: organization.id,
          kilo_user_id: member.id,
          created_at: minutesAgo(5),
        });
        const memberOlder = usageRow({
          organization_id: organization.id,
          kilo_user_id: member.id,
          created_at: minutesAgo(20),
        });
        const ownerRow = usageRow({
          organization_id: organization.id,
          kilo_user_id: owner.id,
          created_at: minutesAgo(10),
        });
        await db.insert(microdollar_usage).values([memberOlder, ownerRow, memberNewer]);

        await expect(listIds({ userId: member.id })).resolves.toEqual([
          memberNewer.id,
          memberOlder.id,
        ]);
        await expect(listIds({ userId: owner.id })).resolves.toEqual([ownerRow.id]);
      });

      it("does not return another organization's requests for the user", async () => {
        await db
          .insert(microdollar_usage)
          .values([
            usageRow({ organization_id: otherOrganization.id, kilo_user_id: admin.id }),
            usageRow({ organization_id: organization.id, kilo_user_id: owner.id }),
          ]);

        await expect(listIds({ userId: admin.id })).resolves.toEqual([]);
      });

      it('rejects an empty user id with BAD_REQUEST', async () => {
        await expect(listIds({ userId: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });
    });

    describe('modelPrefix', () => {
      it('matches the requested model, falling back to the model when none was requested', async () => {
        const anthropic = usageRow({
          organization_id: organization.id,
          requested_model: 'anthropic/claude-sonnet-4.6',
          model: 'anthropic/claude-sonnet-4.6',
          created_at: minutesAgo(5),
        });
        const openAiFallback = usageRow({
          organization_id: organization.id,
          requested_model: null,
          model: 'openai/gpt-5',
          created_at: minutesAgo(10),
        });
        const auto = usageRow({
          organization_id: organization.id,
          requested_model: 'kilo-auto/balanced',
          model: 'moonshotai/kimi-k2',
          created_at: minutesAgo(15),
        });
        await db.insert(microdollar_usage).values([anthropic, openAiFallback, auto]);

        await expect(listIds({ modelPrefix: 'anthropic/' })).resolves.toEqual([anthropic.id]);
        await expect(listIds({ modelPrefix: 'openai/' })).resolves.toEqual([openAiFallback.id]);
        await expect(listIds({ modelPrefix: 'kilo-auto/' })).resolves.toEqual([auto.id]);
        await expect(listIds({ modelPrefix: 'moonshotai/' })).resolves.toEqual([]);
        await expect(listIds({ modelPrefix: 'anthropic/claude-sonnet-4.6' })).resolves.toEqual([
          anthropic.id,
        ]);
      });

      it('trims the prefix and treats a blank prefix as no filter', async () => {
        const anthropic = usageRow({
          organization_id: organization.id,
          requested_model: 'anthropic/claude-sonnet-4.6',
          created_at: minutesAgo(5),
        });
        const openAi = usageRow({
          organization_id: organization.id,
          requested_model: 'openai/gpt-5',
          created_at: minutesAgo(10),
        });
        await db.insert(microdollar_usage).values([anthropic, openAi]);

        await expect(listIds({ modelPrefix: '  anthropic/  ' })).resolves.toEqual([anthropic.id]);
        await expect(listIds({ modelPrefix: '   ' })).resolves.toEqual([anthropic.id, openAi.id]);
        await expect(listIds({ modelPrefix: '' })).resolves.toEqual([anthropic.id, openAi.id]);
      });

      it('matches LIKE wildcards and the escape character literally', async () => {
        const percent = usageRow({
          organization_id: organization.id,
          requested_model: 'a%b/model',
          created_at: minutesAgo(5),
        });
        const underscore = usageRow({
          organization_id: organization.id,
          requested_model: 'a_b/model',
          created_at: minutesAgo(10),
        });
        const backslash = usageRow({
          organization_id: organization.id,
          requested_model: 'a\\b/model',
          created_at: minutesAgo(15),
        });
        const plain = usageRow({
          organization_id: organization.id,
          requested_model: 'axb/model',
          created_at: minutesAgo(20),
        });
        await db.insert(microdollar_usage).values([percent, underscore, backslash, plain]);

        await expect(listIds({ modelPrefix: 'a%' })).resolves.toEqual([percent.id]);
        await expect(listIds({ modelPrefix: 'a_' })).resolves.toEqual([underscore.id]);
        await expect(listIds({ modelPrefix: 'a\\' })).resolves.toEqual([backslash.id]);
        await expect(listIds({ modelPrefix: '%' })).resolves.toEqual([]);
        await expect(listIds({ modelPrefix: '_' })).resolves.toEqual([]);
        await expect(listIds({ modelPrefix: 'a' })).resolves.toEqual([
          percent.id,
          underscore.id,
          backslash.id,
          plain.id,
        ]);
      });

      it('matches case-sensitively', async () => {
        const anthropic = usageRow({
          organization_id: organization.id,
          requested_model: 'anthropic/claude-sonnet-4.6',
        });
        await db.insert(microdollar_usage).values(anthropic);

        await expect(listIds({ modelPrefix: 'Anthropic/' })).resolves.toEqual([]);
        await expect(listIds({ modelPrefix: 'anthropic/' })).resolves.toEqual([anthropic.id]);
      });

      it('accepts a 200-character prefix and rejects a longer one with BAD_REQUEST', async () => {
        const longModel = 'x'.repeat(200);
        const row = usageRow({
          organization_id: organization.id,
          requested_model: `${longModel}/model`,
        });
        await db.insert(microdollar_usage).values(row);

        await expect(listIds({ modelPrefix: longModel })).resolves.toEqual([row.id]);
        await expect(listIds({ modelPrefix: `${longModel}x` })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
      });
    });

    it('combines the start time, user, and model prefix filters', async () => {
      const start = Date.now() - 2 * HOUR_MS;
      const match = usageRow({
        organization_id: organization.id,
        kilo_user_id: member.id,
        requested_model: 'openai/gpt-5',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const wrongUser = usageRow({
        organization_id: organization.id,
        kilo_user_id: owner.id,
        requested_model: 'openai/gpt-5',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const wrongModel = usageRow({
        organization_id: organization.id,
        kilo_user_id: member.id,
        requested_model: 'anthropic/claude-sonnet-4.6',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      const outsideWindow = usageRow({
        organization_id: organization.id,
        kilo_user_id: member.id,
        requested_model: 'openai/gpt-5',
        created_at: minutesAgo(5),
      });
      const otherOrgMatch = usageRow({
        organization_id: otherOrganization.id,
        kilo_user_id: member.id,
        requested_model: 'openai/gpt-5',
        created_at: isoAt(start - 10 * MINUTE_MS),
      });
      await db
        .insert(microdollar_usage)
        .values([match, wrongUser, wrongModel, outsideWindow, otherOrgMatch]);

      await expect(
        listIds({ startTime: isoAt(start), userId: member.id, modelPrefix: 'openai/' })
      ).resolves.toEqual([match.id]);
    });

    it(`returns at most ${REQUEST_LOGS_LIMIT} filtered requests, newest first`, async () => {
      const matching = Array.from({ length: REQUEST_LOGS_LIMIT + 1 }, (_, index) =>
        usageRow({
          organization_id: organization.id,
          requested_model: 'openai/gpt-5',
          created_at: isoAt(Date.now() - (index + 1) * 10_000),
        })
      );
      const newerNonMatching = Array.from({ length: 5 }, (_, index) =>
        usageRow({
          organization_id: organization.id,
          requested_model: 'anthropic/claude-sonnet-4.6',
          created_at: isoAt(Date.now() - (index + 1) * 1_000),
        })
      );
      await db.insert(microdollar_usage).values([...matching, ...newerNonMatching]);

      await expect(listIds({ modelPrefix: 'openai/' })).resolves.toEqual(
        matching.slice(0, REQUEST_LOGS_LIMIT).map(row => row.id)
      );
    });
  });

  describe('listEnkryptUsage', () => {
    it('rejects a plain member with UNAUTHORIZED', async () => {
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.organizations.requestLogs.listEnkryptUsage({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      });
    });

    it('returns an empty list without usage', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.requestLogs.listEnkryptUsage({ organizationId: organization.id })
      ).resolves.toEqual([]);
    });

    it("returns the organization's guardrail calls from the last 24 hours, newest first", async () => {
      const lookups = await enkryptLookups();
      const tooOldAt = hoursAgo(25);
      const partitions = await provisionEnkryptUsagePartitions(db, new Date(tooOldAt));
      expect(partitions.errors).toEqual([]);

      const errored = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        decision_id: lookups.decision.error,
        guardrail_id: lookups.guardrail.input,
        enkrypt_credits_cost: null,
        charged_microdollars: 0,
        latency_ms: null,
        created_at: hoursAgo(0.5),
      });
      const blocked = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        user_numeric_id: member.user_numeric_id,
        session_numeric_id: await usageSessionId('ses_enkrypt_blocked'),
        requested_model_id: await usageModelId('anthropic/claude-sonnet-4.5'),
        decision_id: lookups.decision.blocked,
        guardrail_id: lookups.guardrail.output,
        fired_detector_ids: [lookups.detector.toxicity, lookups.detector.pii],
        enkrypt_credits_cost: 2,
        charged_microdollars: 200,
        latency_ms: 60,
        created_at: hoursAgo(1),
      });
      const usage = usageRow({
        organization_id: organization.id,
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
      });
      await db.insert(microdollar_usage).values(usage);
      const allowed = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        microdollar_usage_id: usage.id,
        requested_model_id: await usageModelId('kilo-auto/balanced'),
        decision_id: lookups.decision.allowed,
        enkrypt_credits_cost: 1.5,
        charged_microdollars: 150,
        latency_ms: 40,
        created_at: hoursAgo(23),
      });
      const tooOld = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        decision_id: lookups.decision.blocked,
        charged_microdollars: 9_000,
        latency_ms: 9_000,
        created_at: tooOldAt,
      });
      const otherOrgRow = enkryptRow(lookups, {
        organization_numeric_id: otherOrganization.organization_numeric_id,
        decision_id: lookups.decision.blocked,
        charged_microdollars: 7_000,
        latency_ms: 7_000,
        created_at: hoursAgo(1),
      });
      await db.insert(enkrypt_usage_v2).values([allowed, tooOld, errored, otherOrgRow, blocked]);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.listEnkryptUsage({
        organizationId: organization.id,
      });

      expect(Array.isArray(result)).toBe(true);
      expect(result).toEqual([
        {
          id: errored.id,
          created_at: errored.created_at,
          user: { id: owner.id, name: owner.google_user_name, email: owner.google_user_email },
          session_id: null,
          request_id: errored.microdollar_usage_id,
          requested_model: null,
          outcome: 'error',
          fired_detectors: [],
          guardrail: 'input',
          charged_microdollars: 0,
          latency_ms: null,
        },
        {
          id: blocked.id,
          created_at: blocked.created_at,
          user: { id: member.id, name: member.google_user_name, email: member.google_user_email },
          session_id: 'ses_enkrypt_blocked',
          request_id: blocked.microdollar_usage_id,
          requested_model: 'anthropic/claude-sonnet-4.5',
          outcome: 'blocked',
          fired_detectors: ['pii', 'toxicity'],
          guardrail: 'output',
          charged_microdollars: 200,
          latency_ms: 60,
        },
        {
          id: allowed.id,
          created_at: allowed.created_at,
          user: { id: owner.id, name: owner.google_user_name, email: owner.google_user_email },
          session_id: null,
          request_id: usage.id,
          requested_model: 'kilo-auto/balanced',
          outcome: 'allowed',
          fired_detectors: [],
          guardrail: 'input',
          charged_microdollars: 150,
          latency_ms: 40,
        },
      ]);
      for (const row of result) {
        expect(row).not.toHaveProperty('enkrypt_credits_cost');
        expect(row).not.toHaveProperty('api_kind');
        expect(row).not.toHaveProperty('added_latency_ms');
      }
    });

    it('returns a call without a request id, session or requested model with nulls', async () => {
      const lookups = await enkryptLookups();
      const withoutRequestId = {
        ...enkryptRow(lookups, {
          organization_numeric_id: organization.organization_numeric_id,
          created_at: minutesAgo(1),
        }),
        microdollar_usage_id: null,
      };
      const otherUserWithoutRequestId = {
        ...enkryptRow(lookups, {
          organization_numeric_id: organization.organization_numeric_id,
          user_numeric_id: member.user_numeric_id,
          created_at: minutesAgo(2),
        }),
        microdollar_usage_id: null,
      };
      await db.insert(enkrypt_usage_v2).values([withoutRequestId, otherUserWithoutRequestId]);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.listEnkryptUsage({
        organizationId: organization.id,
      });

      expect(result).toEqual([
        expect.objectContaining({
          id: withoutRequestId.id,
          session_id: null,
          request_id: null,
          requested_model: null,
          outcome: 'allowed',
          fired_detectors: [],
        }),
        expect.objectContaining({
          id: otherUserWithoutRequestId.id,
          session_id: null,
          request_id: null,
          requested_model: null,
          outcome: 'allowed',
          fired_detectors: [],
        }),
      ]);
    });

    it(`returns at most ${REQUEST_LOGS_LIMIT} calls, newest first`, async () => {
      const lookups = await enkryptLookups();
      const rows = Array.from({ length: REQUEST_LOGS_LIMIT + 1 }, (_, index) =>
        enkryptRow(lookups, {
          organization_numeric_id: organization.organization_numeric_id,
          created_at: isoAt(Date.now() - (index + 1) * MINUTE_MS),
        })
      );
      await db.insert(enkrypt_usage_v2).values(rows);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.listEnkryptUsage({
        organizationId: organization.id,
      });

      expect(result.map(row => row.id)).toEqual(
        rows.slice(0, REQUEST_LOGS_LIMIT).map(row => row.id)
      );
    });

    it('returns the 24 hours leading up to the start time, including the start', async () => {
      const lookups = await enkryptLookups();
      const startMs = Date.now() - 3 * DAY_MS;
      const partitions = await provisionEnkryptUsagePartitions(db, new Date(startMs - DAY_MS));
      expect(partitions.errors).toEqual([]);
      const atStart = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        created_at: isoAt(startMs),
      });
      const insideWindow = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        created_at: isoAt(startMs - 23 * HOUR_MS),
      });
      const atBoundary = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        created_at: isoAt(startMs - DAY_MS),
      });
      const afterStart = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        created_at: isoAt(startMs + MINUTE_MS),
      });
      await db.insert(enkrypt_usage_v2).values([atStart, insideWindow, atBoundary, afterStart]);

      await expect(listEnkryptIds({ startTime: isoAt(startMs) })).resolves.toEqual([
        atStart.id,
        insideWindow.id,
      ]);
    });

    it('rejects a start time older than 365 days with BAD_REQUEST', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.requestLogs.listEnkryptUsage({
          organizationId: organization.id,
          startTime: isoAt(Date.now() - 366 * DAY_MS),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('filters by user, decision outcome, and guardrail', async () => {
      const lookups = await enkryptLookups();
      const allowed = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        guardrail_id: lookups.guardrail.input,
        created_at: minutesAgo(1),
      });
      const flagged = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        guardrail_id: lookups.guardrail.output,
        fired_detector_ids: [lookups.detector.pii],
        created_at: minutesAgo(2),
      });
      const blocked = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        user_numeric_id: member.user_numeric_id,
        decision_id: lookups.decision.blocked,
        fired_detector_ids: [lookups.detector.injection_attack],
        created_at: minutesAgo(3),
      });
      const errored = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        decision_id: lookups.decision.error,
        guardrail_id: lookups.guardrail.output,
        created_at: minutesAgo(4),
      });
      expect(allowed.fired_detector_ids).toBeNull();
      await db.insert(enkrypt_usage_v2).values([allowed, flagged, blocked, errored]);

      await expect(listEnkryptIds({ outcome: 'allowed' })).resolves.toEqual([allowed.id]);
      await expect(listEnkryptIds({ outcome: 'flagged' })).resolves.toEqual([flagged.id]);
      await expect(listEnkryptIds({ outcome: 'blocked' })).resolves.toEqual([blocked.id]);
      await expect(listEnkryptIds({ outcome: 'error' })).resolves.toEqual([errored.id]);
      await expect(listEnkryptIds({ guardrail: 'input' })).resolves.toEqual([
        allowed.id,
        blocked.id,
      ]);
      await expect(listEnkryptIds({ guardrail: 'output' })).resolves.toEqual([
        flagged.id,
        errored.id,
      ]);
      await expect(listEnkryptIds({ userId: member.id })).resolves.toEqual([blocked.id]);
      await expect(listEnkryptIds({ userId: owner.id, guardrail: 'output' })).resolves.toEqual([
        flagged.id,
        errored.id,
      ]);
    });
  });

  describe('getEnkryptRequestDetails', () => {
    it('rejects a plain member with UNAUTHORIZED', async () => {
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.organizations.requestLogs.getEnkryptRequestDetails({
          organizationId: organization.id,
          requestId: randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('returns NOT_FOUND for a request without Enkrypt calls in the organization', async () => {
      const lookups = await enkryptLookups();
      const otherOrgCall = enkryptRow(lookups, {
        organization_numeric_id: otherOrganization.organization_numeric_id,
        microdollar_usage_id: randomUUID(),
      });
      await db.insert(enkrypt_usage_v2).values(otherOrgCall);
      const usage = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(usage);

      const caller = await createCallerForUser(owner.id);
      const originalSelect = readDb.select.bind(readDb);
      const isInferenceUsageSelect = (fields: unknown): boolean =>
        fields !== null && typeof fields === 'object' && 'inference_provider' in fields;
      let inferenceUsageSelects = 0;
      const selectSpy = jest.spyOn(readDb, 'select').mockImplementation((fields?: unknown) => {
        if (isInferenceUsageSelect(fields)) inferenceUsageSelects++;
        return Reflect.apply(originalSelect, readDb, fields === undefined ? [] : [fields]);
      });
      const metadataMock = jest.mocked(readRequestLogMetadata);
      metadataMock.mockClear();
      try {
        for (const requestId of [otherOrgCall.microdollar_usage_id, usage.id]) {
          await expect(
            caller.organizations.requestLogs.getEnkryptRequestDetails({
              organizationId: organization.id,
              requestId,
            })
          ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        }
        expect(inferenceUsageSelects).toBe(0);
        expect(metadataMock).not.toHaveBeenCalled();
      } finally {
        selectSpy.mockRestore();
      }
    });

    it('does not return a call without a request id for any request id', async () => {
      const lookups = await enkryptLookups();
      await db.insert(enkrypt_usage_v2).values({
        ...enkryptRow(lookups, {
          organization_numeric_id: organization.organization_numeric_id,
        }),
        microdollar_usage_id: null,
      });

      const caller = await createCallerForUser(owner.id);
      for (const requestId of [randomUUID(), '00000000-0000-0000-0000-000000000000']) {
        await expect(
          caller.organizations.requestLogs.getEnkryptRequestDetails({
            organizationId: organization.id,
            requestId,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    });

    it('returns the calls of a blocked request without inference usage, oldest first', async () => {
      const lookups = await enkryptLookups();
      const requestId = randomUUID();
      const sessionNumericId = await usageSessionId('ses_enkrypt_details');
      const logOnly = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        session_numeric_id: sessionNumericId,
        microdollar_usage_id: requestId,
        fired_detector_ids: [lookups.detector.pii],
        latency_ms: 0,
        created_at: minutesAgo(1),
      });
      const blocking = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        session_numeric_id: sessionNumericId,
        microdollar_usage_id: requestId,
        decision_id: lookups.decision.blocked,
        fired_detector_ids: [lookups.detector.injection_attack],
        latency_ms: 80,
        created_at: minutesAgo(2),
      });
      const otherRequest = enkryptRow(lookups, {
        organization_numeric_id: organization.organization_numeric_id,
        microdollar_usage_id: randomUUID(),
      });
      await db.insert(enkrypt_usage_v2).values([logOnly, blocking, otherRequest]);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getEnkryptRequestDetails({
        organizationId: organization.id,
        requestId,
      });

      expect(result).toEqual({
        calls: [
          expect.objectContaining({
            id: blocking.id,
            request_id: requestId,
            outcome: 'blocked',
            session_id: 'ses_enkrypt_details',
            fired_detectors: ['injection_attack'],
            latency_ms: 80,
          }),
          expect.objectContaining({
            id: logOnly.id,
            request_id: requestId,
            outcome: 'flagged',
            session_id: 'ses_enkrypt_details',
            fired_detectors: ['pii'],
            latency_ms: 0,
          }),
        ],
        inference: null,
        metadata: { status: 'not-configured' },
      });
    });

    it('returns the inference usage of a request that reached the model', async () => {
      const lookups = await enkryptLookups();
      const usage = usageRow({
        organization_id: organization.id,
        cost: 4_200,
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
        inference_provider: 'deepinfra',
      });
      await db.insert(microdollar_usage).values(usage);
      await db.insert(enkrypt_usage_v2).values(
        enkryptRow(lookups, {
          organization_numeric_id: organization.organization_numeric_id,
          microdollar_usage_id: usage.id,
        })
      );

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getEnkryptRequestDetails({
        organizationId: organization.id,
        requestId: usage.id,
      });

      expect(result.inference).toEqual({
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
        provider: 'DeepInfra',
        cost_microdollars: 4_200,
      });
      expect(result.calls).toMatchObject([{ request_id: usage.id, outcome: 'allowed' }]);
    });
  });

  describe('getDetails', () => {
    it('returns NOT_FOUND for a request of another organization', async () => {
      const otherOrgRow = usageRow({ organization_id: otherOrganization.id });
      await db.insert(microdollar_usage).values(otherOrgRow);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(otherOrgRow.id, { parent_session_id: 'ses_other_org' }));

      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: otherOrgRow.id,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('denies a member and a non-member access to recorded request details', async () => {
      const usage = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(usage);
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(usage.id, {
          task_type: TASK_TYPE_CODES.debugging,
          parent_session_id: 'ses_restricted',
        })
      );
      const outsider = await insertTestUser();

      for (const user of [member, outsider]) {
        const caller = await createCallerForUser(user.id);
        await expect(
          caller.organizations.requestLogs.getDetails({
            organizationId: organization.id,
            usageId: usage.id,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }
    });

    it('returns recorded details to a billing manager who inherits access', async () => {
      const usage = usageRow({ organization_id: otherOrganization.id });
      await db.insert(microdollar_usage).values(usage);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(usage.id, { parent_session_id: 'ses_child_org_parent' }));
      await db
        .update(organizations)
        .set({ parent_organization_id: organization.id })
        .where(eq(organizations.id, otherOrganization.id));
      try {
        const caller = await createCallerForUser(billingManager.id);
        await expect(
          caller.organizations.requestLogs.getDetails({
            organizationId: otherOrganization.id,
            usageId: usage.id,
          })
        ).resolves.toMatchObject({ request: { parent_session_id: 'ses_child_org_parent' } });
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, otherOrganization.id));
      }
    });

    it('returns a request older than 24 hours', async () => {
      const oldRow = usageRow({
        organization_id: organization.id,
        created_at: hoursAgo(3 * 24),
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
      });
      await db.insert(microdollar_usage).values(oldRow);

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getDetails({
        organizationId: organization.id,
        usageId: oldRow.id,
      });

      expect(result.request).toMatchObject({
        model: 'openai/gpt-5',
        requested_model: 'openai/gpt-5',
        auto_model: null,
        reasoning_setting: null,
        parent_session_id: null,
        auto_routing: null,
      });
    });

    it('returns NOT_FOUND for an unknown request', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('rejects a usage id that is not a UUID', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: 'not-a-uuid',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('returns the request fields and not-configured metadata without an R2 bucket', async () => {
      const usage = usageRow({
        organization_id: organization.id,
        provider: 'openrouter',
        inference_provider: 'deepinfra',
        model: 'moonshotai/kimi-k2',
        requested_model: 'moonshotai/kimi-k2',
        cache_write_tokens: 42,
      });
      await db.insert(microdollar_usage).values(usage);
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(usage.id, {
          status_code: 200,
          finish_reason_id: await finishReasonId('stop'),
          api_kind_id: await apiKindId('chat_completions'),
          streamed: true,
          cancelled: false,
          is_free: false,
          session_id: 'ses_request_logs_test',
        })
      );

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getDetails({
        organizationId: organization.id,
        usageId: usage.id,
      });

      expect(result).toEqual({
        request: {
          model: 'moonshotai/kimi-k2',
          requested_model: 'moonshotai/kimi-k2',
          provider: 'openrouter',
          inference_provider: 'deepinfra',
          cache_write_tokens: 42,
          status_code: 200,
          finish_reason: 'stop',
          api_kind: 'chat_completions',
          streamed: true,
          auto_model: null,
          session_id: 'ses_request_logs_test',
          editor_name: null,
          mode: null,
          inference_region: null,
          reasoning_setting: null,
          parent_session_id: null,
          auto_routing: null,
        },
        metadata: { status: 'not-configured' },
        upstream_id: null,
        gateway_region: null,
      });
    });

    it('returns the auto model of an auto request', async () => {
      const usage = usageRow({
        organization_id: organization.id,
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
      });
      await db.insert(microdollar_usage).values(usage);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(usage.id, { auto_model_id: await autoModelId('kilo-auto/balanced') }));

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getDetails({
        organizationId: organization.id,
        usageId: usage.id,
      });

      expect(result.request).toMatchObject({
        model: 'moonshotai/kimi-k2',
        requested_model: 'kilo-auto/balanced',
        auto_model: 'kilo-auto/balanced',
        auto_routing: null,
      });
    });

    it('returns a parent session on a direct-model request', async () => {
      const usage = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(usage);
      await db
        .insert(microdollar_usage_metadata)
        .values(metadataRow(usage.id, { parent_session_id: 'ses_manual_parent' }));

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getDetails({
        organizationId: organization.id,
        usageId: usage.id,
      });
      expect(result.request).toMatchObject({
        auto_model: null,
        parent_session_id: 'ses_manual_parent',
        auto_routing: null,
      });
    });

    it('returns the recorded Auto decision independently of the served model and reasoning', async () => {
      const usage = usageRow({
        organization_id: organization.id,
        model: 'served/model',
        requested_model: 'dispatched/model',
      });
      await db.insert(microdollar_usage).values(usage);

      const [reasoning] = await db
        .insert(reasoning_setting)
        .values({ reasoning_setting: 'effort:high' })
        .returning();
      const [pickedModel] = await db
        .insert(routing_model)
        .values({ routing_model: 'picked/model' })
        .returning();
      const [pickedVariant] = await db
        .insert(routing_variant)
        .values({ routing_variant: 'medium' })
        .returning();
      const [freshModel] = await db
        .insert(routing_model)
        .values({ routing_model: 'fresh/model' })
        .returning();
      const [freshVariant] = await db
        .insert(routing_variant)
        .values({ routing_variant: 'low' })
        .returning();
      const [tableVersion] = await db
        .insert(routing_table_version)
        .values({ routing_table_version: 'bench-v9' })
        .returning();
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(usage.id, {
          auto_model_id: await autoModelId('kilo-auto/efficient'),
          reasoning_setting_id: reasoning.reasoning_setting_id,
          parent_session_id: ' ses_parent ',
          task_type: TASK_TYPE_CODES.debugging,
          subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
          context_complexity: CONTEXT_COMPLEXITY_CODES.large,
          reasoning_complexity: REASONING_COMPLEXITY_CODES.medium,
          risk_level: RISK_LEVEL_CODES.low,
          execution_mode: EXECUTION_MODE_CODES.code_change,
          requires_tools: false,
          routing_outcome: ROUTING_OUTCOME_CODES.fallback,
          classification_source: CLASSIFICATION_SOURCE_CODES.fresh,
          model_switched: true,
          switch_reason: SWITCH_REASON_CODES.cost,
          picked_model_id: pickedModel.routing_model_id,
          picked_variant_id: pickedVariant.routing_variant_id,
          routing_table_version_id: tableVersion.routing_table_version_id,
          fresh_pick_mode: ROUTING_MODE_CODES.cheapest,
          routing_mode_setting: ROUTING_MODE_CODES.best_accuracy,
          routing_mode_source: ROUTING_MODE_SOURCE_CODES.org,
          routing_mode_override: ROUTING_MODE_OVERRIDE_CODES.low_confidence,
          fresh_pick_model_id: freshModel.routing_model_id,
          fresh_pick_variant_id: freshVariant.routing_variant_id,
          routing_candidates: [
            {
              model: 'fresh/model',
              variant: 'low',
              accuracy: 0.9,
              avgCostUsd: 0.01,
              estimatedRequestCostUsd: null,
            },
          ],
          routing_candidate_count: 1,
        })
      );

      for (const user of [owner, admin, billingManager]) {
        const caller = await createCallerForUser(user.id);
        const result = await caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: usage.id,
        });
        expect(result.request).toMatchObject({
          model: 'served/model',
          requested_model: 'dispatched/model',
          auto_model: 'kilo-auto/efficient',
          reasoning_setting: 'effort:high',
          parent_session_id: ' ses_parent ',
        });
        expect(result.request.auto_routing).toEqual({
          task_type: 'debugging',
          subtask_type: 'bug_fixing',
          context_complexity: 'large',
          reasoning_complexity: 'medium',
          risk_level: 'low',
          execution_mode: 'code_change',
          requires_tools: false,
          routing_outcome: 'fallback',
          classification_source: 'fresh',
          model_switched: true,
          switch_reason: 'cost',
          picked_model: 'picked/model',
          picked_variant: 'medium',
          routing_table_version: 'bench-v9',
          fresh_pick_mode: 'cheapest',
          routing_mode_setting: 'best_accuracy',
          routing_mode_source: 'org',
          routing_mode_override: 'low_confidence',
          fresh_pick_model: 'fresh/model',
          fresh_pick_variant: 'low',
        });
        expect(result.metadata).toEqual({ status: 'not-configured' });
      }
    });

    it('returns null for a request with only blank optional decision text', async () => {
      const usage = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(usage);
      const [reasoning] = await db
        .insert(reasoning_setting)
        .values({ reasoning_setting: '' })
        .returning();
      const [model] = await db.insert(routing_model).values({ routing_model: '  ' }).returning();
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(usage.id, {
          reasoning_setting_id: reasoning.reasoning_setting_id,
          parent_session_id: '',
          picked_model_id: model.routing_model_id,
        })
      );

      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.organizations.requestLogs.getDetails({
          organizationId: organization.id,
          usageId: usage.id,
        })
      ).resolves.toMatchObject({
        request: { reasoning_setting: null, parent_session_id: null, auto_routing: null },
      });
    });

    it('preserves the known parts of a sticky decision when optional data is missing or unknown', async () => {
      const usage = usageRow({ organization_id: organization.id });
      await db.insert(microdollar_usage).values(usage);
      await db.insert(microdollar_usage_metadata).values(
        metadataRow(usage.id, {
          auto_model_id: await autoModelId('kilo-auto/frontier'),
          task_type: 0,
          subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
          routing_outcome: ROUTING_OUTCOME_CODES.auto,
          classification_source: CLASSIFICATION_SOURCE_CODES.sticky,
          model_switched: false,
          switch_reason: 32000,
          picked_model_id: -1,
          reasoning_setting_id: -1,
          parent_session_id: ' \t',
        })
      );

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.requestLogs.getDetails({
        organizationId: organization.id,
        usageId: usage.id,
      });
      expect(result.request).toMatchObject({
        auto_model: 'kilo-auto/frontier',
        reasoning_setting: null,
        parent_session_id: null,
        auto_routing: {
          task_type: null,
          subtask_type: 'bug_fixing',
          context_complexity: null,
          reasoning_complexity: null,
          risk_level: null,
          execution_mode: null,
          requires_tools: null,
          routing_outcome: 'auto',
          classification_source: 'sticky',
          model_switched: false,
          switch_reason: null,
          picked_model: null,
          picked_variant: null,
        },
      });
    });
  });
});
