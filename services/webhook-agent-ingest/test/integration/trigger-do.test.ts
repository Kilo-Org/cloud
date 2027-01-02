import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';
import { requests, triggerConfig } from '../../src/db/sqlite-schema';
import {
  CONFIG_MEMO_TTL_MS,
  ENQUEUE_RECOVERY_BATCH_SIZE,
  type TriggerDO,
} from '../../src/dos/TriggerDO';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import { validateWebhookBody } from '@kilocode/worker-utils/webhook-body-validation';
import { skipIfRunningUnsupported } from '@kilocode/worker-utils/webhook-trigger-target';
import { logger } from '../../src/util/logger';
import {
  ACTIVE_RUN_STALE_AFTER_SECONDS,
  MAX_INFLIGHT_REQUESTS,
  MAX_REQUESTS,
} from '../../src/util/constants';
import {
  requestHistoryRow,
  seedTerminalRequestHistory,
  webhookRequest,
} from './request-history-fixtures';

async function expectSandboxAllocation(
  stub: DurableObjectStub<TriggerDO>,
  sandboxAllocation: SandboxAllocation | undefined
): Promise<void> {
  expect((await stub.getConfig())?.sandboxAllocation).toBe(sandboxAllocation);
  expect((await stub.getConfigForResponse())?.sandboxAllocation).toBe(sandboxAllocation);
  await runInDurableObject(stub, async (_instance, state) => {
    const row = drizzle(state.storage)
      .select({ sandboxAllocation: triggerConfig.sandbox_allocation })
      .from(triggerConfig)
      .get();
    expect(row?.sandboxAllocation).toBe(sandboxAllocation ?? null);
  });
}

async function expectEnvironmentId(
  stub: DurableObjectStub<TriggerDO>,
  environmentId: string | null
): Promise<void> {
  expect((await stub.getConfig())?.environmentId).toBe(environmentId);
  expect((await stub.getConfigForResponse())?.environmentId).toBe(environmentId);
  await runInDurableObject(stub, async (_instance, state) => {
    const row = drizzle(state.storage)
      .select({ environmentId: triggerConfig.environment_id })
      .from(triggerConfig)
      .get();
    expect(row?.environmentId).toBe(environmentId);
  });
}

describe('TriggerDO', () => {
  const testUserId = 'user123';
  const testOrgId = 'org456';
  const testTriggerId = 'test-trigger';
  const testUserNamespace = `user/${testUserId}`;
  const testOrgNamespace = `org/${testOrgId}`;

  it('fences stale reconfiguration and deletion to the registry row that owns the trigger', async () => {
    const triggerId = 'registry-fence';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`));
    const baseConfig = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
      promptTemplate: 'Run now',
    };
    const oldRowId = '00000000-0000-4000-8000-000000000011';
    const newRowId = '00000000-0000-4000-8000-000000000022';

    expect(
      await stub.configure(testUserNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'Old prompt',
        registryRowId: oldRowId,
        registryCreatedAtMs: 1_000,
      })
    ).toMatchObject({ success: true });
    expect(
      await stub.configure(testUserNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'New prompt',
        registryRowId: newRowId,
        registryCreatedAtMs: 2_000,
      })
    ).toMatchObject({ success: true });
    expect(
      await stub.configure(testUserNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'Stale prompt',
        registryRowId: oldRowId,
        registryCreatedAtMs: 1_000,
      })
    ).toEqual({ success: false });
    expect((await stub.getConfig())?.promptTemplate).toBe('New prompt');

    await stub.deleteTrigger({ rowId: oldRowId });
    expect((await stub.getConfig())?.promptTemplate).toBe('New prompt');

    await stub.deleteTrigger({ rowId: newRowId });
    expect(await stub.getConfig()).toBeNull();
  });

  it('lets a newer registry row replace immutable fields left by a reused trigger id', async () => {
    const triggerId = 'registry-replace';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`));
    const baseConfig = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
    };
    const oldRowId = '00000000-0000-4000-8000-000000000033';
    const newRowId = '00000000-0000-4000-8000-000000000044';

    expect(
      await stub.configure(testOrgNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'Old prompt',
        executionUserId: 'oauth/old-creator',
        webhookAuth: { header: 'x-secret', secret: 'old-secret-0123456789' },
        registryRowId: oldRowId,
        registryCreatedAtMs: 1_000,
      })
    ).toMatchObject({ success: true });
    expect(
      await stub.configure(testOrgNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'New prompt',
        executionUserId: 'oauth/new-creator',
        webhookAuth: { header: 'x-secret', secret: 'new-secret-0123456789' },
        registryRowId: newRowId,
        registryCreatedAtMs: 2_000,
      })
    ).toMatchObject({ success: true });
    expect((await stub.getConfig())?.promptTemplate).toBe('New prompt');
    expect((await stub.getConfig())?.executionUserId).toBe('oauth/new-creator');
  });

  it('drops the previous generation request, work grant, and schedule state on registry replacement', async () => {
    const triggerId = 'registry-replace-state';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`));
    const oldRowId = '00000000-0000-4000-8000-000000000055';
    const newRowId = '00000000-0000-4000-8000-000000000066';
    const oldGrantId = '00000000-0000-4000-8000-000000000077';
    const oldRequestId = 'old-generation-request';
    const baseConfig = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
    };

    expect(
      await stub.configure(testUserNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'Old prompt',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
        utsWorkGrantId: oldGrantId,
        registryRowId: oldRowId,
        registryCreatedAtMs: 1_000,
      })
    ).toMatchObject({ success: true });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .insert(requests)
        .values({
          ...requestHistoryRow(oldRequestId, 1, 'captured'),
          enqueue_pending: 1,
          uts_work_grant_id: oldGrantId,
        })
        .run();
      drizzle(state.storage)
        .update(triggerConfig)
        .set({ last_scheduled_at: '2026-01-01T00:00:00.000Z' })
        .run();
      await state.storage.put('alarmRetry', true);
    });

    expect(
      await stub.configure(testUserNamespace, triggerId, {
        ...baseConfig,
        promptTemplate: 'New prompt',
        registryRowId: newRowId,
        registryCreatedAtMs: 2_000,
      })
    ).toMatchObject({ success: true });

    const stored = await runInDurableObject(stub, async (_instance, state) => ({
      requests: drizzle(state.storage).select().from(requests).all(),
      config: drizzle(state.storage).select().from(triggerConfig).get(),
      alarm: await state.storage.getAlarm(),
      alarmRetry: await state.storage.get('alarmRetry'),
    }));
    expect(stored.requests).toEqual([]);
    expect(stored.config?.uts_work_grant_id).toBeNull();
    expect(stored.config?.last_scheduled_at).toBeNull();
    expect(stored.config?.next_scheduled_at).toBeNull();
    expect(stored.alarm).toBeNull();
    expect(stored.alarmRetry).toBeUndefined();
    await expect(stub.listRequests()).resolves.toEqual({ requests: [] });
    expect(await stub.getConfig()).toMatchObject({
      promptTemplate: 'New prompt',
      utsWorkGrantId: null,
      nextScheduledAt: null,
    });
  });

  it('uses the replacement work grant only for deliveries captured after reconfiguration', async () => {
    const triggerId = 'replace-work-grant';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`));
    const config = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
      promptTemplate: 'Run now',
    };
    const firstGrantId = '00000000-0000-4000-8000-000000000001';
    const replacementGrantId = '00000000-0000-4000-8000-000000000002';
    await stub.configure(testUserNamespace, triggerId, { ...config, utsWorkGrantId: firstGrantId });
    const first = await stub.captureRequest(webhookRequest);
    if (!first.success) throw new Error('Expected request capture to succeed');

    await stub.configure(testUserNamespace, triggerId, {
      ...config,
      utsWorkGrantId: replacementGrantId,
    });
    await stub.configure(testUserNamespace, triggerId, config);
    const second = await stub.captureRequest(webhookRequest);
    if (!second.success) throw new Error('Expected request capture to succeed');

    const claim = {
      capabilityExpiresAt: Date.now() + 60_000,
      capabilityHash: 'a'.repeat(64),
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000003',
      startedAt: new Date().toISOString(),
    };
    expect(
      await stub.claimDispatch(first.requestId, { ...claim, workGrantId: firstGrantId })
    ).toMatchObject({ outcome: 'lost' });
    expect(
      await stub.claimDispatch(first.requestId, { ...claim, workGrantId: replacementGrantId })
    ).toMatchObject({ outcome: 'lost' });
    expect(
      await stub.claimDispatch(second.requestId, { ...claim, workGrantId: replacementGrantId })
    ).toEqual({ outcome: 'claimed' });
  });

  it.each(['webhook', 'scheduled'] as const)(
    'retains active requests and the newest terminal rows during %s capture',
    async activationMode => {
      const triggerId = `prune-${activationMode}`;
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'model-1',
        promptTemplate: 'Run now',
        activationMode,
        ...(activationMode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
      });
      await runInDurableObject(stub, (_instance, state) => {
        drizzle(state.storage)
          .insert(requests)
          .values([
            requestHistoryRow('old-captured', 1, 'captured'),
            requestHistoryRow('old-inprogress', 2, 'inprogress'),
          ])
          .run();
        seedTerminalRequestHistory(state.storage);
      });

      const capture = await (activationMode === 'scheduled'
        ? stub.invokeScheduled()
        : stub.captureRequest(webhookRequest));
      if (!capture.success) throw new Error('Expected request capture to succeed');

      await runInDurableObject(stub, (_instance, state) => {
        const rows = drizzle(state.storage).select().from(requests).all();
        const active = rows.filter(
          row => row.process_status === 'captured' || row.process_status === 'inprogress'
        );
        expect(active.map(row => [row.id, row.process_status])).toEqual(
          expect.arrayContaining([
            ['old-captured', 'captured'],
            ['old-inprogress', 'inprogress'],
            [capture.requestId, 'captured'],
          ])
        );
        expect(active).toHaveLength(3);
        const terminal = rows.filter(
          row => row.process_status === 'success' || row.process_status === 'failed'
        );
        expect(terminal).toHaveLength(MAX_REQUESTS);
        expect(terminal.map(row => row.id)).not.toContain('terminal-1');
        expect(terminal.map(row => row.id)).not.toContain('terminal-0');
      });
    }
  );

  describe('configure', () => {
    it.each(['webhook', 'scheduled'] as const)(
      'persists immutable creator identity in SQLite, responses and KV for %s triggers',
      async activationMode => {
        const triggerId = `creator-${activationMode}`;
        const stub = env.TRIGGER_DO.get(
          env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`)
        );
        const input = {
          executionUserId: 'oauth/creator',
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'model-1',
          promptTemplate: 'Process {{body}}',
          activationMode,
          ...(activationMode === 'webhook'
            ? { webhookAuth: { header: 'x-secret', secret: 'creator-secret-0123456789' } }
            : { cronExpression: '* * * * *' }),
        };
        await stub.configure(testOrgNamespace, triggerId, input);
        await stub.updateConfig({ promptTemplate: 'Updated {{body}}' });
        expect((await stub.getConfigForResponse())?.executionUserId).toBe('oauth/creator');
        await runInDurableObject(stub, async (instance, state) => {
          expect(
            drizzle(state.storage)
              .select({ executionUserId: triggerConfig.execution_user_id })
              .from(triggerConfig)
              .get()?.executionUserId
          ).toBe('oauth/creator');
          expect((await instance.getConfig())?.executionUserId).toBe('oauth/creator');
          await expect(
            instance.configure(testOrgNamespace, triggerId, {
              ...input,
              executionUserId: 'other-user',
            })
          ).rejects.toThrow('immutable');
          await expect(
            instance.configure(testOrgNamespace, triggerId, {
              ...input,
              executionUserId: undefined,
            })
          ).rejects.toThrow('immutable');
          if (activationMode === 'webhook') {
            await expect(instance.updateConfig({ webhookAuth: { secret: null } })).resolves.toEqual(
              {
                success: false,
                error: 'VALIDATION_ERROR',
                message: 'Webhook auth is required for creator execution',
              }
            );
          }
        });
        expect((await stub.getConfig())?.executionUserId).toBe('oauth/creator');
      }
    );

    it('defaults legacy identities to null and prevents opting into creator mode after creation', async () => {
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testOrgNamespace}/legacy-execution`)
      );
      const input = {
        githubRepo: 'owner/repo',
        promptTemplate: 'test',
        webhookAuth: { header: 'x-secret', secret: 'creator-secret-0123456789' },
      };
      await stub.configure(testOrgNamespace, 'legacy-execution', input);
      expect((await stub.getConfig())?.executionUserId).toBeNull();
      await runInDurableObject(stub, async instance => {
        await expect(
          instance.configure(testOrgNamespace, 'legacy-execution', {
            ...input,
            executionUserId: 'creator',
          })
        ).rejects.toThrow('immutable');
      });
    });

    it('conditionally clears execution user only when clearExecutionUserId matches', async () => {
      const triggerId = 'conditional-clear-execution-user';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`)
      );
      await stub.configure(testOrgNamespace, triggerId, {
        executionUserId: 'oauth/creator',
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'model-1',
        promptTemplate: 'Process {{body}}',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });

      const expectExecutionUser = async (expected: string | null) => {
        expect((await stub.getConfig())?.executionUserId).toBe(expected);
        expect((await stub.getConfigForResponse())?.executionUserId).toBe(expected);
        expect(await stub.getExecutionUserId()).toBe(expected);
        await runInDurableObject(stub, async (_instance, state) => {
          const row = drizzle(state.storage)
            .select({ executionUserId: triggerConfig.execution_user_id })
            .from(triggerConfig)
            .get();
          expect(row?.executionUserId).toBe(expected);
        });
      };

      await expectExecutionUser('oauth/creator');

      await expect(
        stub.updateConfig({
          clearExecutionUserId: 'oauth/other',
          promptTemplate: 'Mismatched clear',
        })
      ).resolves.toMatchObject({ success: true });
      await expectExecutionUser('oauth/creator');

      await expect(
        stub.updateConfig({
          clearExecutionUserId: 'oauth/creator',
          promptTemplate: 'Matched clear',
        })
      ).resolves.toMatchObject({ success: true });
      await expectExecutionUser(null);

      await expect(stub.updateConfig({ promptTemplate: 'After clear' })).resolves.toMatchObject({
        success: true,
      });
      await expectExecutionUser(null);
    });

    it('conditionally clears profile only when clearProfileId matches and explicit profileId wins', async () => {
      const triggerId = 'conditional-clear-profile';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`)
      );
      await stub.configure(testOrgNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'model-1',
        promptTemplate: 'Process {{body}}',
        profileId: 'profile-original',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });

      const expectProfile = async (expected: string | null) => {
        expect((await stub.getConfig())?.profileId).toBe(expected);
        expect((await stub.getConfigForResponse())?.profileId).toBe(expected);
        await runInDurableObject(stub, async (_instance, state) => {
          const row = drizzle(state.storage)
            .select({ profileId: triggerConfig.profile_id })
            .from(triggerConfig)
            .get();
          expect(row?.profileId).toBe(expected);
        });
      };

      await expectProfile('profile-original');

      await expect(stub.updateConfig({ promptTemplate: 'Omitted clear' })).resolves.toMatchObject({
        success: true,
      });
      await expectProfile('profile-original');

      await expect(
        stub.updateConfig({
          clearProfileId: 'profile-other',
          promptTemplate: 'Mismatched clear',
        })
      ).resolves.toMatchObject({ success: true });
      await expectProfile('profile-original');

      await expect(
        stub.updateConfig({
          clearProfileId: 'profile-original',
          profileId: 'profile-explicit',
          promptTemplate: 'Explicit profile wins',
        })
      ).resolves.toMatchObject({ success: true });
      await expectProfile('profile-explicit');

      await expect(
        stub.updateConfig({
          clearProfileId: 'profile-explicit',
          promptTemplate: 'Matched clear',
        })
      ).resolves.toMatchObject({ success: true });
      await expectProfile(null);

      await expect(stub.updateConfig({ promptTemplate: 'After clear' })).resolves.toMatchObject({
        success: true,
      });
      await expectProfile(null);
    });

    it('rejects personal, KiloClaw and unauthenticated creator configs without writes', async () => {
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('invalid-creator'));
      await runInDurableObject(stub, async instance => {
        const input = {
          executionUserId: 'creator',
          promptTemplate: 'test',
          webhookAuth: { header: 'x-secret', secret: 'shared-secret-0123' },
        };
        await expect(
          instance.configure(testUserNamespace, 'invalid-creator', input)
        ).rejects.toThrow('only supported for organization');
        await expect(
          instance.configure(testOrgNamespace, 'invalid-creator', {
            ...input,
            targetType: 'kiloclaw_chat',
          })
        ).rejects.toThrow('only supported for organization');
        await expect(
          instance.configure(testOrgNamespace, 'invalid-creator', {
            ...input,
            webhookAuth: undefined,
          })
        ).rejects.toThrow('Webhook auth is required');
        expect(await instance.getConfig()).toBeNull();
      });
    });

    it('requires a strong secret for creator webhooks on create and rotation only', async () => {
      const triggerId = 'creator-secret-strength';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`)
      );
      const input = {
        executionUserId: 'oauth/creator',
        githubRepo: 'owner/repo',
        promptTemplate: 'test',
      };
      await runInDurableObject(stub, async instance => {
        await expect(
          instance.configure(testOrgNamespace, triggerId, {
            ...input,
            webhookAuth: { header: 'x-secret', secret: ` ${'a'.repeat(15)} ` },
          })
        ).rejects.toThrow('at least 16 characters');
        expect(await instance.getConfig()).toBeNull();

        await instance.configure(testOrgNamespace, triggerId, {
          ...input,
          webhookAuth: { header: 'x-secret', secret: 'a'.repeat(16) },
        });
        const before = await instance.getConfig();
        await expect(instance.updateConfig({ webhookAuth: { secret: 'short' } })).rejects.toThrow(
          'at least 16 characters'
        );
        expect(await instance.getConfig()).toEqual(before);
        await instance.updateConfig({ webhookAuth: { header: 'x-other' } });
        expect((await instance.getConfig())?.webhookAuthHeader).toBe('x-other');
      });
    });

    it.each([
      ['webhook', undefined],
      ['scheduled', '* * * * *'],
    ] as const)(
      'persists sandbox allocation for %s triggers',
      async (activationMode, cronExpression) => {
        const triggerId = `sandbox-allocation-${activationMode}`;
        const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
        const stub = env.TRIGGER_DO.get(id);

        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          sandboxAllocation: 'isolated-standard',
          activationMode,
          cronExpression,
        });

        await expectSandboxAllocation(stub, 'isolated-standard');
      }
    );

    it.each([
      ['webhook', undefined],
      ['scheduled', '* * * * *'],
    ] as const)(
      'updates, preserves, and clears sandbox allocation in SQLite for %s triggers',
      async (activationMode, cronExpression) => {
        const triggerId = `sandbox-allocation-update-${activationMode}`;
        const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
        const stub = env.TRIGGER_DO.get(id);

        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          activationMode,
          cronExpression,
        });
        await stub.updateConfig({ sandboxAllocation: 'isolated-standard' });
        await expectSandboxAllocation(stub, 'isolated-standard');

        await stub.updateConfig({ promptTemplate: 'Updated {{body}}' });
        await expectSandboxAllocation(stub, 'isolated-standard');

        await stub.updateConfig({ sandboxAllocation: undefined });
        await expectSandboxAllocation(stub, 'isolated-standard');

        await stub.updateConfig({ sandboxAllocation: null });
        await expectSandboxAllocation(stub, undefined);
      }
    );

    it.each([
      'cloudflare-containers-standard-3',
      'cloudflare-containers-standard-4',
      'vercel-large',
    ] as const)(
      'persists the %s allocation, preserves it on unrelated updates, and clears it on null',
      async sandboxAllocation => {
        const triggerId = `sandbox-allocation-${sandboxAllocation}`;
        const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
        const stub = env.TRIGGER_DO.get(id);

        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          sandboxAllocation,
        });
        await expectSandboxAllocation(stub, sandboxAllocation);

        await stub.updateConfig({ promptTemplate: 'Updated {{body}}' });
        await expectSandboxAllocation(stub, sandboxAllocation);

        await stub.updateConfig({ sandboxAllocation: undefined });
        await expectSandboxAllocation(stub, sandboxAllocation);

        await stub.updateConfig({ sandboxAllocation: null });
        await expectSandboxAllocation(stub, undefined);
      }
    );

    it('hydrates an existing SQLite row with a null sandbox allocation', async () => {
      const triggerId = 'sandbox-allocation-legacy';
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      // Creates the schema without a trigger row.
      await stub.listRequests();

      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .insert(triggerConfig)
          .values({
            trigger_id: triggerId,
            namespace: testUserNamespace,
            user_id: testUserId,
            org_id: null,
            created_at: '2026-01-01T00:00:00.000Z',
            is_active: 1,
            target_type: 'cloud_agent',
            github_repo: 'owner/repo',
            prompt_template: 'Process {{body}}',
            activation_mode: 'webhook',
          })
          .run();
      });

      expect((await stub.getConfig())?.sandboxAllocation).toBeUndefined();
    });

    it('rejects an invalid persisted sandbox allocation', async () => {
      const triggerId = 'sandbox-allocation-invalid';
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
      });
      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage).update(triggerConfig).set({ sandbox_allocation: 'invalid' }).run();
      });

      await runInDurableObject(stub, async instance => {
        await expect(instance.getConfig()).rejects.toThrow();
      });
    });

    it('rejects sandbox allocation for KiloClaw without mutating it or normal configs', async () => {
      const kiloclawId = env.TRIGGER_DO.idFromName(
        `${testUserNamespace}/sandbox-allocation-kiloclaw`
      );
      const normalId = env.TRIGGER_DO.idFromName(`${testUserNamespace}/sandbox-allocation-normal`);
      const kiloclawStub = env.TRIGGER_DO.get(kiloclawId);
      const normalStub = env.TRIGGER_DO.get(normalId);
      const baseConfig = {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
      };

      await runInDurableObject(kiloclawStub, async instance => {
        await expect(
          instance.configure(testUserNamespace, 'sandbox-allocation-kiloclaw', {
            ...baseConfig,
            targetType: 'kiloclaw_chat',
            sandboxAllocation: 'isolated-standard',
          })
        ).rejects.toThrow('Sandbox allocation is only supported for cloud agent triggers');
        expect(await instance.getConfig()).toBeNull();
      });

      await kiloclawStub.configure(testUserNamespace, 'sandbox-allocation-kiloclaw', {
        ...baseConfig,
        targetType: 'kiloclaw_chat',
      });
      await normalStub.configure(testUserNamespace, 'sandbox-allocation-normal', {
        ...baseConfig,
        sandboxAllocation: 'isolated-standard',
      });
      const before = await kiloclawStub.getConfig();

      await runInDurableObject(kiloclawStub, async instance => {
        await expect(
          instance.updateConfig({ sandboxAllocation: 'isolated-standard' })
        ).resolves.toEqual({
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Sandbox allocation is only supported for cloud agent triggers',
        });
        await expect(instance.updateConfig({ sandboxAllocation: null })).resolves.toEqual({
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Sandbox allocation is only supported for cloud agent triggers',
        });
      });
      expect(await kiloclawStub.getConfig()).toEqual(before);
      await expectSandboxAllocation(kiloclawStub, undefined);

      await expect(
        kiloclawStub.updateConfig({ promptTemplate: 'Updated {{body}}' })
      ).resolves.toMatchObject({ success: true });
      expect(await kiloclawStub.getConfig()).toMatchObject({
        ...before,
        promptTemplate: 'Updated {{body}}',
      });
      await expectSandboxAllocation(normalStub, 'isolated-standard');
    });

    it.each([
      ['webhook', undefined],
      ['scheduled', '* * * * *'],
    ] as const)(
      'persists environment selection for %s triggers',
      async (activationMode, cronExpression) => {
        const triggerId = `environment-${activationMode}`;
        const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
        const stub = env.TRIGGER_DO.get(id);
        const environmentId = '11111111-1111-4111-8111-111111111111';

        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          environmentId,
          activationMode,
          cronExpression,
        });

        await expectEnvironmentId(stub, environmentId);
      }
    );

    it.each([
      ['webhook', undefined],
      ['scheduled', '* * * * *'],
    ] as const)(
      'preserves, clears, and ignores undefined environment updates for %s triggers',
      async (activationMode, cronExpression) => {
        const triggerId = `environment-update-${activationMode}`;
        const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
        const stub = env.TRIGGER_DO.get(id);
        const environmentId = '22222222-2222-4222-8222-222222222222';

        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          activationMode,
          cronExpression,
        });
        await expectEnvironmentId(stub, null);

        await stub.updateConfig({ environmentId });
        await expectEnvironmentId(stub, environmentId);

        await stub.updateConfig({ promptTemplate: 'Updated {{body}}' });
        await expectEnvironmentId(stub, environmentId);

        await stub.updateConfig({ environmentId: undefined });
        await expectEnvironmentId(stub, environmentId);

        await stub.updateConfig({ environmentId: null });
        await expectEnvironmentId(stub, null);
      }
    );

    it('hydrates a legacy trigger without an environment selection as null', async () => {
      const triggerId = 'environment-legacy';
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      // Creates the schema without a trigger row.
      await stub.listRequests();

      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .insert(triggerConfig)
          .values({
            trigger_id: triggerId,
            namespace: testUserNamespace,
            user_id: testUserId,
            org_id: null,
            created_at: '2026-01-01T00:00:00.000Z',
            is_active: 1,
            target_type: 'cloud_agent',
            github_repo: 'owner/repo',
            prompt_template: 'Process {{body}}',
            activation_mode: 'webhook',
          })
          .run();
      });

      expect((await stub.getConfig())?.environmentId).toBeNull();
    });

    it('rejects environment selection for KiloClaw without mutating configs', async () => {
      const kiloclawId = env.TRIGGER_DO.idFromName(`${testUserNamespace}/environment-kiloclaw`);
      const kiloclawStub = env.TRIGGER_DO.get(kiloclawId);
      const environmentId = '33333333-3333-4333-8333-333333333333';
      const baseConfig = {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
      };

      await runInDurableObject(kiloclawStub, async instance => {
        await expect(
          instance.configure(testUserNamespace, 'environment-kiloclaw', {
            ...baseConfig,
            targetType: 'kiloclaw_chat',
            environmentId,
          })
        ).rejects.toThrow('Environment selection is only supported for Cloud Agent triggers');
        expect(await instance.getConfig()).toBeNull();
      });

      await kiloclawStub.configure(testUserNamespace, 'environment-kiloclaw', {
        ...baseConfig,
        targetType: 'kiloclaw_chat',
        environmentId: null,
      });
      const before = await kiloclawStub.getConfig();

      await runInDurableObject(kiloclawStub, async instance => {
        await expect(instance.updateConfig({ environmentId })).resolves.toEqual({
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Environment selection is only supported for Cloud Agent triggers',
        });
      });
      expect(await kiloclawStub.getConfig()).toEqual(before);
      await expectEnvironmentId(kiloclawStub, null);

      await expect(
        kiloclawStub.updateConfig({ promptTemplate: 'Updated {{body}}', environmentId: null })
      ).resolves.toMatchObject({ success: true });
      await expectEnvironmentId(kiloclawStub, null);
      expect(await kiloclawStub.getConfig()).toMatchObject({
        ...before,
        promptTemplate: 'Updated {{body}}',
      });
    });

    it('round-trips an omitted variant as undefined', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/variant-omitted`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, 'variant-omitted', {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      expect((await stub.getConfig())?.variant).toBeUndefined();
      await runInDurableObject(stub, async (_instance, state) => {
        const row = drizzle(state.storage)
          .select({ variant: triggerConfig.variant })
          .from(triggerConfig)
          .get();
        expect(row?.variant).toBeNull();
      });
    });

    it('round-trips a configured variant and clears it on update', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/variant-set`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, 'variant-set', {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        variant: 'high',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      expect((await stub.getConfig())?.variant).toBe('high');
      await runInDurableObject(stub, async (_instance, state) => {
        const row = drizzle(state.storage)
          .select({ variant: triggerConfig.variant })
          .from(triggerConfig)
          .get();
        expect(row?.variant).toBe('high');
      });
      await stub.updateConfig({ promptTemplate: 'Updated {{body}}' });
      expect((await stub.getConfig())?.variant).toBe('high');
      await runInDurableObject(stub, async (_instance, state) => {
        const row = drizzle(state.storage)
          .select({ variant: triggerConfig.variant })
          .from(triggerConfig)
          .get();
        expect(row?.variant).toBe('high');
      });
      await stub.updateConfig({ variant: null });
      expect((await stub.getConfig())?.variant).toBeUndefined();
      await runInDurableObject(stub, async (_instance, state) => {
        const row = drizzle(state.storage)
          .select({ variant: triggerConfig.variant })
          .from(triggerConfig)
          .get();
        expect(row?.variant).toBeNull();
      });
    });

    it('preserves existing columns and leaves variant unset for a legacy-shaped row', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/variant-legacy`);
      const stub = env.TRIGGER_DO.get(id);
      // Creates the schema without a trigger row.
      await stub.listRequests();

      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .insert(triggerConfig)
          .values({
            trigger_id: 'variant-legacy',
            namespace: testUserNamespace,
            user_id: testUserId,
            org_id: null,
            created_at: '2026-01-01T00:00:00.000Z',
            is_active: 1,
            target_type: 'cloud_agent',
            github_repo: 'owner/repo',
            mode: 'code',
            model: 'openai/gpt-4.1',
            prompt_template: 'Process {{body}}',
            profile_id: 'profile-id',
            auto_commit: 1,
            condense_on_complete: 0,
            activation_mode: 'scheduled',
            cron_expression: '* * * * *',
            cron_timezone: 'UTC',
            last_scheduled_at: '2026-01-01T00:00:00.000Z',
            next_scheduled_at: '2026-01-01T00:01:00.000Z',
          })
          .run();
      });

      await expect(stub.getConfig()).resolves.toMatchObject({
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        autoCommit: true,
        condenseOnComplete: false,
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
        cronTimezone: 'UTC',
      });
      expect((await stub.getConfig())?.variant).toBeUndefined();
    });

    it('should return config for user namespace', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const config = await stub.getConfig();
      expect(config).toMatchObject({
        triggerId: testTriggerId,
        namespace: testUserNamespace,
        userId: testUserId,
        orgId: null,
        isActive: true,
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });
    });

    it('should return config for org namespace', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testOrgNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const config = await stub.getConfig();
      expect(config).toMatchObject({
        triggerId: testTriggerId,
        namespace: testOrgNamespace,
        userId: null,
        orgId: testOrgId,
        isActive: true,
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });
    });
  });

  describe('exists', () => {
    it('should return false for unconfigured trigger', async () => {
      const id = env.TRIGGER_DO.idFromName('unconfigured/trigger');
      const stub = env.TRIGGER_DO.get(id);

      expect(await stub.exists()).toBe(false);
    });

    it('should distinguish a paused trigger from a missing one', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });
      await stub.updateConfig({ isActive: false });

      expect(await stub.exists()).toBe(true);
    });

    it('should return false after deletion', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });
      await stub.deleteTrigger();

      expect(await stub.exists()).toBe(false);
    });
  });

  describe('captureRequest', () => {
    it('should fail for unconfigured trigger', async () => {
      const id = env.TRIGGER_DO.idFromName('unconfigured/trigger');
      const stub = env.TRIGGER_DO.get(id);

      const result = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: { 'content-type': 'application/json' },
        body: '{"test": true}',
        contentType: 'application/json',
        sourceIp: '127.0.0.1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Trigger not configured or inactive');
    });

    it('should capture and store request for configured trigger', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const result = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: { 'content-type': 'application/json' },
        body: '{"test": true}',
        contentType: 'application/json',
        sourceIp: '127.0.0.1',
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        throw new Error('Expected captureRequest to succeed');
      }
      expect(result.requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
      const request = await stub.getRequest(result.requestId);

      expect(request).toBeDefined();
      if (!request) {
        throw new Error('Expected request to be defined');
      }
      expect(request.method).toBe('POST');
      expect(request.path).toBe('/webhook');
      expect(request.body).toBe('{"test": true}');
      expect(request.processStatus).toBe('captured');
    });

    it.each([
      ['personal', testUserNamespace, {}],
      ['creator-run organization', testOrgNamespace, { executionUserId: 'oauth/creator' }],
    ] as const)(
      'rejects public capture for %s scheduled triggers without writing a request',
      async (_name, namespace, identity) => {
        const triggerId = 'public-scheduled';
        const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
        await stub.configure(namespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process {{body}}',
          activationMode: 'scheduled',
          cronExpression: '* * * * *',
          ...identity,
        });

        const result = await stub.captureRequest({
          method: 'POST',
          path: `/inbound/${namespace}/${triggerId}`,
          queryString: null,
          headers: {},
          body: 'attacker controlled',
          contentType: 'text/plain',
          sourceIp: '203.0.113.1',
        });

        expect(result).toEqual({ success: false, error: 'Trigger not configured or inactive' });
        expect((await stub.listRequests()).requests).toEqual([]);
      }
    );

    it('requires the configured secret before capturing for creator-run webhook triggers', async () => {
      const triggerId = 'creator-webhook-capture';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testOrgNamespace}/${triggerId}`)
      );
      const secret = 'creator-secret-0123456789';
      await stub.configure(testOrgNamespace, triggerId, {
        executionUserId: 'oauth/creator',
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
        webhookAuth: { header: 'X-Secret', secret },
      });
      const capture = (headers: Record<string, string>) =>
        stub.captureRequest({
          method: 'POST',
          path: '/',
          queryString: null,
          headers,
          body: '{}',
          contentType: 'application/json',
          sourceIp: null,
        });

      await expect(capture({})).resolves.toEqual({ success: false, error: 'Unauthorized' });
      await expect(capture({ 'x-secret': 'wrong' })).resolves.toEqual({
        success: false,
        error: 'Unauthorized',
      });
      expect((await stub.listRequests()).requests).toEqual([]);

      const accepted = await capture({ 'x-secret': secret });
      expect(accepted.success).toBe(true);
      expect((await stub.listRequests()).requests[0]?.headers['x-secret']).toBe('[REDACTED]');
    });

    it('should reject payload exceeding 256KB', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const largeBody = 'x'.repeat(256 * 1024 + 1);
      const result = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: {},
        body: largeBody,
        contentType: null,
        sourceIp: null,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Payload too large');
    });

    it('should reject when too many requests are in flight', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      for (let i = 0; i < 20; i++) {
        const result = await stub.captureRequest({
          method: 'POST',
          path: `/webhook-${i}`,
          queryString: null,
          headers: {},
          body: `body-${i}`,
          contentType: null,
          sourceIp: null,
        });
        expect(result.success).toBe(true);
      }

      const overflow = await stub.captureRequest({
        method: 'POST',
        path: '/webhook-overflow',
        queryString: null,
        headers: {},
        body: 'overflow',
        contentType: null,
        sourceIp: null,
      });

      expect(overflow.success).toBe(false);
      expect(overflow.error).toBe('Too many in-flight requests');
    });
  });

  describe('callback capability', () => {
    async function capturedRequest(triggerId: string) {
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });
      const result = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: { 'content-type': 'application/json' },
        body: '{"test": true}',
        contentType: 'application/json',
        sourceIp: '127.0.0.1',
      });
      if (!result.success) throw new Error('Expected captureRequest to succeed');
      return { stub, requestId: result.requestId };
    }

    const HASH = 'a'.repeat(64);
    const OTHER_HASH = 'b'.repeat(64);
    const claimOf = (cloudAgentSessionId: string, capabilityHash: string, ttlMs = 60_000) => ({
      cloudAgentSessionId,
      capabilityHash,
      capabilityExpiresAt: Date.now() + ttlMs,
      startedAt: new Date().toISOString(),
    });

    it('claims a captured request with its session and admits only that live hash', async () => {
      const { stub, requestId } = await capturedRequest('capability-live');
      expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(false);

      expect(await stub.claimDispatch(requestId, claimOf('session-a', HASH))).toEqual({
        outcome: 'claimed',
      });
      expect(await stub.getRequest(requestId)).toMatchObject({
        processStatus: 'inprogress',
        cloudAgentSessionId: 'session-a',
      });
      expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(true);
      expect(await stub.hasLiveCallbackCapability(requestId, OTHER_HASH)).toBe(false);
      expect(await stub.hasLiveCallbackCapability('another-request', HASH)).toBe(false);
      // The stored hash never leaves the object through the request read.
      expect(JSON.stringify(await stub.getRequest(requestId))).not.toContain(HASH);
    });

    it('lets exactly one of two concurrent claims win and keeps its session and hash', async () => {
      const { stub, requestId } = await capturedRequest('capability-race');
      const results = await Promise.all([
        stub.claimDispatch(requestId, claimOf('session-a', HASH)),
        stub.claimDispatch(requestId, claimOf('session-b', OTHER_HASH)),
      ]);
      const winner = results[0]?.outcome === 'claimed' ? 0 : 1;
      const [winningSession, winningHash, losingHash] =
        winner === 0 ? ['session-a', HASH, OTHER_HASH] : ['session-b', OTHER_HASH, HASH];
      expect(results[winner]).toEqual({ outcome: 'claimed' });
      expect(results[1 - winner]).toEqual({
        outcome: 'lost',
        processStatus: 'inprogress',
        cloudAgentSessionId: winningSession,
      });
      expect((await stub.getRequest(requestId))?.cloudAgentSessionId).toBe(winningSession);
      expect(await stub.hasLiveCallbackCapability(requestId, winningHash)).toBe(true);
      expect(await stub.hasLiveCallbackCapability(requestId, losingHash)).toBe(false);
    });

    it('reports a repeated claim of the same dispatch as claimed and changes nothing', async () => {
      const { stub, requestId } = await capturedRequest('capability-replay');
      const claim = claimOf('session-a', HASH);
      expect(await stub.claimDispatch(requestId, claim)).toEqual({ outcome: 'claimed' });
      expect(await stub.claimDispatch(requestId, claim)).toEqual({ outcome: 'claimed' });
      expect(await stub.claimDispatch(requestId, claimOf('session-a', OTHER_HASH))).toMatchObject({
        outcome: 'lost',
      });
      expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(true);
      expect(await stub.hasLiveCallbackCapability(requestId, OTHER_HASH)).toBe(false);
    });

    it('refuses an expired capability', async () => {
      const { stub, requestId } = await capturedRequest('capability-expired');
      await stub.claimDispatch(requestId, claimOf('session-a', HASH, -1));
      expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(false);
    });

    it('claims nothing for an unknown request', async () => {
      const { stub } = await capturedRequest('capability-unknown');
      expect(await stub.claimDispatch('missing-request', claimOf('session-a', HASH))).toEqual({
        outcome: 'missing',
      });
    });

    it('fails a request through failUnclaimedRequest only when captured or claimed by that dispatch', async () => {
      const failure = {
        process_status: 'failed',
        completed_at: new Date().toISOString(),
        error_message: 'prepare refused',
      } as const;
      const claimed = await capturedRequest('capability-fail-claimed');
      await claimed.stub.claimDispatch(claimed.requestId, claimOf('session-a', HASH));
      for (const dispatch of [
        null,
        { cloudAgentSessionId: 'session-b', capabilityHash: OTHER_HASH },
        { cloudAgentSessionId: 'session-a', capabilityHash: OTHER_HASH },
      ]) {
        expect(
          await claimed.stub.failUnclaimedRequest(claimed.requestId, failure, dispatch)
        ).toEqual({ failed: false });
      }
      expect((await claimed.stub.getRequest(claimed.requestId))?.processStatus).toBe('inprogress');
      expect(
        await claimed.stub.failUnclaimedRequest(claimed.requestId, failure, {
          cloudAgentSessionId: 'session-a',
          capabilityHash: HASH,
        })
      ).toEqual({ failed: true });
      expect((await claimed.stub.getRequest(claimed.requestId))?.processStatus).toBe('failed');

      const captured = await capturedRequest('capability-fail-captured');
      expect(await captured.stub.failUnclaimedRequest(captured.requestId, failure, null)).toEqual({
        failed: true,
      });
      expect((await captured.stub.getRequest(captured.requestId))?.processStatus).toBe('failed');
    });
  });

  describe('invokeScheduled', () => {
    it.each([
      ['cloud_agent', { githubRepo: 'owner/repo', mode: 'code', model: 'openai/gpt-4.1' }],
      [
        'kiloclaw_chat',
        {
          targetType: 'kiloclaw_chat' as const,
          kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
        },
      ],
    ] as const)(
      'captures distinct scheduled %s requests without changing schedule state',
      async (_target, target) => {
        const triggerId = 'invoke-scheduled';
        const stub = env.TRIGGER_DO.get(
          env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
        );
        await stub.configure(testUserNamespace, triggerId, {
          promptTemplate: 'Run now',
          activationMode: 'scheduled',
          cronExpression: '* * * * *',
          ...target,
        });
        const before = await stub.getConfig();
        let beforeAlarm: number | null = null;
        let beforeRetry: boolean | undefined;
        await runInDurableObject(stub, async (_instance, state) => {
          beforeAlarm = await state.storage.getAlarm();
          beforeRetry = await state.storage.get<boolean>('alarmRetry');
        });

        const first = await stub.invokeScheduled();
        const second = await stub.invokeScheduled();
        expect(first).toMatchObject({ success: true });
        expect(second).toMatchObject({ success: true });
        if (!first.success || !second.success)
          throw new Error('Expected scheduled invocation to succeed');
        expect(first.requestId).not.toBe(second.requestId);

        expect(await stub.getRequest(first.requestId)).toMatchObject({
          method: 'SCHEDULED',
          body: '{}',
          headers: {},
          triggerSource: 'scheduled',
          processStatus: 'captured',
        });
        expect(await stub.getConfig()).toEqual(before);
        await runInDurableObject(stub, async (_instance, state) => {
          expect(await state.storage.getAlarm()).toBe(beforeAlarm);
          expect(await state.storage.get<boolean>('alarmRetry')).toBe(beforeRetry);
          const schedule = drizzle(state.storage)
            .select({
              lastScheduledAt: triggerConfig.last_scheduled_at,
              nextScheduledAt: triggerConfig.next_scheduled_at,
            })
            .from(triggerConfig)
            .get();
          expect(schedule).toEqual({
            lastScheduledAt: before?.lastScheduledAt ?? null,
            nextScheduledAt: before?.nextScheduledAt ?? null,
          });
        });
      }
    );

    it.each([
      ['missing', undefined, 'NOT_FOUND'],
      ['webhook', 'webhook', 'NOT_SCHEDULED'],
      ['inactive', 'scheduled', 'INACTIVE'],
    ] as const)('rejects %s triggers without writing a request', async (_name, mode, error) => {
      const triggerId = `invoke-${error.toLowerCase()}`;
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      if (mode) {
        await stub.configure(testUserNamespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Run now',
          activationMode: mode,
          ...(mode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
        });
      }
      if (error === 'INACTIVE') await stub.updateConfig({ isActive: false });

      await expect(stub.invokeScheduled()).resolves.toEqual({ success: false, error });
      expect((await stub.listRequests()).requests).toEqual([]);
    });

    it('allows exactly one concurrent invocation when nineteen requests are in flight', async () => {
      const triggerId = 'invoke-cap';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run now',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });
      for (let index = 0; index < 19; index++) {
        const captured = await stub.invokeScheduled();
        if (!captured.success) throw new Error('Expected request to be captured');
        if (index % 2 === 0)
          await stub.updateRequest(captured.requestId, { process_status: 'inprogress' });
      }

      const results = await Promise.all([stub.invokeScheduled(), stub.invokeScheduled()]);
      expect(results.filter(result => result.success)).toHaveLength(1);
      expect(results.filter(result => !result.success)).toEqual([
        { success: false, error: 'INFLIGHT_LIMIT' },
      ]);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(drizzle(state.storage).select().from(requests).all()).toHaveLength(20);
      });
    });

    it('preserves the captured timestamp as the alarm last-scheduled timestamp', async () => {
      const triggerId = 'alarm-timestamp';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run on alarm',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });

      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      const captured = (await stub.listRequests()).requests[0];
      expect(captured).toMatchObject({ method: 'SCHEDULED', triggerSource: 'scheduled' });
      expect((await stub.getConfig())?.lastScheduledAt).toBe(captured.timestamp);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
    });

    it('persists a failed manual invocation without changing scheduling state when enqueue fails', async () => {
      const triggerId = 'invoke-queue-failure';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run now',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });
      const before = await stub.getConfig();
      let beforeAlarm: number | null = null;
      let beforeRetry: boolean | undefined;
      await runInDurableObject(stub, async (_instance, state) => {
        beforeAlarm = await state.storage.getAlarm();
        beforeRetry = await state.storage.get<boolean>('alarmRetry');
      });

      await runInDurableObject(stub, async instance => {
        const queue = (instance as unknown as { env: Env }).env.WEBHOOK_DELIVERY_QUEUE;
        const send = vi.spyOn(queue, 'send').mockRejectedValue(new Error('queue unavailable'));
        try {
          await expect(instance.invokeScheduled()).resolves.toEqual({
            success: false,
            error: 'QUEUE_FAILED',
          });
        } finally {
          send.mockRestore();
        }
      });

      const failed = (await stub.listRequests()).requests;
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        method: 'SCHEDULED',
        processStatus: 'failed',
        errorMessage: 'Queue enqueue failed',
      });
      expect(failed[0]?.completedAt).toEqual(expect.any(String));
      expect(await stub.getConfig()).toEqual(before);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).toBe(beforeAlarm);
        expect(await state.storage.get<boolean>('alarmRetry')).toBe(beforeRetry);
        const schedule = drizzle(state.storage)
          .select({
            lastScheduledAt: triggerConfig.last_scheduled_at,
            nextScheduledAt: triggerConfig.next_scheduled_at,
          })
          .from(triggerConfig)
          .get();
        expect(schedule).toEqual({
          lastScheduledAt: before?.lastScheduledAt ?? null,
          nextScheduledAt: before?.nextScheduledAt ?? null,
        });
      });
    });

    it('advances the schedule after an alarm enqueue failure', async () => {
      const triggerId = 'alarm-queue-failure';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run on alarm',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });

      await runInDurableObject(stub, async instance => {
        const queue = (instance as unknown as { env: Env }).env.WEBHOOK_DELIVERY_QUEUE;
        const send = vi.spyOn(queue, 'send').mockRejectedValue(new Error('queue unavailable'));
        try {
          await instance.alarm();
        } finally {
          send.mockRestore();
        }
      });

      const failed = (await stub.listRequests()).requests[0];
      expect(failed).toMatchObject({ method: 'SCHEDULED', processStatus: 'failed' });
      expect((await stub.getConfig())?.lastScheduledAt).toBe(failed?.timestamp);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
    });

    it('rearms an alarm at the mixed in-flight cap without adding a request or advancing lastScheduledAt', async () => {
      const triggerId = 'alarm-inflight-cap';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run on alarm',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      });
      for (let index = 0; index < 20; index++) {
        const captured = await stub.invokeScheduled();
        if (!captured.success) throw new Error('Expected request to be captured');
        if (index % 2 === 0)
          await stub.updateRequest(captured.requestId, { process_status: 'inprogress' });
      }
      const before = await stub.getConfig();

      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });

      expect((await stub.listRequests()).requests).toHaveLength(20);
      expect((await stub.getConfig())?.lastScheduledAt).toBe(before?.lastScheduledAt);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
    });
  });

  describe('skipIfRunning', () => {
    const scheduledConfig = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'openai/gpt-4.1',
      promptTemplate: 'Run on alarm',
      activationMode: 'scheduled' as const,
      cronExpression: '* * * * *',
    };
    const webhookRequest = {
      method: 'POST',
      path: '/webhook',
      queryString: null,
      headers: {},
      body: '{}',
      contentType: 'application/json',
      sourceIp: null,
    };

    async function ageRequest(stub: DurableObjectStub<TriggerDO>, id: string, seconds: number) {
      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .update(requests)
          .set({ created_at: Math.floor(Date.now() / 1000) - seconds })
          .where(eq(requests.id, id))
          .run();
      });
    }

    it('defaults to off and round-trips through updates', async () => {
      const triggerId = 'skip-config';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, scheduledConfig);
      expect((await stub.getConfig())?.skipIfRunning).toBe(false);

      await stub.updateConfig({ skipIfRunning: true });
      expect((await stub.getConfig())?.skipIfRunning).toBe(true);

      await stub.updateConfig({ promptTemplate: 'Changed' });
      expect((await stub.getConfig())?.skipIfRunning).toBe(true);

      await stub.updateConfig({ skipIfRunning: false });
      expect((await stub.getConfig())?.skipIfRunning).toBe(false);
    });

    it('skips an alarm while a previous run is in progress and still rearms the schedule', async () => {
      const triggerId = 'skip-alarm';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        ...scheduledConfig,
        skipIfRunning: true,
      });

      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      const [first] = (await stub.listRequests()).requests;
      await stub.updateRequest(first.id, { process_status: 'inprogress' });
      await ageRequest(stub, first.id, 11 * 60 * 60);
      const before = await stub.getConfig();

      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect((await stub.listRequests()).requests).toHaveLength(1);
      expect((await stub.getConfig())?.lastScheduledAt).toBe(before?.lastScheduledAt);
      await expect(stub.invokeScheduled()).resolves.toEqual({
        success: false,
        error: 'RUN_IN_PROGRESS',
      });

      await stub.updateRequest(first.id, { process_status: 'success' });
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect((await stub.listRequests()).requests).toHaveLength(2);
    });

    it('runs concurrently when the option is off', async () => {
      const triggerId = 'skip-off';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, scheduledConfig);

      const first = await stub.invokeScheduled();
      const second = await stub.invokeScheduled();
      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect((await stub.listRequests()).requests).toHaveLength(2);
    });

    it.each(['alarm', 'manual'] as const)(
      'recovers from a missing completion by %s',
      async source => {
        const triggerId = `skip-stale-${source}`;
        const stub = env.TRIGGER_DO.get(
          env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
        );
        await stub.configure(testUserNamespace, triggerId, {
          ...scheduledConfig,
          skipIfRunning: true,
        });
        const first = await stub.invokeScheduled();
        if (!first.success) throw new Error('Expected request to be captured');
        await stub.updateRequest(first.requestId, { process_status: 'inprogress' });

        await ageRequest(stub, first.requestId, ACTIVE_RUN_STALE_AFTER_SECONDS + 1);

        if (source === 'alarm') {
          await runInDurableObject(stub, async instance => instance.alarm());
        } else {
          await expect(stub.invokeScheduled()).resolves.toMatchObject({ success: true });
        }
        expect((await stub.listRequests()).requests).toHaveLength(2);
      }
    );

    it('skips webhook captures while a previous run is in progress', async () => {
      const triggerId = 'skip-webhook';
      const stub = env.TRIGGER_DO.get(
        env.TRIGGER_DO.idFromName(`${testUserNamespace}/${triggerId}`)
      );
      await stub.configure(testUserNamespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
        skipIfRunning: true,
      });

      const first = await stub.captureRequest(webhookRequest);
      if (!first.success) throw new Error('Expected request to be captured');
      await stub.updateRequest(first.requestId, { process_status: 'inprogress' });
      await ageRequest(stub, first.requestId, 11 * 60 * 60);
      await expect(stub.captureRequest(webhookRequest)).resolves.toEqual({
        success: false,
        error: 'RUN_IN_PROGRESS',
      });
      expect((await stub.listRequests()).requests).toHaveLength(1);

      await ageRequest(stub, first.requestId, ACTIVE_RUN_STALE_AFTER_SECONDS + 1);
      await expect(stub.captureRequest(webhookRequest)).resolves.toMatchObject({ success: true });
      expect((await stub.listRequests()).requests).toHaveLength(2);
    });
  });

  describe('listRequests', () => {
    it('should return captured requests for a paused trigger', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const captured = await stub.captureRequest({
        method: 'POST',
        path: '/while-active',
        queryString: null,
        headers: {},
        body: 'body',
        contentType: null,
        sourceIp: null,
      });
      expect(captured.success).toBe(true);

      await stub.updateConfig({ isActive: false });

      const result = await stub.listRequests();
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0].path).toBe('/while-active');
      if (!captured.success) throw new Error('capture failed');
      expect(await stub.getRequest(captured.requestId)).toMatchObject({ path: '/while-active' });
    });

    it('should return empty array for new trigger', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const result = await stub.listRequests();

      expect(result.requests).toEqual([]);
    });

    it('should return captured requests in reverse chronological order', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      // Capture multiple requests with a small delay to ensure different timestamps
      await stub.captureRequest({
        method: 'POST',
        path: '/first',
        queryString: null,
        headers: {},
        body: 'first',
        contentType: null,
        sourceIp: null,
      });

      // Small delay to ensure different timestamps
      await new Promise(resolve => setTimeout(resolve, 10));

      await stub.captureRequest({
        method: 'POST',
        path: '/second',
        queryString: null,
        headers: {},
        body: 'second',
        contentType: null,
        sourceIp: null,
      });

      const result = await stub.listRequests();

      expect(result.requests.length).toBe(2);
      expect(result.requests[0].path).toBe('/second');
      expect(result.requests[1].path).toBe('/first');
    });
  });

  describe('getRequest', () => {
    it('should return null for non-existent request', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const request = await stub.getRequest('non-existent-id');

      expect(request).toBeNull();
    });

    it('should return request with parsed headers', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const captureResult = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: { 'x-custom': 'value', 'content-type': 'application/json' },
        body: '{}',
        contentType: 'application/json',
        sourceIp: '10.0.0.1',
      });

      expect(captureResult.success).toBe(true);
      if (!captureResult.success) {
        throw new Error('Expected captureRequest to succeed');
      }

      const request = await stub.getRequest(captureResult.requestId);

      expect(request).toBeDefined();
      if (!request) {
        throw new Error('Expected request to be defined');
      }
      expect(request.headers).toEqual({
        'x-custom': 'value',
        'content-type': 'application/json',
      });
      expect(request.sourceIp).toBe('10.0.0.1');
    });
  });

  describe('updateRequest', () => {
    it('should update status, timestamps, and session id', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const captureResult = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: {},
        body: '{}',
        contentType: null,
        sourceIp: null,
      });

      expect(captureResult.success).toBe(true);
      if (!captureResult.success) {
        throw new Error('Expected captureRequest to succeed');
      }

      await stub.updateRequest(captureResult.requestId, {
        process_status: 'inprogress',
        started_at: '2024-01-01T00:00:00Z',
        cloud_agent_session_id: 'session-123',
      });

      const request = await stub.getRequest(captureResult.requestId);

      expect(request).toBeDefined();
      if (!request) {
        throw new Error('Expected request to be defined');
      }
      expect(request.processStatus).toBe('inprogress');
      expect(request.startedAt).toBe('2024-01-01T00:00:00Z');
      expect(request.cloudAgentSessionId).toBe('session-123');
    });
  });

  it('stores nothing when a request names a trigger that was never configured', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/nobody/never-configured'));

    await expect(
      stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: {},
        body: '{}',
        contentType: null,
        sourceIp: null,
      })
    ).resolves.toEqual({ success: false, error: 'Trigger not configured or inactive' });

    await expect(
      runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{ name: string }>(
            `SELECT name FROM sqlite_schema WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`
          )
          .toArray()
      )
    ).resolves.toEqual([]);
  });

  describe('deleteTrigger', () => {
    it('should delete all trigger data', async () => {
      const id = env.TRIGGER_DO.idFromName(`${testUserNamespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(testUserNamespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: {},
        body: '{}',
        contentType: null,
        sourceIp: null,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put('sentinel', 'deleteAll must remove this too');
        await state.storage.setAlarm(Date.now() + 60_000);
      });

      const result = await stub.deleteTrigger();

      expect(result.success).toBe(true);

      await expect(
        runInDurableObject(stub, async (_instance, state) => ({
          keys: [...(await state.storage.list()).keys()],
          alarm: await state.storage.getAlarm(),
        }))
      ).resolves.toEqual({ keys: [], alarm: null });

      // deleteTrigger() itself must not migrate: the wiped database has no application tables
      // until the first later RPC re-runs ensureSchema().
      await expect(
        runInDurableObject(stub, async (_instance, state) =>
          state.storage.sql
            .exec<{ name: string }>(
              `SELECT name FROM sqlite_schema WHERE type = 'table'
               AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`
            )
            .toArray()
            .map(row => row.name)
        )
      ).resolves.toEqual([]);

      // The schema is rebuilt lazily on the warm instance, so requests still answer.
      await expect(stub.exists()).resolves.toBe(false);
      await expect(stub.listRequests()).resolves.toEqual({ requests: [] });
    });
  });
});

describe('trigger config memoization', () => {
  const namespace = 'user/config-memo';

  function triggerStub(triggerId: string) {
    return env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
  }

  function selectSpyFor(instance: TriggerDO) {
    const db = (instance as unknown as { db: { select: (...args: unknown[]) => unknown } }).db;
    return vi.spyOn(db, 'select');
  }

  it('answers exists from a lightweight trigger_id read even when full config parsing fails', async () => {
    const triggerId = 'lightweight-exists';
    const stub = triggerStub(triggerId);
    await stub.configure(namespace, triggerId, {
      promptTemplate: 'Process {{body}}',
      bodySchema: { type: 'object', properties: { event: { type: 'string' } } },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(triggerConfig)
        .set({ sandbox_allocation: 'not-a-sandbox-allocation' })
        .run();
    });

    const result = await runInDurableObject(stub, async instance => {
      const selectSpy = selectSpyFor(instance);
      try {
        const exists = await instance.exists();
        const existsCalls = selectSpy.mock.calls.length;
        const existsArgs = selectSpy.mock.calls[0]?.[0];
        await expect(instance.getConfig()).rejects.toThrow();
        await expect(instance.getConfig()).rejects.toThrow();
        return { exists, existsCalls, existsArgs, totalCalls: selectSpy.mock.calls.length };
      } finally {
        selectSpy.mockRestore();
      }
    });

    expect(result.exists).toBe(true);
    expect(result.existsCalls).toBe(1);
    expect(result.existsArgs).toEqual({ triggerId: triggerConfig.trigger_id });
    expect(result.totalCalls).toBe(3);
  });

  it('reuses the memo across repeated getConfig and warm exists calls', async () => {
    const triggerId = 'memo-hits';
    const stub = triggerStub(triggerId);
    await stub.configure(namespace, triggerId, {
      promptTemplate: 'Process {{body}}',
      bodySchema: {
        type: 'object',
        properties: {
          nested: {
            type: 'object',
            properties: { values: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    });

    const result = await runInDurableObject(stub, async instance => {
      const configMemo = (instance as unknown as { configMemo?: unknown }).configMemo;
      const selectSpy = selectSpyFor(instance);
      try {
        const first = await instance.getConfig();
        const afterFirst = selectSpy.mock.calls.length;
        const second = await instance.getConfig();
        const exists = await instance.exists();
        return {
          configMemoBeforeRead: configMemo,
          first,
          secondIsSameRef: first === second,
          exists,
          afterFirst,
          afterAll: selectSpy.mock.calls.length,
        };
      } finally {
        selectSpy.mockRestore();
      }
    });

    expect(result.configMemoBeforeRead).toBeUndefined();
    expect(result.first).not.toBeNull();
    expect(result.secondIsSameRef).toBe(true);
    expect(result.exists).toBe(true);
    expect(result.afterFirst).toBe(1);
    expect(result.afterAll).toBe(1);
  });

  it('invalidates the memo after configure and updateConfig writes', async () => {
    const triggerId = 'memo-write-invalidation';
    const stub = triggerStub(triggerId);

    await stub.configure(namespace, triggerId, { promptTemplate: 'First' });
    expect((await stub.getConfig())?.promptTemplate).toBe('First');

    await stub.configure(namespace, triggerId, { promptTemplate: 'Second' });
    await runInDurableObject(stub, async instance => {
      expect((instance as unknown as { configMemo?: unknown }).configMemo).toBeUndefined();
    });
    expect((await stub.getConfig())?.promptTemplate).toBe('Second');

    await stub.updateConfig({ promptTemplate: 'Third' });
    await runInDurableObject(stub, async instance => {
      expect((instance as unknown as { configMemo?: unknown }).configMemo).toBeUndefined();
    });
    expect((await stub.getConfig())?.promptTemplate).toBe('Third');
  });

  it('returns the sanitized stored config from configure and updateConfig', async () => {
    const triggerId = 'response-config';
    const stub = triggerStub(triggerId);
    const input = {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
      promptTemplate: 'Process {{body}}',
      activationMode: 'scheduled' as const,
      cronExpression: '*/5 * * * *',
    };

    const created = await stub.configure(namespace, triggerId, input);
    expect(created).toMatchObject({
      success: true,
      config: {
        triggerId,
        namespace,
        promptTemplate: 'Process {{body}}',
        createdAt: expect.any(String),
        nextScheduledAt: expect.any(String),
        webhookAuthConfigured: false,
      },
    });
    if (!created.success) throw new Error('Expected configure to succeed');
    expect(created.config).not.toHaveProperty('webhookAuthSecretHash');
    const createdAt = created.config?.createdAt;

    const reconfigured = await stub.configure(namespace, triggerId, {
      ...input,
      promptTemplate: 'Reconfigured',
    });
    expect(reconfigured).toMatchObject({
      success: true,
      config: { promptTemplate: 'Reconfigured', createdAt },
    });

    const updated = await stub.updateConfig({ promptTemplate: 'Updated' });
    expect(updated).toMatchObject({
      success: true,
      config: {
        triggerId,
        namespace,
        promptTemplate: 'Updated',
        createdAt,
        nextScheduledAt: expect.any(String),
      },
    });
    if (!updated.success) throw new Error('Expected updateConfig to succeed');
    expect(updated.config?.nextScheduledAt).toBe((await stub.getConfig())?.nextScheduledAt);
    expect(updated.config?.createdAt).toBe(createdAt);
  });

  it('returns config null when post-write response sanitization fails', async () => {
    const triggerId = 'response-config-fallback';
    const stub = triggerStub(triggerId);
    await runInDurableObject(stub, async instance => {
      const target = instance as unknown as {
        sanitizeConfigForResponse: (config: unknown) => unknown;
      };
      const spy = vi.spyOn(target, 'sanitizeConfigForResponse').mockImplementation(() => {
        throw new Error('sanitize failed');
      });
      try {
        await expect(
          instance.configure(namespace, triggerId, { promptTemplate: 'Created' })
        ).resolves.toEqual({ success: true, config: null });
        await expect(instance.updateConfig({ promptTemplate: 'Updated' })).resolves.toEqual({
          success: true,
          config: null,
        });
      } finally {
        spy.mockRestore();
      }
    });
    expect((await stub.getConfig())?.promptTemplate).toBe('Updated');
  });

  it('invalidates the memo when an alarm records scheduling progress', async () => {
    const triggerId = 'memo-alarm-invalidation';
    const stub = triggerStub(triggerId);
    await stub.configure(namespace, triggerId, {
      promptTemplate: 'Run',
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    expect((await stub.getConfig())?.lastScheduledAt).toBeNull();

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
    } finally {
      sendSpy.mockRestore();
    }

    expect((await stub.getConfig())?.lastScheduledAt).toEqual(expect.any(String));
  });

  it('invalidates the memo on deleteTrigger', async () => {
    const triggerId = 'memo-delete-invalidation';
    const stub = triggerStub(triggerId);
    await stub.configure(namespace, triggerId, { promptTemplate: 'Delete me' });
    expect(await stub.getConfig()).not.toBeNull();

    await stub.deleteTrigger();

    await runInDurableObject(stub, async instance => {
      expect((instance as unknown as { configMemo?: unknown }).configMemo).toBeUndefined();
    });
    expect(await stub.getConfig()).toBeNull();
    expect(await stub.exists()).toBe(false);
  });

  it('expires the memo after CONFIG_MEMO_TTL_MS without sleeping', async () => {
    const triggerId = 'memo-ttl-expiry';
    const stub = triggerStub(triggerId);
    await stub.configure(namespace, triggerId, { promptTemplate: 'Before expiry' });

    const now = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await runInDurableObject(stub, async (instance, state) => {
        expect((await instance.getConfig())?.promptTemplate).toBe('Before expiry');
        drizzle(state.storage)
          .update(triggerConfig)
          .set({ prompt_template: 'After expiry' })
          .where(eq(triggerConfig.trigger_id, triggerId))
          .run();

        nowSpy.mockReturnValue(now + CONFIG_MEMO_TTL_MS - 1);
        expect((await instance.getConfig())?.promptTemplate).toBe('Before expiry');

        nowSpy.mockReturnValue(now + CONFIG_MEMO_TTL_MS);
        expect((await instance.getConfig())?.promptTemplate).toBe('After expiry');
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('trigger configuration validation parity', () => {
  it('returns NOT_FOUND from updateConfig for an unconfigured trigger', async () => {
    const triggerId = 'update-not-found';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/user-1/${triggerId}`));
    await expect(stub.updateConfig({ promptTemplate: 'Updated' })).resolves.toEqual({
      success: false,
      error: 'NOT_FOUND',
    });
  });

  it('logs rejected skip-if-running updates', async () => {
    const triggerId = 'skip-update-rejected';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/user-1/${triggerId}`));
    await stub.configure('user/user-1', triggerId, {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: '00000000-0000-4000-8000-000000000001',
      promptTemplate: 'Run',
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await expect(stub.updateConfig({ skipIfRunning: true })).resolves.toEqual({
        success: false,
        error: 'VALIDATION_ERROR',
        message: skipIfRunningUnsupported,
      });
      expect(warn).toHaveBeenCalledWith(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target: 'kiloclaw_chat',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('uses canonical target validation messages on configure and update', async () => {
    const triggerId = 'canonical-validation';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/user-1/${triggerId}`));
    const bodySchema = { type: 'string' as const };

    await runInDurableObject(stub, async instance => {
      await expect(
        instance.configure('user/user-1', triggerId, {
          promptTemplate: 'test',
          activationMode: 'scheduled',
          cronExpression: '* * * * *',
          bodySchema,
        })
      ).rejects.toThrow('Body validation is only available for Cloud Agent webhooks');
      expect(await instance.getConfig()).toBeNull();
    });

    await stub.configure('user/user-1', triggerId, {
      promptTemplate: 'test',
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    await runInDurableObject(stub, async instance => {
      await expect(instance.updateConfig({ bodySchema })).resolves.toEqual({
        success: false,
        error: 'VALIDATION_ERROR',
        message: 'Body validation is only available for Cloud Agent webhooks',
      });
      expect((instance as unknown as { configMemo?: unknown }).configMemo).toBeUndefined();
    });
  });

  it('validates scheduled cron fields and cron-only updates against the stored timezone', async () => {
    const triggerId = 'cron-validation';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/user-1/${triggerId}`));

    await runInDurableObject(stub, async instance => {
      await expect(
        instance.configure('user/user-1', triggerId, {
          promptTemplate: 'Run',
          activationMode: 'scheduled',
          cronExpression: '* * * * *',
          cronTimezone: 'Not/AZone',
        })
      ).rejects.toThrow('Invalid timezone');
      await expect(
        instance.configure('user/user-1', triggerId, {
          promptTemplate: 'Run',
          activationMode: 'scheduled',
          cronExpression: 'not-a-cron',
        })
      ).rejects.toThrow();
      await expect(
        instance.configure('user/user-1', triggerId, {
          promptTemplate: 'Run',
          activationMode: 'scheduled',
        })
      ).rejects.toThrow('cronExpression is required for scheduled triggers');
      expect(await instance.getConfig()).toBeNull();
    });

    await stub.configure('user/user-1', triggerId, {
      promptTemplate: 'Run',
      activationMode: 'scheduled',
      cronExpression: '*/5 * * * *',
      cronTimezone: 'America/New_York',
    });

    await runInDurableObject(stub, async instance => {
      await expect(instance.updateConfig({ cronTimezone: 'Not/AZone' })).resolves.toEqual({
        success: false,
        error: 'VALIDATION_ERROR',
        message: 'Invalid timezone',
      });
    });

    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage).update(triggerConfig).set({ cron_timezone: 'Not/AZone' }).run();
      await expect(instance.updateConfig({ cronExpression: '* * * * *' })).resolves.toEqual({
        success: false,
        error: 'VALIDATION_ERROR',
        message: 'Invalid timezone',
      });
    });
    expect((await stub.getConfig())?.cronExpression).toBe('*/5 * * * *');
  });
});

describe('webhook body validation', () => {
  const bodySchema = {
    type: 'object' as const,
    properties: { event: { type: 'string' as const, enum: ['issue.opened', 'issue.closed'] } },
    required: ['event'],
    additionalProperties: false,
  };
  const captured = (body: string, headers: Record<string, string> = {}) => ({
    method: 'POST',
    path: '/',
    queryString: null,
    headers,
    body,
    contentType: 'application/json',
    sourceIp: null,
  });

  it('rejects invalid input before request persistence and queue dispatch, then captures exact valid bytes', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/schema/capture'));
    await stub.configure('user/schema', 'capture', { promptTemplate: '{{body}}', bodySchema });
    for (const body of [
      '{',
      '{}',
      '{"event":"private-value"}',
      '{"event":"issue.opened","extra":true}',
    ]) {
      const result = await stub.captureRequest(captured(body));
      expect(result).toMatchObject({ success: false, error: 'Body validation failed' });
      expect(JSON.stringify(result)).not.toContain('private-value');
      expect((await stub.listRequests()).requests).toEqual([]);
    }
    // A failing queue proves that invalid payloads never reach enqueue.
    await runInDurableObject(stub, async instance => {
      const queue = (instance as unknown as { env: Env }).env.WEBHOOK_DELIVERY_QUEUE;
      const send = vi.spyOn(queue, 'send').mockRejectedValue(new Error('queue unavailable'));
      const rejected = await instance.captureRequest(captured('{}'));
      expect(rejected.success).toBe(false);
      expect(send).not.toHaveBeenCalled();
      send.mockRestore();
    });
    const raw = ' { "event" : "issue.opened" }\n';
    const accepted = await stub.captureRequest(captured(raw));
    expect(accepted.success).toBe(true);
    if (accepted.success) expect((await stub.getRequest(accepted.requestId))?.body).toBe(raw);
    expect((await stub.listRequests()).requests).toHaveLength(1);
  });

  it('authenticates before schema validation', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/schema/auth'));
    await stub.configure('user/schema', 'auth', {
      promptTemplate: '{{body}}',
      bodySchema,
      webhookAuth: { header: 'x-secret', secret: 'test-secret-0123456' },
    });
    expect(await stub.captureRequest(captured('{'))).toEqual({
      success: false,
      error: 'Unauthorized',
    });
    expect(
      await stub.captureRequest(captured('{', { 'x-secret': 'test-secret-0123456' }))
    ).toMatchObject({
      success: false,
      error: 'Body validation failed',
    });
    expect((await stub.listRequests()).requests).toEqual([]);
  });

  it('persists schema/profile updates in SQLite, preserves omission and clears null', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/schema/persistence'));
    await stub.configure('user/schema', 'persistence', {
      promptTemplate: '{{body}}',
      profileId: 'saved-profile',
      bodySchema,
    });
    await stub.updateConfig({ promptTemplate: 'Changed' });
    expect(await stub.getConfig()).toMatchObject({ bodySchema, profileId: 'saved-profile' });
    await runInDurableObject(stub, async (instance, state) => {
      expect(await instance.getConfig()).toMatchObject({ bodySchema, profileId: 'saved-profile' });
      expect(drizzle(state.storage).select().from(triggerConfig).get()).toMatchObject({
        body_schema: bodySchema,
        profile_id: 'saved-profile',
      });
    });
    await stub.updateConfig({ bodySchema: null, profileId: null });
    expect(await stub.getConfigForResponse()).toMatchObject({ bodySchema: null, profileId: null });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(drizzle(state.storage).select().from(triggerConfig).get()).toMatchObject({
        body_schema: null,
        profile_id: null,
      });
    });
    expect((await stub.captureRequest(captured('plain text'))).success).toBe(true);
    await stub.updateConfig({ bodySchema });
    expect((await stub.captureRequest(captured('plain text'))).success).toBe(false);
  });

  it('rejects body schemas for scheduled and KiloClaw targets on direct RPC', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/schema/unsupported'));
    for (const options of [
      { activationMode: 'scheduled' as const, cronExpression: '* * * * *' },
      { targetType: 'kiloclaw_chat' as const },
    ]) {
      await runInDurableObject(stub, async instance => {
        await expect(
          instance.configure('user/schema', 'unsupported', {
            promptTemplate: 'test',
            bodySchema,
            ...options,
          })
        ).rejects.toThrow('only available');
      });
      await stub.configure('user/schema', 'unsupported', { promptTemplate: 'test', ...options });
      await runInDurableObject(stub, async instance => {
        await expect(instance.updateConfig({ bodySchema })).resolves.toEqual({
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Body validation is only available for Cloud Agent webhooks',
        });
      });
    }
  });
});

describe('JSON own-property capture', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'validates %s without changing accepted raw bodies',
    async key => {
      for (const nested of [false, true]) {
        const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/special/${key}-${nested}`));
        const objectSchema = {
          type: 'object',
          properties: { [key]: { type: 'string' } },
          additionalProperties: false,
        };
        const wrapSchema = (schema: object) =>
          nested
            ? {
                type: 'object',
                properties: { outer: schema },
                required: ['outer'],
                additionalProperties: false,
              }
            : schema;
        const wrapBody = (value: object) => JSON.stringify(nested ? { outer: value } : value);
        const capture = (body: string) =>
          stub.captureRequest({
            method: 'POST',
            path: '/',
            queryString: null,
            headers: {},
            body,
            contentType: 'application/json',
            sourceIp: null,
          });
        await stub.configure('user/special', `${key}-${nested}`, {
          promptTemplate: '{{body}}',
          bodySchema: wrapSchema(objectSchema),
        });
        expect((await capture(wrapBody({}))).success).toBe(true);
        const raw = ` \n${wrapBody({ [key]: 'value' })} \n`;
        const accepted = await capture(raw);
        expect(accepted.success).toBe(true);
        if (accepted.success) expect((await stub.getRequest(accepted.requestId))?.body).toBe(raw);
        await stub.updateConfig({ bodySchema: wrapSchema({ ...objectSchema, required: [key] }) });
        expect(await capture(wrapBody({}))).toMatchObject({
          success: false,
          error: 'Body validation failed',
        });
        expect(await capture(wrapBody({ [key]: 42 }))).toMatchObject({
          success: false,
          error: 'Body validation failed',
        });
        expect((await stub.listRequests()).requests).toHaveLength(2);
        expect((await capture(raw)).success).toBe(true);
        expect((await stub.listRequests()).requests).toHaveLength(3);
      }
    }
  );
});

describe('standard JSON Schema patterns', () => {
  it('persists a grouped unanchored pattern and captures matching raw bytes', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/standard'));
    const bodySchema = {
      type: 'object',
      properties: { event: { type: 'string', pattern: 'issue\\.(opened|closed)' } },
      required: ['event'],
      additionalProperties: false,
    };
    await stub.configure('user/pattern', 'standard', { promptTemplate: '{{body}}', bodySchema });
    expect((await stub.getConfig())?.bodySchema).toEqual(bodySchema);
    const capture = (body: string) =>
      stub.captureRequest({
        method: 'POST',
        path: '/',
        queryString: null,
        headers: {},
        body,
        contentType: 'application/json',
        sourceIp: null,
      });
    const raw = ' {"event":"prefix issue.opened suffix"}\n';
    const result = await capture(raw);
    expect(result.success).toBe(true);
    if (result.success) expect((await stub.getRequest(result.requestId))?.body).toBe(raw);
    expect(await capture('{"event":"issue.changed"}')).toMatchObject({
      success: false,
      error: 'Body validation failed',
    });
    expect((await stub.listRequests()).requests).toHaveLength(1);
  });

  it('rejects malformed patterns before configuration persistence', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/malformed'));
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.configure('user/pattern', 'malformed', {
          promptTemplate: '{{body}}',
          bodySchema: { type: 'string', pattern: '[' },
        })
      ).rejects.toThrow('Pattern must be a valid regular expression');
    });
    expect(await stub.getConfig()).toBeNull();
    expect((await stub.listRequests()).requests).toEqual([]);
  });

  it('refuses patterns outside the accepted subset', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/subset'));
    const bodySchema = { type: 'string', pattern: '^(a+)+$' };
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.configure('user/pattern', 'subset', {
          promptTemplate: '{{body}}',
          bodySchema,
        })
      ).rejects.toThrow('Pattern must not combine quantifiers');
    });
    expect(await stub.getConfig()).toBeNull();
    await stub.configure('user/pattern', 'subset', { promptTemplate: '{{body}}' });
    await runInDurableObject(stub, async instance => {
      await expect(instance.updateConfig({ bodySchema })).rejects.toThrow(
        'Pattern must not combine quantifiers'
      );
    });
    expect((await stub.getConfig())?.bodySchema).toBeNull();
  });

  it('keeps a schema stored under the previous policy loadable and captures without applying it', async () => {
    const legacySchema = {
      type: 'object',
      properties: { event: { type: 'string', pattern: '^(a+)+$' } },
      required: ['event'],
      additionalProperties: false,
    };
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/legacy'));
    await stub.configure('user/pattern', 'legacy', {
      promptTemplate: '{{body}}',
      bodySchema: { type: 'object', properties: { event: { type: 'string' } } },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(triggerConfig)
        .set({ body_schema: legacySchema })
        .where(eq(triggerConfig.trigger_id, 'legacy'))
        .run();
    });
    expect((await stub.getConfig())?.bodySchema).toEqual(legacySchema);
    expect((await stub.getConfigForResponse())?.bodySchema).toEqual(legacySchema);
    const capture = (body: string) =>
      stub.captureRequest({
        method: 'POST',
        path: '/',
        queryString: null,
        headers: {},
        body,
        contentType: 'application/json',
        sourceIp: null,
      });
    const started = Date.now();
    expect(await capture(JSON.stringify({ event: `${'a'.repeat(40)}!` }))).toMatchObject({
      success: true,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await capture('{}')).toMatchObject({ success: true });
    expect(await capture('not json')).toMatchObject({
      success: false,
      error: 'Body validation failed',
    });
    await runInDurableObject(stub, async instance => {
      await expect(instance.updateConfig({ bodySchema: legacySchema })).rejects.toThrow(
        'Pattern must not combine quantifiers'
      );
    });
  });

  it('rejects an over-budget pattern on create and update', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/over-budget'));
    const pattern = '^' + 'a+'.repeat(20) + 'b$';
    const bodySchema = { type: 'object', properties: { event: { type: 'string', pattern } } };
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.configure('user/pattern', 'over-budget', {
          promptTemplate: '{{body}}',
          bodySchema,
        })
      ).rejects.toThrow('Pattern must not combine quantifiers');
    });
    expect(await stub.getConfig()).toBeNull();
    expect((await stub.listRequests()).requests).toEqual([]);
    await stub.configure('user/pattern', 'over-budget', { promptTemplate: '{{body}}' });
    await runInDurableObject(stub, async instance => {
      await expect(instance.updateConfig({ bodySchema })).rejects.toThrow(
        'Pattern must not combine quantifiers'
      );
    });
    expect((await stub.getConfig())?.bodySchema).toBeNull();
  });

  it('keeps a stored over-budget pattern loadable', async () => {
    const legacySchema = {
      type: 'object',
      properties: { event: { type: 'string', pattern: '^' + 'a+'.repeat(20) + 'b$' } },
      required: ['event'],
      additionalProperties: false,
    };
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/pattern/legacy-over-budget'));
    await stub.configure('user/pattern', 'legacy-over-budget', {
      promptTemplate: '{{body}}',
      bodySchema: { type: 'object', properties: { event: { type: 'string' } } },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(triggerConfig)
        .set({ body_schema: legacySchema })
        .where(eq(triggerConfig.trigger_id, 'legacy-over-budget'))
        .run();
    });
    expect((await stub.getConfig())?.bodySchema).toEqual(legacySchema);
    expect(validateWebhookBody(legacySchema, JSON.stringify({ event: 'aab' }))).toEqual({
      valid: true,
      unsupportedPatterns: ['/properties/event/pattern'],
    });
    const started = Date.now();
    expect(
      await stub.captureRequest({
        method: 'POST',
        path: '/',
        queryString: null,
        headers: {},
        body: JSON.stringify({ event: 'aab' }),
        contentType: 'application/json',
        sourceIp: null,
      })
    ).toMatchObject({ success: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('deduplicates active and succeeded requests by Idempotency-Key and allows retry after terminal failure', async () => {
    const namespace = 'user/idemp-user';
    const triggerId = 'idempotency-dedup';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
    await stub.configure(namespace, triggerId, {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model-1',
      promptTemplate: 'Review {{body}}',
    });

    const key = 'Kilo-Org/cloud#18936@42ceb571a7aedb8e00170a4b571dc324cc19c2b9';
    const first = await stub.captureRequest({
      ...webhookRequest,
      headers: { 'idempotency-key': key },
    });
    if (!first.success) throw new Error('Expected first capture to succeed');

    // Duplicate while captured returns original requestId without inserting a second row.
    const dupCaptured = await stub.captureRequest({
      ...webhookRequest,
      headers: { 'idempotency-key': key },
    });
    expect(dupCaptured).toEqual({
      success: true,
      requestId: first.requestId,
      deduplicated: true,
    });

    // Duplicate while inprogress also deduplicates.
    await stub.updateRequest(first.requestId, { process_status: 'inprogress' });
    const dupInProgress = await stub.captureRequest({
      ...webhookRequest,
      headers: { 'idempotency-key': key },
    });
    expect(dupInProgress).toEqual({
      success: true,
      requestId: first.requestId,
      deduplicated: true,
    });

    // Duplicate after terminal success still deduplicates.
    await stub.updateRequest(first.requestId, { process_status: 'success' });
    const dupSuccess = await stub.captureRequest({
      ...webhookRequest,
      headers: { 'idempotency-key': key },
    });
    expect(dupSuccess).toEqual({
      success: true,
      requestId: first.requestId,
      deduplicated: true,
    });

    // Once all prior rows for this key are terminal failed, a retry captures a fresh delivery.
    await stub.updateRequest(first.requestId, {
      process_status: 'failed',
      error_message: 'Repository clone timed out',
    });
    const retried = await stub.captureRequest({
      ...webhookRequest,
      headers: { 'idempotency-key': key },
    });
    if (!retried.success) throw new Error('Expected retry after failure to succeed');
    expect(retried.deduplicated).toBeUndefined();
    expect(retried.requestId).not.toBe(first.requestId);

    // Invalid idempotency keys (blank, whitespace, spaces, tabs, non-ASCII, overlong) are rejected.
    for (const invalidKey of ['', '   ', 'bad key', 'bad\tkey', 'héllo', 'k'.repeat(257)]) {
      const rejected = await stub.captureRequest({
        ...webhookRequest,
        headers: { 'idempotency-key': invalidKey },
      });
      expect(rejected).toEqual({ success: false, error: 'Invalid Idempotency-Key header' });
    }
  });

  it('skips Idempotency-Key extraction when the trigger configures Idempotency-Key as its auth header', async () => {
    const namespace = 'user/idemp-auth-collision';
    const triggerId = 'auth-uses-idemp-header';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
    const sharedSecret = 'super-secret-webhook-token-12345';
    await stub.configure(namespace, triggerId, {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'openai/gpt-4.1',
      promptTemplate: 'Process {{body}}',
      webhookAuth: {
        header: 'Idempotency-Key',
        secret: sharedSecret,
      },
    });

    const req = {
      method: 'POST',
      path: '/webhook',
      queryString: null,
      headers: { 'idempotency-key': sharedSecret },
      body: JSON.stringify({ event: 'delivery' }),
      contentType: 'application/json',
      sourceIp: null,
    };
    const first = await stub.captureRequest(req);
    const second = await stub.captureRequest(req);
    if (!first.success || !second.success) {
      throw new Error('Expected both authenticated deliveries to succeed');
    }
    expect(second.deduplicated).toBeUndefined();
    expect(second.requestId).not.toBe(first.requestId);

    await runInDurableObject(stub, async (_instance, state) => {
      const rows = drizzle(state.storage).select().from(requests).all();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.idempotency_key).toBeNull();
      }
    });
  });

  it('awaits pending enqueue on concurrent duplicate and fails instead of returning 200 when enqueue fails', async () => {
    const namespace = 'user/idemp-pending-enqueue';
    const triggerId = 'pending-enqueue-race';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
    await stub.configure(namespace, triggerId, {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'openai/gpt-4.1',
      promptTemplate: 'Process {{body}}',
    });

    const req = {
      method: 'POST',
      path: '/webhook',
      queryString: null,
      headers: { 'idempotency-key': 'race-key-fail-1' },
      body: JSON.stringify({ event: 'race' }),
      contentType: 'application/json',
      sourceIp: null,
    };

    const [firstResult, secondResult] = await runInDurableObject(stub, async instance => {
      const gate = Promise.withResolvers<void>();
      const originalSend = env.WEBHOOK_DELIVERY_QUEUE.send.bind(env.WEBHOOK_DELIVERY_QUEUE);
      const sendSpy = vi
        .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
        .mockImplementationOnce(async () => {
          await gate.promise;
          throw new Error('queue temporarily unavailable');
        });
      try {
        const firstPromise = instance.captureRequest(req);
        const secondPromise = instance.captureRequest(req);
        gate.resolve();
        return await Promise.all([firstPromise, secondPromise]);
      } finally {
        sendSpy.mockImplementation(originalSend);
        sendSpy.mockRestore();
      }
    });

    expect(firstResult).toEqual({
      success: false,
      error: 'Failed to queue request for processing',
    });
    expect(secondResult).toEqual({
      success: false,
      error: 'Failed to queue request for processing',
    });

    // Once the failed row is recorded, a subsequent retry succeeds cleanly.
    const retried = await stub.captureRequest(req);
    expect(retried).toMatchObject({ success: true });
  });
});

describe('enqueue pending recovery', () => {
  async function configuredTrigger(
    namespace: string,
    triggerId: string,
    overrides: NonNullable<Parameters<TriggerDO['configure']>[2]> = {}
  ) {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
    await stub.configure(namespace, triggerId, {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'openai/gpt-4.1',
      promptTemplate: 'Process {{body}}',
      ...overrides,
    });
    return stub;
  }

  async function seedRequest(
    stub: DurableObjectStub<TriggerDO>,
    row: {
      id: string;
      processStatus?: (typeof requests.$inferInsert)['process_status'];
      enqueuePending?: number | null;
      idempotencyKey?: string | null;
      triggerSource?: 'webhook' | 'scheduled';
      createdAt?: number;
      timestamp?: string;
    }
  ): Promise<void> {
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .insert(requests)
        .values({
          id: row.id,
          timestamp: row.timestamp ?? '2026-01-01T00:00:00.000Z',
          created_at: row.createdAt ?? Math.floor(Date.now() / 1000),
          method: 'POST',
          path: '/webhook',
          headers: '{}',
          body: '{}',
          process_status: row.processStatus ?? 'captured',
          enqueue_pending: row.enqueuePending ?? null,
          idempotency_key: row.idempotencyKey ?? null,
          trigger_source: row.triggerSource ?? 'webhook',
        })
        .run();
    });
  }

  async function readRow(stub: DurableObjectStub<TriggerDO>, id: string) {
    return runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).where(eq(requests.id, id)).get()
    );
  }

  it('re-enqueues an orphaned pending request on an idempotent duplicate', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'duplicate-retry';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, {
      id: 'orphan-duplicate',
      enqueuePending: 1,
      idempotencyKey: 'orphan-duplicate-key',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      const result = await stub.captureRequest({
        ...webhookRequest,
        headers: { 'idempotency-key': 'orphan-duplicate-key' },
      });
      expect(result).toEqual({
        success: true,
        requestId: 'orphan-duplicate',
        deduplicated: true,
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(
        { namespace, triggerId, requestId: 'orphan-duplicate' },
        { contentType: 'json' }
      );
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-duplicate')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
  });

  it('fails an orphaned pending duplicate when enqueue fails and releases its in-flight slot', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'duplicate-failure';
    const stub = await configuredTrigger(namespace, triggerId);
    const now = Math.floor(Date.now() / 1000);
    for (let index = 0; index < MAX_INFLIGHT_REQUESTS - 1; index++) {
      await seedRequest(stub, {
        id: `inflight-${index}`,
        processStatus: 'inprogress',
        createdAt: now,
      });
    }
    await seedRequest(stub, {
      id: 'orphan-failing',
      enqueuePending: 1,
      idempotencyKey: 'orphan-failing-key',
      createdAt: now,
    });

    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('queue unavailable'));
    try {
      const duplicate = await stub.captureRequest({
        ...webhookRequest,
        headers: { 'idempotency-key': 'orphan-failing-key' },
      });
      expect(duplicate).toEqual({
        success: false,
        error: 'Failed to queue request for processing',
      });
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-failing')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
      error_message: 'Queue enqueue failed: queue unavailable',
    });
    await expect(stub.captureRequest(webhookRequest)).resolves.toMatchObject({ success: true });
  });

  it('recovers orphaned pending requests before checking the in-flight limit', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'inflight-recovery';
    const stub = await configuredTrigger(namespace, triggerId);
    const now = Math.floor(Date.now() / 1000);
    for (let index = 0; index < MAX_INFLIGHT_REQUESTS - 1; index++) {
      await seedRequest(stub, {
        id: `inflight-${index}`,
        processStatus: 'inprogress',
        createdAt: now,
      });
    }
    await seedRequest(stub, { id: 'orphan-no-key', enqueuePending: 1, createdAt: now });

    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('queue unavailable'));
    try {
      const captured = await stub.captureRequest(webhookRequest);
      expect(captured).toMatchObject({ success: true });
      if (!captured.success) throw new Error('Expected capture to succeed');
      expect(captured.requestId).not.toBe('orphan-no-key');
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-no-key')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
    });
  });

  it('recovers orphaned pending requests before skipIfRunning can block a new webhook', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'skip-running-recovery';
    const stub = await configuredTrigger(namespace, triggerId, { skipIfRunning: true });
    await seedRequest(stub, { id: 'orphan-skip', enqueuePending: 1 });

    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('queue unavailable'));
    try {
      await expect(stub.captureRequest(webhookRequest)).resolves.toMatchObject({ success: true });
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-skip')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
    });
  });

  it('recovers orphaned pending requests before a scheduled in-flight check', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'scheduled-recovery';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    const now = Math.floor(Date.now() / 1000);
    for (let index = 0; index < MAX_INFLIGHT_REQUESTS - 1; index++) {
      await seedRequest(stub, {
        id: `scheduled-inflight-${index}`,
        processStatus: 'inprogress',
        createdAt: now,
      });
    }
    await seedRequest(stub, {
      id: 'orphan-scheduled',
      enqueuePending: 1,
      triggerSource: 'scheduled',
      createdAt: now,
    });

    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('queue unavailable'));
    let requestId: string | undefined;
    try {
      const result = await stub.invokeScheduled();
      expect(result).toMatchObject({ success: true });
      if (!result.success) throw new Error('Expected scheduled capture to succeed');
      requestId = result.requestId;
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-scheduled')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
      error_message: 'Queue enqueue failed',
    });
    expect(await readRow(stub, requestId ?? '')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
  });

  it('keeps legacy rows with null enqueue_pending deduplicated without re-enqueueing', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'legacy-null';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, {
      id: 'legacy-null',
      enqueuePending: null,
      idempotencyKey: 'legacy-null-key',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      const result = await stub.captureRequest({
        ...webhookRequest,
        headers: { 'idempotency-key': 'legacy-null-key' },
      });
      expect(result).toEqual({ success: true, requestId: 'legacy-null', deduplicated: true });
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'legacy-null')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: null,
    });
  });

  it('recovers orphaned pending webhooks via alarm without touching scheduling state', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'webhook-alarm-recovery';
    const stub = await configuredTrigger(namespace, triggerId);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
    await seedRequest(stub, { id: 'orphan-alarm', enqueuePending: 1 });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(
        { namespace, triggerId, requestId: 'orphan-alarm' },
        { contentType: 'json' }
      );
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-alarm')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
    const config = await stub.getConfig();
    expect(config?.lastScheduledAt).toBeNull();
    expect(config?.nextScheduledAt).toBeNull();
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await state.storage.get('alarmRetry')).toBeUndefined();
    });
  });

  it('arms a recovery alarm when a restarted webhook trigger has orphaned pending enqueues', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'webhook-restart-alarm';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'orphan-restart', enqueuePending: 1 });

    await evictDurableObject(stub);
    // Waking the evicted object runs the constructor, which must arm recovery from durable state.
    await stub.getConfig();
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(
        { namespace, triggerId, requestId: 'orphan-restart' },
        { contentType: 'json' }
      );
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-restart')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
  });

  it('re-checks idempotency after recovering orphaned enqueues', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'idempotency-after-recovery';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'orphan-race', enqueuePending: 1 });

    const { first, second } = await runInDurableObject(stub, async instance => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let calls = 0;
      const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {
        if (calls++ === 0) {
          started.resolve();
          await gate.promise;
        }
      });
      try {
        const firstPromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'recovery-race-key' },
        });
        await started.promise;
        const secondPromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'recovery-race-key' },
        });
        // Let the concurrent request finish inserting before recovery resumes.
        const secondResult = await secondPromise;
        gate.resolve();
        const firstResult = await firstPromise;
        return { first: firstResult, second: secondResult };
      } finally {
        sendSpy.mockRestore();
      }
    });

    expect(first).toMatchObject({ success: true, deduplicated: true });
    expect(second).toMatchObject({ success: true });
    if (!first.success || !second.success) throw new Error('Expected both captures to succeed');
    expect(first.requestId).toBe(second.requestId);
    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(requests)
        .where(eq(requests.idempotency_key, 'recovery-race-key'))
        .all()
    );
    expect(rows).toHaveLength(1);
  });

  it('rejects a capture when the trigger is deactivated while orphan recovery awaits', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'deactivated-during-recovery';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'orphan-deactivate', enqueuePending: 1 });

    const result = await runInDurableObject(stub, async instance => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const sendSpy = vi
        .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
        .mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
        });
      try {
        const capturePromise = instance.captureRequest(webhookRequest);
        await started.promise;
        await instance.updateConfig({ isActive: false });
        gate.resolve();
        return await capturePromise;
      } finally {
        sendSpy.mockRestore();
      }
    });

    expect(result).toEqual({ success: false, error: 'Trigger not configured or inactive' });
    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).all()
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe('orphan-deactivate');
  });

  it('does not overwrite a request claimed while an orphaned enqueue was in flight', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'orphan-claimed-race';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, {
      id: 'orphan-claimed',
      enqueuePending: 1,
      idempotencyKey: 'orphan-claimed-key',
    });

    const result = await runInDurableObject(stub, async instance => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const sendSpy = vi
        .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
        .mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
          throw new Error('queue unavailable');
        });
      try {
        const duplicatePromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'orphan-claimed-key' },
        });
        await started.promise;
        await instance.updateRequest('orphan-claimed', { process_status: 'inprogress' });
        gate.resolve();
        return await duplicatePromise;
      } finally {
        sendSpy.mockRestore();
      }
    });

    expect(result).toEqual({ success: true, requestId: 'orphan-claimed', deduplicated: true });
    expect(await readRow(stub, 'orphan-claimed')).toMatchObject({
      process_status: 'inprogress',
      enqueue_pending: 0,
      error_message: null,
      completed_at: null,
    });
  });

  it('does not create a duplicate scheduled request when an alarm recovers its pending enqueue', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'scheduled-alarm-recovery-no-duplicate';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    await seedRequest(stub, {
      id: 'orphan-scheduled-current',
      enqueuePending: 1,
      triggerSource: 'scheduled',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(
        { namespace, triggerId, requestId: 'orphan-scheduled-current' },
        { contentType: 'json' }
      );
    } finally {
      sendSpy.mockRestore();
    }

    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).all()
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'orphan-scheduled-current',
      process_status: 'captured',
      enqueue_pending: 0,
    });
    const config = await stub.getConfig();
    expect(config?.lastScheduledAt).toEqual(expect.any(String));
    expect(config?.nextScheduledAt).toEqual(expect.any(String));
  });

  it('does not mutate scheduling state when scheduled capture reports NOT_FOUND during an alarm', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'alarm-capture-not-found';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    const before = await stub.getConfig();
    const beforeAlarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );

    await runInDurableObject(stub, async instance => {
      const spy = vi
        .spyOn(
          instance as unknown as {
            captureScheduledRequest: () => Promise<{ success: false; error: 'NOT_FOUND' }>;
          },
          'captureScheduledRequest'
        )
        .mockResolvedValue({ success: false, error: 'NOT_FOUND' });
      try {
        await instance.alarm();
      } finally {
        spy.mockRestore();
      }
    });

    expect((await stub.listRequests()).requests).toHaveLength(0);
    const after = await stub.getConfig();
    expect(after?.lastScheduledAt).toBe(before?.lastScheduledAt);
    expect(after?.nextScheduledAt).toBe(before?.nextScheduledAt);
    const afterAlarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(afterAlarm).toBe(beforeAlarm);
  });

  it('keeps a request enqueued when confirming its enqueue_pending flag fails', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'confirm-write-failure';
    const stub = await configuredTrigger(namespace, triggerId);

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    let captured: Awaited<ReturnType<TriggerDO['captureRequest']>> | undefined;
    try {
      captured = await runInDurableObject(stub, async instance => {
        const db = (instance as unknown as { db: { update: (...args: unknown[]) => unknown } }).db;
        const updateSpy = vi.spyOn(db, 'update').mockImplementation(() => {
          throw new Error('sqlite busy');
        });
        try {
          return await instance.captureRequest(webhookRequest);
        } finally {
          updateSpy.mockRestore();
        }
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      sendSpy.mockRestore();
    }

    expect(captured).toMatchObject({ success: true });
    if (!captured?.success) throw new Error('Expected capture to succeed');
    expect(await readRow(stub, captured.requestId)).toMatchObject({
      process_status: 'captured',
      error_message: null,
    });
  });

  it('returns a queue failure when the request fails while its duplicate enqueue is in flight', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'orphan-failed-race';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, {
      id: 'orphan-becomes-failed',
      enqueuePending: 1,
      idempotencyKey: 'orphan-failed-key',
    });

    const result = await runInDurableObject(stub, async instance => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const sendSpy = vi
        .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
        .mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
          throw new Error('queue unavailable');
        });
      try {
        const duplicatePromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'orphan-failed-key' },
        });
        await started.promise;
        await instance.updateRequest('orphan-becomes-failed', { process_status: 'failed' });
        gate.resolve();
        return await duplicatePromise;
      } finally {
        sendSpy.mockRestore();
      }
    });

    expect(result).toEqual({ success: false, error: 'Failed to queue request for processing' });
    expect(await readRow(stub, 'orphan-becomes-failed')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
    });
  });

  it('arms orphan recovery when a webhook trigger is reactivated', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'webhook-reactivate-orphan';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'orphan-reactivated', enqueuePending: 1 });
    await stub.updateConfig({ isActive: false });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      await stub.updateConfig({ isActive: true });
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(
        { namespace, triggerId, requestId: 'orphan-reactivated' },
        { contentType: 'json' }
      );
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-reactivated')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
  });

  it('captures the next scheduled occurrence when an older completed row is still pending enqueue', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'scheduled-stale-orphan';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    const completedTimestamp = '2026-01-01T00:00:00.000Z';
    await seedRequest(stub, {
      id: 'orphan-scheduled-completed',
      enqueuePending: 1,
      triggerSource: 'scheduled',
      timestamp: completedTimestamp,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(triggerConfig)
        .set({ last_scheduled_at: completedTimestamp })
        .where(eq(triggerConfig.trigger_id, triggerId))
        .run();
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect(sendSpy).toHaveBeenCalledTimes(2);
    } finally {
      sendSpy.mockRestore();
    }

    expect(await readRow(stub, 'orphan-scheduled-completed')).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
    });
    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).all()
    );
    const scheduledRows = rows.filter(row => row.trigger_source === 'scheduled');
    expect(scheduledRows).toHaveLength(2);
    const next = scheduledRows.find(row => row.id !== 'orphan-scheduled-completed');
    expect(next).toBeDefined();
    expect(next?.method).toBe('SCHEDULED');
    expect(next).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
      trigger_source: 'scheduled',
    });
    expect((await stub.getConfig())?.lastScheduledAt).toBe(next?.timestamp);
    expect((await stub.getConfig())?.lastScheduledAt).not.toBe(completedTimestamp);
  });

  it('recovers a pending manual scheduled invocation without skipping the next alarm occurrence', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'scheduled-manual-pending';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    let manualRequestId = '';
    try {
      const captured = await runInDurableObject(stub, async instance => {
        const db = (instance as unknown as { db: { update: (...args: unknown[]) => unknown } }).db;
        const updateSpy = vi.spyOn(db, 'update').mockImplementation(() => {
          throw new Error('sqlite busy');
        });
        try {
          return await instance.invokeScheduled();
        } finally {
          updateSpy.mockRestore();
        }
      });
      expect(captured).toMatchObject({ success: true });
      if (!captured.success) throw new Error('Expected manual invocation to succeed');
      manualRequestId = captured.requestId;
      expect(await readRow(stub, manualRequestId)).toMatchObject({
        process_status: 'captured',
        enqueue_pending: 1,
        manual_invocation: 1,
        trigger_source: 'scheduled',
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);

      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect(sendSpy).toHaveBeenCalledTimes(3);
    } finally {
      sendSpy.mockRestore();
    }

    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).all()
    );
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === manualRequestId)).toMatchObject({
      process_status: 'captured',
      enqueue_pending: 0,
      manual_invocation: 1,
    });
    const alarmRow = rows.find(row => row.id !== manualRequestId);
    expect(alarmRow).toMatchObject({
      method: 'SCHEDULED',
      trigger_source: 'scheduled',
      process_status: 'captured',
      enqueue_pending: 0,
      manual_invocation: null,
    });
    expect((await stub.getConfig())?.lastScheduledAt).toBe(alarmRow?.timestamp);
  });

  it('does not leave manual invocation markers in Durable Object storage after a manual request is claimed', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'scheduled-manual-claim';
    const stub = await configuredTrigger(namespace, triggerId, {
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    try {
      const captured = await runInDurableObject(stub, async instance => {
        const db = (instance as unknown as { db: { update: (...args: unknown[]) => unknown } }).db;
        const updateSpy = vi.spyOn(db, 'update').mockImplementation(() => {
          throw new Error('sqlite busy');
        });
        try {
          return await instance.invokeScheduled();
        } finally {
          updateSpy.mockRestore();
        }
      });
      expect(captured).toMatchObject({ success: true });
      if (!captured.success) throw new Error('Expected manual invocation to succeed');
      expect(await readRow(stub, captured.requestId)).toMatchObject({
        process_status: 'captured',
        enqueue_pending: 1,
        manual_invocation: 1,
      });

      await runInDurableObject(stub, async instance => {
        const claim = await instance.claimDispatch(captured.requestId, {
          cloudAgentSessionId: 'manual-session',
          capabilityHash: 'manual-capability-hash',
          capabilityExpiresAt: Date.now() + 60_000,
          startedAt: new Date().toISOString(),
        });
        expect(claim).toEqual({ outcome: 'claimed' });
      });
      expect(await readRow(stub, captured.requestId)).toMatchObject({
        process_status: 'inprogress',
        enqueue_pending: 0,
        manual_invocation: 1,
      });
    } finally {
      sendSpy.mockRestore();
    }

    await runInDurableObject(stub, async (_instance, state) => {
      const staleMarkers = await state.storage.list({ prefix: 'manualScheduledRequest:' });
      expect(staleMarkers.size).toBe(0);
    });
  });

  it('batches multiple orphaned pending webhook enqueues into one sendBatch call', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-success';
    const stub = await configuredTrigger(namespace, triggerId);
    const ids = ['batch-orphan-1', 'batch-orphan-2', 'batch-orphan-3', 'batch-orphan-4'];
    for (const id of ids) {
      await seedRequest(stub, { id, enqueuePending: 1 });
    }

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch')
      .mockImplementation(async () => {});
    let selectCalls = 0;
    let updateCalls = 0;
    try {
      await runInDurableObject(stub, async instance => {
        const db = (
          instance as unknown as {
            db: {
              select: (...args: unknown[]) => unknown;
              update: (...args: unknown[]) => unknown;
            };
          }
        ).db;
        const selectSpy = vi.spyOn(db, 'select');
        const updateSpy = vi.spyOn(db, 'update');
        try {
          await instance.alarm();
        } finally {
          selectCalls = selectSpy.mock.calls.length;
          updateCalls = updateSpy.mock.calls.length;
          selectSpy.mockRestore();
          updateSpy.mockRestore();
        }
      });

      expect(sendBatchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
      const messages = sendBatchSpy.mock.calls[0]?.[0] as Array<{
        body: { requestId: string };
        contentType: string;
      }>;
      expect(messages).toHaveLength(ids.length);
      expect(messages.map(message => message.body.requestId).sort()).toEqual(ids);
      expect(messages.every(message => message.contentType === 'json')).toBe(true);
      // One revalidation SELECT, one confirmation UPDATE, and zero per-row statements.
      expect(selectCalls).toBeLessThanOrEqual(4);
      expect(updateCalls).toBe(1);
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }

    for (const id of ids) {
      expect(await readRow(stub, id)).toMatchObject({
        process_status: 'captured',
        enqueue_pending: 0,
      });
    }
  });

  it('marks failed batch rows per source without overwriting concurrently claimed rows', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-failure';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, {
      id: 'batch-fail-webhook',
      enqueuePending: 1,
      idempotencyKey: 'batch-fail-webhook-key',
    });
    await seedRequest(stub, {
      id: 'batch-fail-scheduled',
      enqueuePending: 1,
      triggerSource: 'scheduled',
    });
    await seedRequest(stub, {
      id: 'batch-fail-claimed',
      enqueuePending: 1,
      idempotencyKey: 'batch-fail-claimed-key',
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch');
    try {
      const outcomes = await runInDurableObject(stub, async instance => {
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        sendBatchSpy.mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
          throw new Error('queue unavailable');
        });
        const alarmPromise = instance.alarm();
        await started.promise;
        const claimedDuplicatePromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'batch-fail-claimed-key' },
        });
        const failedDuplicatePromise = instance.captureRequest({
          ...webhookRequest,
          headers: { 'idempotency-key': 'batch-fail-webhook-key' },
        });
        await instance.updateRequest('batch-fail-claimed', { process_status: 'inprogress' });
        gate.resolve();
        await alarmPromise;
        return {
          claimed: await claimedDuplicatePromise,
          failed: await failedDuplicatePromise,
        };
      });

      expect(outcomes.claimed).toEqual({
        success: true,
        requestId: 'batch-fail-claimed',
        deduplicated: true,
      });
      expect(outcomes.failed).toEqual({
        success: false,
        error: 'Failed to queue request for processing',
      });
      expect(sendBatchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }

    expect(await readRow(stub, 'batch-fail-webhook')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
      error_message: 'Queue enqueue failed: queue unavailable',
    });
    expect(await readRow(stub, 'batch-fail-scheduled')).toMatchObject({
      process_status: 'failed',
      enqueue_pending: 0,
      error_message: 'Queue enqueue failed',
    });
    expect(await readRow(stub, 'batch-fail-claimed')).toMatchObject({
      process_status: 'inprogress',
      enqueue_pending: 0,
      error_message: null,
      completed_at: null,
    });
  });

  it('recovers more than 90 orphaned rows in bounded sendBatch chunks', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-chunking';
    const stub = await configuredTrigger(namespace, triggerId);
    const totalRows = ENQUEUE_RECOVERY_BATCH_SIZE + 5;
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      for (let index = 0; index < totalRows; index++) {
        db.insert(requests)
          .values({
            id: `chunk-orphan-${String(index).padStart(3, '0')}`,
            timestamp: '2026-01-01T00:00:00.000Z',
            method: 'POST',
            path: '/webhook',
            headers: '{}',
            body: '{}',
            process_status: 'captured',
            enqueue_pending: 1,
            trigger_source: 'webhook',
          })
          .run();
      }
    });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch')
      .mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      expect(ENQUEUE_RECOVERY_BATCH_SIZE).toBe(90);
      expect(sendBatchSpy).toHaveBeenCalledTimes(2);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(sendBatchSpy.mock.calls.map(call => (call[0] as unknown[]).length)).toEqual([90, 5]);
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }

    const rows = await runInDurableObject(stub, async (_instance, state) =>
      drizzle(state.storage).select().from(requests).all()
    );
    expect(rows).toHaveLength(totalRows);
    expect(rows.every(row => row.process_status === 'captured' && row.enqueue_pending === 0)).toBe(
      true
    );
  });

  it('keeps a recovered batch enqueued when confirming enqueue_pending fails', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-confirm-write-failure';
    const stub = await configuredTrigger(namespace, triggerId);
    const ids = ['batch-confirm-1', 'batch-confirm-2'];
    for (const id of ids) {
      await seedRequest(stub, { id, enqueuePending: 1 });
    }

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch')
      .mockImplementation(async () => {});
    try {
      await runInDurableObject(stub, async instance => {
        const db = (instance as unknown as { db: { update: (...args: unknown[]) => unknown } }).db;
        const updateSpy = vi.spyOn(db, 'update').mockImplementation(() => {
          throw new Error('sqlite busy');
        });
        try {
          await instance.alarm();
        } finally {
          updateSpy.mockRestore();
        }
      });
      expect(sendBatchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }

    for (const id of ids) {
      expect(await readRow(stub, id)).toMatchObject({
        process_status: 'captured',
        enqueue_pending: 1,
        error_message: null,
      });
    }
  });

  it('exits batch recovery without writes when the trigger is deleted while sendBatch is in flight', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-delete-in-flight';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'batch-delete-1', enqueuePending: 1 });
    await seedRequest(stub, { id: 'batch-delete-2', enqueuePending: 1 });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch');
    try {
      const deleted = await runInDurableObject(stub, async instance => {
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        sendBatchSpy.mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
        });
        const alarmPromise = instance.alarm();
        await started.promise;
        const result = await instance.deleteTrigger();
        const db = (
          instance as unknown as {
            db: {
              select: (...args: unknown[]) => unknown;
              update: (...args: unknown[]) => unknown;
            };
          }
        ).db;
        const selectSpy = vi.spyOn(db, 'select');
        const updateSpy = vi.spyOn(db, 'update');
        try {
          gate.resolve();
          await expect(alarmPromise).resolves.toBeUndefined();
          expect(selectSpy).not.toHaveBeenCalled();
          expect(updateSpy).not.toHaveBeenCalled();
        } finally {
          selectSpy.mockRestore();
          updateSpy.mockRestore();
        }
        return result;
      });
      expect(deleted).toEqual({ success: true });
      expect(sendBatchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }
  });

  it('skips failure updates when sendBatch rejects after the trigger was deleted', async () => {
    const namespace = 'user/enqueue-orphan';
    const triggerId = 'batch-delete-in-flight-reject';
    const stub = await configuredTrigger(namespace, triggerId);
    await seedRequest(stub, { id: 'batch-delete-reject-1', enqueuePending: 1 });
    await seedRequest(stub, { id: 'batch-delete-reject-2', enqueuePending: 1 });

    const sendSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send').mockImplementation(async () => {});
    const sendBatchSpy = vi.spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'sendBatch');
    try {
      const deleted = await runInDurableObject(stub, async instance => {
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        sendBatchSpy.mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
          throw new Error('queue unavailable');
        });
        const alarmPromise = instance.alarm();
        await started.promise;
        const result = await instance.deleteTrigger();
        const db = (
          instance as unknown as {
            db: {
              select: (...args: unknown[]) => unknown;
              update: (...args: unknown[]) => unknown;
            };
          }
        ).db;
        const selectSpy = vi.spyOn(db, 'select');
        const updateSpy = vi.spyOn(db, 'update');
        try {
          gate.resolve();
          await expect(alarmPromise).resolves.toBeUndefined();
          expect(selectSpy).not.toHaveBeenCalled();
          expect(updateSpy).not.toHaveBeenCalled();
        } finally {
          selectSpy.mockRestore();
          updateSpy.mockRestore();
        }
        return result;
      });
      expect(deleted).toEqual({ success: true });
      expect(sendBatchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      sendBatchSpy.mockRestore();
    }
  });
});

describe('scheduled trigger alarm state', () => {
  async function configuredScheduledTrigger(triggerId: string) {
    const namespace = 'user/scheduled-alarm';
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
    await stub.configure(namespace, triggerId, {
      promptTemplate: 'Process {{body}}',
      activationMode: 'scheduled',
      cronExpression: '* * * * *',
    });
    return stub;
  }

  async function seedStoredSchedule(
    stub: DurableObjectStub<TriggerDO>,
    values: { cronExpression?: string; nextScheduledAt?: string | null }
  ) {
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(triggerConfig)
        .set({
          ...(values.cronExpression !== undefined
            ? { cron_expression: values.cronExpression }
            : {}),
          ...(values.nextScheduledAt !== undefined
            ? { next_scheduled_at: values.nextScheduledAt }
            : {}),
        })
        .run();
    });
  }

  async function readStoredSchedule(stub: DurableObjectStub<TriggerDO>) {
    return runInDurableObject(stub, async (_instance, state) => ({
      nextScheduledAt: drizzle(state.storage)
        .select({ nextScheduledAt: triggerConfig.next_scheduled_at })
        .from(triggerConfig)
        .get()?.nextScheduledAt,
      alarm: await state.storage.getAlarm(),
      alarmRetry: await state.storage.get('alarmRetry'),
    }));
  }

  it('clears next_scheduled_at, the alarm, and alarmRetry when deactivating a scheduled trigger', async () => {
    const stub = await configuredScheduledTrigger('deactivate-clears-schedule');
    const initial = await readStoredSchedule(stub);
    expect(initial.nextScheduledAt).toEqual(expect.any(String));
    expect(initial.alarm).toEqual(expect.any(Number));

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('alarmRetry', true);
    });

    await expect(stub.updateConfig({ isActive: false })).resolves.toMatchObject({ success: true });

    const after = await readStoredSchedule(stub);
    expect(after.nextScheduledAt).toBeNull();
    expect(after.alarm).toBeNull();
    expect(after.alarmRetry).toBeUndefined();
    expect((await stub.getConfig())?.nextScheduledAt).toBeNull();
  });

  it('clears a stale next_scheduled_at when rescheduling enters the retry path', async () => {
    const stub = await configuredScheduledTrigger('reschedule-retry');
    await seedStoredSchedule(stub, {
      cronExpression: 'invalid-cron',
      nextScheduledAt: '2099-01-01T00:00:00.000Z',
    });

    await expect(stub.updateConfig({ cronTimezone: 'America/New_York' })).resolves.toMatchObject({
      success: true,
    });

    const after = await readStoredSchedule(stub);
    expect(after.nextScheduledAt).toBeNull();
    expect(after.alarm).toBeGreaterThan(Date.now());
    expect(after.alarmRetry).toBe(true);
    expect((await stub.getConfig())?.nextScheduledAt).toBeNull();
  });

  it('clears persisted next_scheduled_at before alarm teardown during reschedule', async () => {
    const stub = await configuredScheduledTrigger('reschedule-teardown');
    await seedStoredSchedule(stub, { nextScheduledAt: '2099-01-01T00:00:00.000Z' });

    const observedAtTeardown = await runInDurableObject(stub, async (instance, state) => {
      const ctx = (instance as unknown as { ctx: DurableObjectState }).ctx;
      const storage = ctx.storage;
      const deleteAlarmTarget = Object.prototype.hasOwnProperty.call(storage, 'deleteAlarm')
        ? storage
        : Object.getPrototypeOf(storage);
      const originalDeleteAlarm = deleteAlarmTarget.deleteAlarm;
      let observed: string | null | undefined;
      const deleteAlarmSpy = vi
        .spyOn(deleteAlarmTarget, 'deleteAlarm')
        .mockImplementation(function (this: DurableObjectStorage) {
          observed = drizzle(state.storage)
            .select({ nextScheduledAt: triggerConfig.next_scheduled_at })
            .from(triggerConfig)
            .get()?.nextScheduledAt;
          return originalDeleteAlarm.call(this);
        });
      try {
        await instance.updateConfig({ cronTimezone: 'America/New_York' });
      } finally {
        deleteAlarmSpy.mockRestore();
      }
      return observed;
    });

    expect(observedAtTeardown).toBeNull();
    const after = await readStoredSchedule(stub);
    expect(after.alarm).toBeGreaterThan(Date.now());
    expect(after.alarmRetry).toBeUndefined();
    expect((await stub.getConfig())?.nextScheduledAt).toEqual(expect.any(String));
  });

  it('clears a stale next_scheduled_at when a retry alarm cannot compute a cron occurrence', async () => {
    const stub = await configuredScheduledTrigger('retry-alarm-clears-schedule');
    await seedStoredSchedule(stub, {
      cronExpression: 'invalid-cron',
      nextScheduledAt: '2099-01-01T00:00:00.000Z',
    });

    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('alarmRetry', true);
      await instance.alarm();
    });

    const after = await readStoredSchedule(stub);
    expect(after.nextScheduledAt).toBeNull();
    expect(after.alarm).toBeGreaterThan(Date.now());
    expect(after.alarmRetry).toBe(true);
    expect((await stub.getConfig())?.nextScheduledAt).toBeNull();
  });

  it('does not restore a cleared schedule when an in-flight alarm resumes after deactivation', async () => {
    const stub = await configuredScheduledTrigger('deactivate-during-alarm');
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
    try {
      await runInDurableObject(stub, async instance => {
        const alarmPromise = instance.alarm();
        await started.promise;
        await instance.updateConfig({ isActive: false });
        gate.resolve();
        await alarmPromise;
      });
    } finally {
      gate.resolve();
      sendSpy.mockRestore();
    }

    const after = await readStoredSchedule(stub);
    expect(after.nextScheduledAt).toBeNull();
    expect(after.alarm).toBeNull();
    expect(after.alarmRetry).toBeUndefined();
    const config = await stub.getConfig();
    expect(config?.isActive).toBe(false);
    expect(config?.lastScheduledAt).toBeNull();
  });

  it('keeps a newer reschedule when an in-flight alarm resumes with the old cron', async () => {
    const stub = await configuredScheduledTrigger('reschedule-during-alarm');
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const sendSpy = vi
      .spyOn(env.WEBHOOK_DELIVERY_QUEUE, 'send')
      .mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
    try {
      const rescheduled = await runInDurableObject(stub, async (instance, state) => {
        const alarmPromise = instance.alarm();
        await started.promise;
        await instance.updateConfig({ cronExpression: '0 4 * * *' });
        const schedule = {
          nextScheduledAt: drizzle(state.storage)
            .select({ nextScheduledAt: triggerConfig.next_scheduled_at })
            .from(triggerConfig)
            .get()?.nextScheduledAt,
          alarm: await state.storage.getAlarm(),
        };
        gate.resolve();
        await alarmPromise;
        return schedule;
      });

      if (!rescheduled.nextScheduledAt) throw new Error('Expected a rescheduled occurrence');
      const rescheduledTime = new Date(rescheduled.nextScheduledAt);
      expect(rescheduledTime.getUTCHours()).toBe(4);
      expect(rescheduledTime.getUTCMinutes()).toBe(0);
      const after = await readStoredSchedule(stub);
      expect(after).toEqual(rescheduled);
      expect((await stub.getConfig())?.lastScheduledAt).toBeNull();
    } finally {
      gate.resolve();
      sendSpy.mockRestore();
    }
  });
});
