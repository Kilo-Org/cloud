import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomInt, randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  github_app_installations,
  platform_integrations,
  security_agent_commands,
  work_grant_root_retirements,
  type User,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { SECURITY_CONFIG_CONFLICT_CODE } from '@kilocode/app-shared/security-agent';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import type { TRPCError } from '@trpc/server';

const mockEnqueueBacklogFindings = jest.fn<(params: { tx?: unknown }) => Promise<number>>();
const mockUpsertOwnerAutoAnalysisEnabledAt =
  jest.fn<(owner: unknown, tx?: unknown, options?: { overwrite?: boolean }) => Promise<void>>();

jest.mock('./security-analysis', () => ({
  upsertOwnerAutoAnalysisEnabledAt: mockUpsertOwnerAutoAnalysisEnabledAt,
  enqueueBacklogFindings: mockEnqueueBacklogFindings,
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({ environment: 'development', issuer: 'http://127.0.0.1:9417' }),
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    issuer: 'http://127.0.0.1:9417',
  }),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: () => Promise.resolve('fixture-service-token'),
  stsServiceToken: () => Promise.resolve('fixture-service-token'),
  stsServiceTokenFrom: () => Promise.resolve('fixture-service-token'),
}));

import type * as securityConfigModule from './security-config';
import type * as workGrantModule from '@/lib/agent-config/db/unattended-work-grants';

let drainPendingWorkGrantRevocations: typeof workGrantModule.drainPendingWorkGrantRevocations;
let enrollWorkGrants: typeof workGrantModule.enrollWorkGrants;

let saveSecurityAgentConfigWithRevision: typeof securityConfigModule.saveSecurityAgentConfigWithRevision;
let setSecurityAgentEnabled: typeof securityConfigModule.setSecurityAgentEnabled;

beforeAll(async () => {
  ({ saveSecurityAgentConfigWithRevision, setSecurityAgentEnabled } =
    await import('./security-config'));
  ({ drainPendingWorkGrantRevocations, enrollWorkGrants } =
    await import('@/lib/agent-config/db/unattended-work-grants'));
});

let user: User;

beforeEach(async () => {
  jest.clearAllMocks();
  user = await insertTestUser();
  await db.delete(agent_configs).where(sql`true`);
  await db.delete(security_agent_commands).where(sql`true`);
  await db.delete(work_grant_root_retirements).where(sql`true`);
});

function owner() {
  return { type: 'user' as const, id: user.id, userId: user.id };
}

async function readRevision(): Promise<number | null> {
  const [row] = await db
    .select({ config_revision: agent_configs.config_revision })
    .from(agent_configs)
    .where(eq(agent_configs.owned_by_user_id, user.id));
  return row?.config_revision ?? null;
}

async function readEnabled(): Promise<boolean | null> {
  const [row] = await db
    .select({ is_enabled: agent_configs.is_enabled })
    .from(agent_configs)
    .where(eq(agent_configs.owned_by_user_id, user.id));
  return row?.is_enabled ?? null;
}

async function insertStoredConfig(params: { isEnabled: boolean }) {
  await db.insert(agent_configs).values({
    owned_by_organization_id: null,
    owned_by_user_id: user.id,
    agent_type: 'security_scan',
    platform: 'github',
    config: {},
    is_enabled: params.isEnabled,
    created_by: user.id,
    config_revision: 1,
  });
}

it('rolls back enablement when the issuer refuses enrollment', async () => {
  const enrollWorkGrant = async () => {
    throw new Error('Issuer refused work enrollment');
  };
  await expect(
    saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: null,
      workGrant: { enroll: enrollWorkGrant, integration: async () => randomUUID() },
    })
  ).rejects.toThrow('Issuer refused work enrollment');
  expect(await readEnabled()).toBeNull();
});

it('rejects a gone authorizer before enrolling a security work grant', async () => {
  const blocked = await insertTestUser({
    blocked_reason: 'soft-deleted at 2026-12-20T00:00:00.000Z',
  });
  const enroll = jest.fn(async () => ({ id: randomUUID(), authorizer: blocked.id }));
  await expect(
    saveSecurityAgentConfigWithRevision({
      owner: { type: 'user', id: blocked.id, userId: blocked.id },
      config: { auto_analysis_enabled: true },
      isEnabled: true,
      createdBy: blocked.id,
      expectedRevision: null,
      workGrant: { enroll, integration: async () => randomUUID() },
    })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(enroll).not.toHaveBeenCalled();
});

it('runs the integration preflight before enrolling a security work grant', async () => {
  const enroll = jest.fn(async () => ({ id: randomUUID(), authorizer: user.id }));
  const preflight = jest.fn(async () => {
    throw new Error('Integration preflight refused');
  });
  await expect(
    saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: null,
      workGrant: { enroll, preflight, integration: async () => randomUUID() },
    })
  ).rejects.toThrow('Integration preflight refused');
  expect(preflight).toHaveBeenCalledTimes(1);
  expect(enroll).not.toHaveBeenCalled();
  expect(await readEnabled()).toBeNull();
});

it('rejects an agent-only GitHub connection before enrolling a security work grant', async () => {
  const installationId = randomUUID();
  const integrationId = randomUUID();
  const installationNumber = String(randomInt(100_000_000_000, 999_999_999_999));
  const enroll = jest.fn(async () => ({ id: randomUUID(), authorizer: user.id }));
  await db.insert(github_app_installations).values({
    id: installationId,
    installation_id: installationNumber,
    github_app_type: 'standard',
    lifecycle_state: 'active',
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_user_id: user.id,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    github_connection_role: 'agent_only',
    github_app_type: 'standard',
    github_installation_id: installationId,
    platform_installation_id: installationNumber,
  });
  try {
    await expect(
      saveSecurityAgentConfigWithRevision({
        owner: owner(),
        config: { auto_analysis_enabled: true },
        isEnabled: true,
        createdBy: user.id,
        expectedRevision: null,
        workGrant: { enroll, integration: async () => integrationId },
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(enroll).not.toHaveBeenCalled();
    expect(await readEnabled()).toBeNull();
  } finally {
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installationId));
  }
});

it('enrolls outside the transaction and retires the grant when the transaction rejects', async () => {
  const grantId = randomUUID();
  const enrollmentTransactions: unknown[] = [];
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 503 }));
  try {
    await expect(
      saveSecurityAgentConfigWithRevision({
        owner: owner(),
        config: { auto_analysis_enabled: true },
        isEnabled: true,
        createdBy: user.id,
        expectedRevision: 7,
        workGrant: {
          enroll: async (_target, tx) => {
            enrollmentTransactions.push(tx);
            return { id: grantId, authorizer: user.id };
          },
          integration: async () => randomUUID(),
        },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(enrollmentTransactions).toEqual([undefined]);
    expect(
      await db.query.work_grant_root_retirements.findFirst({
        where: eq(work_grant_root_retirements.grant_id, grantId),
      })
    ).toMatchObject({
      grant_id: grantId,
      target: expect.stringMatching(/^security-config:/),
      authorizer_id: user.id,
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:9417/internal/work-grants/revoke',
      expect.anything()
    );
  } finally {
    fetch.mockRestore();
  }
});

it('records and publishes retirements for fulfilled grants when a batch enrollment fails', async () => {
  const grantId = randomUUID();
  const retiredTarget = `review-installation:${randomUUID()}` as `review-installation:${string}`;
  const failedTarget = `review-installation:${randomUUID()}` as `review-installation:${string}`;
  let recordedBeforeRevoke = false;
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
    const body = JSON.parse(init.body) as { grant_id: string };
    const row = await db.query.work_grant_root_retirements.findFirst({
      where: eq(work_grant_root_retirements.grant_id, body.grant_id),
    });
    recordedBeforeRevoke = row?.grant_id === grantId;
    return new Response(null, { status: 204 });
  });
  try {
    await expect(
      enrollWorkGrants(
        async candidate => {
          if (candidate === failedTarget) throw new Error('Enrollment refused');
          return { id: grantId, authorizer: user.id };
        },
        [retiredTarget, failedTarget]
      )
    ).rejects.toThrow('Enrollment refused');
    expect(recordedBeforeRevoke).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:9417/internal/work-grants/revoke',
      expect.objectContaining({ method: 'POST' })
    );
    expect(
      await db.query.work_grant_root_retirements.findFirst({
        where: eq(work_grant_root_retirements.grant_id, grantId),
      })
    ).toBeUndefined();
  } finally {
    fetch.mockRestore();
  }
});

it('retires old authority before sending revoke, retries failure, and enrolls a fresh root', async () => {
  const read = async () => {
    const [row] = await db
      .select()
      .from(agent_configs)
      .where(eq(agent_configs.owned_by_user_id, user.id));
    if (!row) throw new Error('Missing fixture configuration');
    return row;
  };
  const firstGrant = randomUUID();
  const retirementQuery = db
    .select()
    .from(work_grant_root_retirements)
    .where(eq(work_grant_root_retirements.grant_id, firstGrant));
  const secondGrant = randomUUID();
  const integrationId = randomUUID();
  const integration = async () => integrationId;
  const first = await saveSecurityAgentConfigWithRevision({
    owner: owner(),
    config: { auto_analysis_enabled: true },
    isEnabled: true,
    createdBy: user.id,
    expectedRevision: null,
    workGrant: { enroll: async () => ({ id: firstGrant, authorizer: user.id }), integration },
  });
  const row = await read();
  const target = `security-config:${row.id}`;
  expect(row.runtime_state?.uts_work_grants).toEqual({ [target]: firstGrant });

  const unrelated = `review-installation:${randomUUID()}:42`;
  const unrelatedGrant = randomUUID();
  await db
    .update(agent_configs)
    .set({
      runtime_state: sql`${agent_configs.runtime_state} || ${JSON.stringify({
        previous_state: 'preserved',
        uts_work_grants: { [target]: firstGrant, [unrelated]: unrelatedGrant },
      })}::jsonb`,
    })
    .where(eq(agent_configs.id, row.id));

  const requests: unknown[] = [];
  let published = false;
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe('http://127.0.0.1:9417/internal/work-grants/revoke');
    expect(init?.headers).toHaveProperty(
      'Authorization',
      ['Bearer', 'fixture-service-token'].join(' ')
    );
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
    requests.push(JSON.parse(init.body));
    const live = await read();
    expect(live.is_enabled).toBe(false);
    expect(live.runtime_state?.uts_work_grants).toEqual({ [unrelated]: unrelatedGrant });
    expect(await retirementQuery).toEqual([
      expect.objectContaining({ grant_id: firstGrant, target }),
    ]);
    return new Response(null, { status: published ? 204 : 503 });
  });
  try {
    await expect(setSecurityAgentEnabled(owner(), false)).resolves.toBeUndefined();
    expect(await readEnabled()).toBe(false);
    expect(await retirementQuery).toEqual([
      expect.objectContaining({ grant_id: firstGrant, target }),
    ]);
    published = true;
    await db
      .update(work_grant_root_retirements)
      .set({ due_at: sql`now()` })
      .where(eq(work_grant_root_retirements.grant_id, firstGrant));
    await expect(drainPendingWorkGrantRevocations()).resolves.toEqual({
      pendingGrants: 1,
      failedGrants: 0,
    });
    expect(await retirementQuery).toEqual([]);
    expect(requests).toEqual([
      { grant_id: firstGrant, target },
      { grant_id: firstGrant, target },
    ]);

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: {},
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: first.newRevision,
      workGrant: {
        integration,
        enroll: async id => {
          expect(id).toBe(target);
          return { id: secondGrant, authorizer: user.id };
        },
      },
    });
    expect((await read()).runtime_state).toEqual({
      previous_state: 'preserved',
      uts_work_grants: { [target]: secondGrant, [unrelated]: unrelatedGrant },
      uts_work_grant_integrations: { [target]: integrationId },
      uts_work_grant_authorizers: { [target]: user.id },
      uts_work_grant_removed_repository_ids: {},
    });
  } finally {
    fetch.mockRestore();
  }
});

it('does not recreate missing automatic analysis consent on a settings edit, but rotates a stale root on enable', async () => {
  await insertStoredConfig({ isEnabled: true });
  const config = eq(agent_configs.owned_by_user_id, user.id);
  await db
    .update(agent_configs)
    .set({ config: { auto_analysis_enabled: true } })
    .where(config);
  const renewed = randomUUID();
  const old = randomUUID();
  const integrationId = randomUUID();
  const read = () => db.query.agent_configs.findFirst({ where: config });
  const auth = {
    enroll: async () => ({ id: renewed, authorizer: user.id }),
    integration: async () => integrationId,
  };
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 404 }));
  try {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      createdBy: user.id,
      expectedRevision: 1,
      config: { sla_notifications_enabled: true },
      workGrant: auth,
    });
    const row = await read();
    expect(row?.config).toMatchObject({
      sla_notifications_enabled: true,
      auto_analysis_enabled: true,
    });
    expect(row?.runtime_state?.uts_work_grants).toBeUndefined();
    const target = `security-config:${row?.id}`;
    await db
      .update(agent_configs)
      .set({
        runtime_state: {
          uts_work_grants: { [target]: old },
          uts_work_grant_integrations: { [target]: integrationId },
        },
      })
      .where(config);

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      createdBy: user.id,
      expectedRevision: 2,
      isEnabled: true,
      config: {},
      workGrant: auth,
    });
    expect((await read())?.runtime_state?.uts_work_grants).toEqual({ [target]: renewed });
    expect(
      await db.query.work_grant_root_retirements.findFirst({
        where: eq(work_grant_root_retirements.grant_id, old),
      })
    ).toMatchObject({ grant_id: old, target });
  } finally {
    fetch.mockRestore();
  }
});

describe('saveSecurityAgentConfigWithRevision', () => {
  it('writes config_revision 1 on the first insert', async () => {
    const outcome = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
    });

    expect(outcome.newRevision).toBe(1);
    expect(await readRevision()).toBe(1);
  });

  it('increments the revision on an update with the current revision', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
    });

    const outcome = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: false },
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(outcome.newRevision).toBe(2);
    expect(await readRevision()).toBe(2);
  });

  it('conflicts on a stale revision and leaves the config unchanged', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
    });
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: false },
      createdBy: user.id,
      expectedRevision: 1,
    });

    // A second writer still holds revision 1, so its save must lose, and the
    // refusal carries the stable code a device maps onto its own copy.
    const error = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: 1,
    }).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: 'CONFLICT' });
    const cause = (error as TRPCError).cause;
    expect(cause).toBeInstanceOf(UpstreamApiError);
    expect((cause as UpstreamApiError).upstreamCode).toBe(SECURITY_CONFIG_CONFLICT_CODE);

    expect(await readRevision()).toBe(2);
  });

  it('conflicts when a first insert races an already-existing row', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
    });

    await expect(
      saveSecurityAgentConfigWithRevision({
        owner: owner(),
        config: { auto_analysis_enabled: false },
        createdBy: user.id,
        expectedRevision: null,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rolls back the config write when the backlog enqueue throws', async () => {
    mockEnqueueBacklogFindings.mockRejectedValue(new Error('database unavailable'));

    await expect(
      saveSecurityAgentConfigWithRevision({
        owner: owner(),
        config: { auto_analysis_enabled: true },
        createdBy: user.id,
        expectedRevision: null,
        enqueueAnalysis: { owner: { userId: user.id }, minSeverity: 'high' },
      })
    ).rejects.toThrow('database unavailable');

    // The config write was rolled back with the enqueue failure.
    expect(await readRevision()).toBeNull();
  });

  it('records the activation boundary in the same transaction as the enqueue', async () => {
    mockEnqueueBacklogFindings.mockResolvedValue(0);

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
      enqueueAnalysis: { owner: { userId: user.id }, minSeverity: 'high' },
    });

    // Same tx object for both: no worker can claim a queued backlog row before
    // the activation boundary it is judged against is committed.
    const enqueueTx = mockEnqueueBacklogFindings.mock.calls[0]?.[0].tx;
    expect(enqueueTx).toBeDefined();
    expect(mockUpsertOwnerAutoAnalysisEnabledAt).toHaveBeenCalledTimes(1);
    expect(mockUpsertOwnerAutoAnalysisEnabledAt.mock.calls[0]?.[1]).toBe(enqueueTx);
    expect(mockUpsertOwnerAutoAnalysisEnabledAt.mock.calls[0]?.[2]).toEqual({ overwrite: true });
  });

  it('preserves the activation boundary when auto-analysis stays enabled', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: null,
    });
    mockUpsertOwnerAutoAnalysisEnabledAt.mockClear();

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_analysis_enabled: true },
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(mockUpsertOwnerAutoAnalysisEnabledAt).toHaveBeenCalledTimes(1);
    expect(mockUpsertOwnerAutoAnalysisEnabledAt.mock.calls[0]?.[2]).toEqual({ overwrite: false });
  });

  it('skips the include-existing remediation command when approval is required', async () => {
    const outcome = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_remediation_enabled: true, auto_remediation_require_approval: true },
      createdBy: user.id,
      expectedRevision: null,
      enqueueRemediation: { owner: { userId: user.id } },
    });

    expect(outcome.existingRemediationCommandId).toBeUndefined();
    const commands = await db
      .select({ id: security_agent_commands.id })
      .from(security_agent_commands)
      .where(eq(security_agent_commands.owned_by_user_id, user.id));
    expect(commands).toHaveLength(0);
  });

  it('creates the include-existing remediation command when approval is not required', async () => {
    const outcome = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { auto_remediation_enabled: true, auto_remediation_require_approval: false },
      createdBy: user.id,
      expectedRevision: null,
      enqueueRemediation: { owner: { userId: user.id } },
    });

    expect(outcome.existingRemediationCommandId).toBeDefined();
    const commands = await db
      .select({
        id: security_agent_commands.id,
        command_type: security_agent_commands.command_type,
        result_metadata: security_agent_commands.result_metadata,
      })
      .from(security_agent_commands)
      .where(eq(security_agent_commands.owned_by_user_id, user.id));
    expect(commands).toHaveLength(1);
    expect(commands[0]?.command_type).toBe('apply_auto_remediation');
    expect(commands[0]?.result_metadata).toEqual({ actorUserId: user.id });
  });
});

describe('saveSecurityAgentConfigWithRevision enable state', () => {
  it('creates a first save disabled', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { sla_notification_min_severity: 'critical' },
      createdBy: user.id,
      expectedRevision: null,
    });

    expect(await readEnabled()).toBe(false);
  });

  it('leaves a disabled config disabled while storing the saved settings', async () => {
    await insertStoredConfig({ isEnabled: false });

    const outcome = await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { sla_notification_min_severity: 'critical' },
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(outcome.newRevision).toBe(2);
    expect(await readEnabled()).toBe(false);
    const [row] = await db
      .select({ config: agent_configs.config })
      .from(agent_configs)
      .where(eq(agent_configs.owned_by_user_id, user.id));
    expect(row?.config).toMatchObject({ sla_notification_min_severity: 'critical' });
  });

  it('leaves an enabled config enabled', async () => {
    await insertStoredConfig({ isEnabled: true });

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { sla_notification_min_severity: 'critical' },
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(await readEnabled()).toBe(true);
  });

  it('enables a disabled config when the caller asks for it', async () => {
    await insertStoredConfig({ isEnabled: false });

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(await readEnabled()).toBe(true);
  });

  it('creates an enabled first save when the caller asks for it', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: null,
    });

    expect(await readEnabled()).toBe(true);
  });

  it('disables through setSecurityAgentEnabled without moving the revision', async () => {
    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
      createdBy: user.id,
      expectedRevision: null,
    });

    await setSecurityAgentEnabled(owner(), false);

    expect(await readEnabled()).toBe(false);
    expect(await readRevision()).toBe(1);

    await saveSecurityAgentConfigWithRevision({
      owner: owner(),
      config: { sla_notification_min_severity: 'critical' },
      createdBy: user.id,
      expectedRevision: 1,
    });

    expect(await readEnabled()).toBe(false);
  });
});
