import { describe, expect, it } from 'vitest';
import {
  ACTIVE_WEBHOOK_PROCESS_STATUSES,
  buildTriggerConfigFromRow,
  createTriggerConfigInputSchema,
  createTriggerConfigUpdateInputSchema,
  DEDUPLICATING_WEBHOOK_PROCESS_STATUSES,
  isActiveWebhookProcessStatus,
  TERMINAL_WEBHOOK_PROCESS_STATUSES,
  TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH,
  TRIGGER_ACTIVATION_MODES,
  triggerActivationModeSchema,
  WEBHOOK_PROCESS_STATUSES,
  webhookProcessStatusSchema,
  WEBHOOK_TRIGGER_TARGETS,
  webhookTriggerTargetSchema,
  triggerConfigErrors,
  triggerConfigResponseSchema,
  triggerConfigSchema,
  validateCronExpression,
  validateTriggerCreateCron,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  validateTriggerUpdateCrossFields,
  WEBHOOK_SECRET_LENGTH_MESSAGE,
  webhookTriggerVariantSchema,
  writableSandboxAllocationSchema,
  sanitizeTriggerConfigForResponse,
  type CanonicalWebhookTriggerRow,
  type CronFactory,
} from './webhook-trigger-target';

const START = new Date('2026-01-01T00:00:00.000Z');

/**
 * Deterministic cron factory whose interval depends on the timezone passed in,
 * so tests can observe which timezone a validator actually uses.
 */
function intervalFactory(intervalByTimezone: Record<string, number> = {}): CronFactory {
  return (expression, options) => {
    if (!expression.trim() || expression === 'invalid') {
      throw new Error('Invalid cron expression');
    }
    const interval =
      options?.timezone === undefined ? 60_000 : (intervalByTimezone[options.timezone] ?? 60_000);
    return {
      nextRun(after?: Date) {
        const base = after ?? START;
        return new Date(base.getTime() + interval);
      },
    };
  };
}

const cloudAgentInput = {
  githubRepo: 'owner/repo',
  mode: 'code',
  model: 'openai/gpt-4.1',
  promptTemplate: 'Process {{body}}',
};

describe('trigger configuration schemas', () => {
  const createSchema = createTriggerConfigInputSchema(intervalFactory());
  const updateSchema = createTriggerConfigUpdateInputSchema(intervalFactory());

  it('applies defaults and trims the prompt template on create', () => {
    const parsed = createSchema.parse({ ...cloudAgentInput, promptTemplate: '  Run task  ' });
    expect(parsed.targetType).toBe('cloud_agent');
    expect(parsed.activationMode).toBe('webhook');
    expect(parsed.cronTimezone).toBe('UTC');
    expect(parsed.promptTemplate).toBe('Run task');
  });

  it('enforces prompt template and variant bounds consistently', () => {
    expect(
      createSchema.safeParse({
        ...cloudAgentInput,
        promptTemplate: 'a'.repeat(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      updateSchema.safeParse({
        promptTemplate: 'a'.repeat(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(webhookTriggerVariantSchema.safeParse('a'.repeat(50)).success).toBe(true);
    expect(webhookTriggerVariantSchema.safeParse('a'.repeat(51)).success).toBe(false);
    expect(webhookTriggerVariantSchema.safeParse('').success).toBe(false);
  });

  it('keeps retired Vercel allocations readable but rejects them on write', () => {
    expect(writableSandboxAllocationSchema.safeParse('isolated-standard').success).toBe(true);
    expect(writableSandboxAllocationSchema.safeParse('vercel-small').success).toBe(false);
    expect(writableSandboxAllocationSchema.safeParse('vercel-large').success).toBe(false);
    expect(
      createSchema.safeParse({ ...cloudAgentInput, sandboxAllocation: 'vercel-small' }).success
    ).toBe(false);
    expect(updateSchema.safeParse({ sandboxAllocation: 'vercel-large' }).success).toBe(false);
  });

  it('requires a strong webhook secret at the secret path on create and update', () => {
    const createWeak = createSchema.safeParse({
      ...cloudAgentInput,
      webhookAuth: { header: 'x-secret', secret: ` ${'a'.repeat(15)} ` },
    });
    expect(createWeak.success).toBe(false);
    expect(createWeak.error?.issues[0]?.path).toEqual(['webhookAuth', 'secret']);
    expect(createWeak.error?.issues[0]?.message).toBe(WEBHOOK_SECRET_LENGTH_MESSAGE);

    const updateWeak = updateSchema.safeParse({ webhookAuth: { secret: 'short' } });
    expect(updateWeak.success).toBe(false);
    expect(
      updateWeak.error?.issues.some(
        issue =>
          issue.path.join('.') === 'webhookAuth.secret' &&
          issue.message === WEBHOOK_SECRET_LENGTH_MESSAGE
      )
    ).toBe(true);
    expect(updateSchema.safeParse({ webhookAuth: { header: 'x-other' } }).success).toBe(true);
    expect(updateSchema.safeParse({ webhookAuth: { header: null, secret: null } }).success).toBe(
      true
    );
  });

  it('pairs registry fences and accepts internal conditional clears', () => {
    expect(
      createSchema.safeParse({
        ...cloudAgentInput,
        registryRowId: 'row-1',
        registryCreatedAtMs: 1_000,
      }).success
    ).toBe(true);
    expect(createSchema.safeParse({ ...cloudAgentInput, registryRowId: 'row-1' }).success).toBe(
      false
    );
    expect(
      updateSchema.safeParse({ clearProfileId: '00000000-0000-4000-8000-000000000001' }).success
    ).toBe(true);
  });

  it('validates update cron syntax but defers the interval check to cross-field validation', () => {
    expect(updateSchema.safeParse({ cronExpression: 'invalid' }).success).toBe(false);
    expect(updateSchema.safeParse({ cronTimezone: 'Not/AZone' }).success).toBe(false);
    expect(updateSchema.safeParse({ cronExpression: '* * * * *' }).success).toBe(true);

    const update = { cronExpression: '* * * * *' };
    const fastUtc = validateTriggerUpdateCrossFields(
      update,
      { targetType: 'cloud_agent', activationMode: 'scheduled', cronTimezone: 'UTC' },
      intervalFactory({ UTC: 30_000 })
    );
    expect(fastUtc.map(issue => issue.message)).toEqual([
      'Schedule interval must be at least 1 minute',
    ]);

    const slowStoredTimezone = validateTriggerUpdateCrossFields(
      update,
      {
        targetType: 'cloud_agent',
        activationMode: 'scheduled',
        cronTimezone: 'America/New_York',
      },
      intervalFactory({ UTC: 30_000, 'America/New_York': 60_000 })
    );
    expect(slowStoredTimezone).toEqual([]);
  });
});

describe('trigger configuration response schema', () => {
  const response = {
    triggerId: 'trigger-1',
    namespace: 'user/user-1',
    userId: 'user-1',
    orgId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent',
    githubRepo: null,
    mode: null,
    model: null,
    promptTemplate: 'Run task',
    webhookAuthConfigured: false,
    activationMode: 'webhook',
  };

  it('accepts nullable target fields, legacy allocations, and passthrough fields', () => {
    const parsed = triggerConfigResponseSchema.parse({
      ...response,
      sandboxAllocation: 'vercel-small',
      futureField: 'preserved',
    });
    expect(parsed.githubRepo).toBeNull();
    expect(parsed.mode).toBeNull();
    expect(parsed.model).toBeNull();
    expect(parsed.sandboxAllocation).toBe('vercel-small');
    expect(parsed).toMatchObject({ futureField: 'preserved' });
  });

  it('accepts stored body schemas with patterns outside the write policy', () => {
    const bodySchema = {
      type: 'object',
      properties: { event: { type: 'string', pattern: '^(a+)+$' } },
      required: ['event'],
      additionalProperties: false,
    };
    const parsed = triggerConfigResponseSchema.parse({ ...response, bodySchema });
    expect(parsed.bodySchema).toEqual(bodySchema);
  });

  it('requires the rolling-deploy contract fields', () => {
    const { targetType: _targetType, ...withoutTarget } = response;
    const { activationMode: _activationMode, ...withoutActivation } = response;
    const { webhookAuthConfigured: _configured, ...withoutAuth } = response;
    expect(triggerConfigResponseSchema.safeParse(withoutTarget).success).toBe(false);
    expect(triggerConfigResponseSchema.safeParse(withoutActivation).success).toBe(false);
    expect(triggerConfigResponseSchema.safeParse(withoutAuth).success).toBe(false);
  });

  it('shares the canonical target enum with the trigger config schema', () => {
    expect(triggerConfigSchema.shape.targetType.parse('kiloclaw_chat')).toBe('kiloclaw_chat');
    expect(triggerConfigSchema.shape.utsWorkGrantId.parse(undefined)).toBeUndefined();
  });
});

describe('trigger target and execution validation', () => {
  it('rejects sandbox allocations for KiloClaw Chat targets', () => {
    expect(
      validateTriggerTargetSettings({
        targetType: 'kiloclaw_chat',
        activationMode: 'webhook',
        sandboxAllocation: 'isolated-standard',
      })
    ).toEqual([
      {
        path: ['sandboxAllocation'],
        message: triggerConfigErrors.sandboxAllocationOnlyCloudAgent,
      },
    ]);
  });

  it('validates creator execution rules for create', () => {
    const organizationChat = validateTriggerCreateExecution({
      targetType: 'cloud_agent_chat',
      activationMode: 'webhook',
      hasWebhookAuth: true,
      isOrganization: true,
    });
    expect(organizationChat.map(issue => issue.message)).toContain(
      'Organization triggers for an existing chat must run as their creator.'
    );

    const kiloclawCreator = validateTriggerCreateExecution({
      targetType: 'kiloclaw_chat',
      activationMode: 'webhook',
      executionUserId: 'creator',
      hasWebhookAuth: true,
    });
    expect(kiloclawCreator.map(issue => issue.message)).toContain(
      triggerConfigErrors.executionUserOnlyOrganizationCloudAgent
    );

    expect(
      validateTriggerCreateExecution({
        targetType: 'cloud_agent',
        activationMode: 'webhook',
        executionUserId: 'creator',
        hasWebhookAuth: false,
        isOrganization: true,
      }).map(issue => issue.message)
    ).toContain(triggerConfigErrors.webhookAuthRequiredForCreator);

    expect(
      validateTriggerCreateExecution({
        targetType: 'cloud_agent',
        activationMode: 'scheduled',
        executionUserId: 'creator',
        hasWebhookAuth: false,
        isOrganization: true,
      })
    ).toEqual([]);
  });

  it('validates scheduled create cron inputs with the injected factory', () => {
    const factory = intervalFactory({ UTC: 60_000 });
    expect(
      validateTriggerCreateCron(
        { activationMode: 'scheduled', hasWebhookAuth: false },
        factory
      ).map(issue => issue.message)
    ).toEqual(['cronExpression is required for scheduled triggers']);

    expect(
      validateTriggerCreateCron(
        {
          activationMode: 'scheduled',
          cronExpression: 'invalid',
          hasWebhookAuth: false,
        },
        factory
      ).map(issue => issue.path)
    ).toEqual([['cronExpression']]);

    expect(
      validateTriggerCreateCron(
        {
          activationMode: 'scheduled',
          cronExpression: '* * * * *',
          hasWebhookAuth: true,
        },
        intervalFactory({ UTC: 30_000 })
      ).map(issue => [issue.path, issue.message])
    ).toEqual([
      [['cronExpression'], 'Schedule interval must be at least 1 minute'],
      [['webhookAuth'], 'webhookAuth is not applicable for scheduled triggers'],
    ]);
  });
});

describe('trigger update cross-field validation', () => {
  const creatorConfig = {
    targetType: 'cloud_agent' as const,
    activationMode: 'webhook' as const,
    executionUserId: 'creator',
  };

  it('accepts raw and sanitized webhook auth state for creator updates', () => {
    expect(
      validateTriggerUpdateCrossFields(
        {},
        { ...creatorConfig, webhookAuthConfigured: true },
        intervalFactory()
      )
    ).toEqual([]);
    expect(
      validateTriggerUpdateCrossFields(
        {},
        {
          ...creatorConfig,
          webhookAuthHeader: 'x-secret',
          webhookAuthSecretHash: 'hash',
        },
        intervalFactory()
      )
    ).toEqual([]);
    expect(
      validateTriggerUpdateCrossFields(
        { webhookAuth: { header: 'x-new', secret: 'a'.repeat(16) } },
        { ...creatorConfig, webhookAuthConfigured: false },
        intervalFactory()
      )
    ).toEqual([]);
  });

  it('rejects clearing creator webhook auth', () => {
    const issues = validateTriggerUpdateCrossFields(
      { webhookAuth: { header: null, secret: null } },
      { ...creatorConfig, webhookAuthConfigured: true },
      intervalFactory()
    );
    expect(issues).toEqual([
      { path: ['webhookAuth'], message: triggerConfigErrors.webhookAuthRequiredForCreator },
    ]);
  });

  it('allows clearing the matching creator execution identity without webhook auth', () => {
    expect(
      validateTriggerUpdateCrossFields(
        { clearExecutionUserId: 'creator' },
        { ...creatorConfig, webhookAuthConfigured: false },
        intervalFactory()
      )
    ).toEqual([]);
    expect(
      validateTriggerUpdateCrossFields(
        { clearExecutionUserId: 'another-user' },
        { ...creatorConfig, webhookAuthConfigured: false },
        intervalFactory()
      )
    ).toEqual([
      { path: ['webhookAuth'], message: triggerConfigErrors.webhookAuthRequiredForCreator },
    ]);
    const updateSchema = createTriggerConfigUpdateInputSchema(intervalFactory());
    expect(updateSchema.safeParse({ clearExecutionUserId: 'creator' }).success).toBe(true);
    expect(updateSchema.safeParse({ clearExecutionUserId: '' }).success).toBe(false);
  });

  it('reports an invalid stored timezone for cron-only updates', () => {
    const issues = validateTriggerUpdateCrossFields(
      { cronExpression: '* * * * *' },
      {
        targetType: 'cloud_agent',
        activationMode: 'scheduled',
        cronExpression: '*/5 * * * *',
        cronTimezone: 'Not/AZone',
      },
      intervalFactory()
    );
    expect(issues).toEqual([{ path: ['cronTimezone'], message: 'Invalid timezone' }]);
  });

  it('validates cron expression syntax with the injected factory', () => {
    expect(validateCronExpression('invalid', intervalFactory()).valid).toBe(false);
    expect(validateCronExpression('* * * * *', intervalFactory()).valid).toBe(true);
  });
});

describe('webhook process status contract', () => {
  it('defines the stored process statuses and derived subsets', () => {
    expect(WEBHOOK_PROCESS_STATUSES).toEqual(['captured', 'inprogress', 'success', 'failed']);
    expect(ACTIVE_WEBHOOK_PROCESS_STATUSES).toEqual(['captured', 'inprogress']);
    expect(TERMINAL_WEBHOOK_PROCESS_STATUSES).toEqual(['success', 'failed']);
    expect(DEDUPLICATING_WEBHOOK_PROCESS_STATUSES).toEqual(['captured', 'inprogress', 'success']);
  });

  it('validates statuses with the shared schema and active predicate', () => {
    for (const status of WEBHOOK_PROCESS_STATUSES) {
      expect(webhookProcessStatusSchema.parse(status)).toBe(status);
    }
    expect(webhookProcessStatusSchema.safeParse('unknown').success).toBe(false);
    expect(WEBHOOK_PROCESS_STATUSES.filter(isActiveWebhookProcessStatus)).toEqual([
      ...ACTIVE_WEBHOOK_PROCESS_STATUSES,
    ]);
    expect(isActiveWebhookProcessStatus(null)).toBe(false);
  });
});

describe('canonical trigger row projection', () => {
  const row: CanonicalWebhookTriggerRow = {
    trigger_id: 'trigger-1',
    user_id: 'user-1',
    organization_id: null,
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    activation_mode: 'scheduled',
    cron_expression: '0 * * * *',
    cron_timezone: 'Europe/Berlin',
    github_repo: 'owner/repo',
    is_active: true,
    profile_id: null,
    execution_user_id: 'user-1',
    uts_work_grant_id: null,
    mode: 'code',
    model: 'example-model',
    variant: 'high',
    sandbox_allocation: null,
    environment_id: null,
    prompt_template: 'Run task',
    body_schema: null,
    auto_commit: true,
    condense_on_complete: false,
    skip_if_running: true,
    webhook_auth_header: 'x-secret',
    webhook_auth_secret_hash: 'secret-hash',
    created_at: '2026-01-01T00:00:00.000Z',
  };

  it('returns null for legacy rows without a canonical prompt', () => {
    expect(buildTriggerConfigFromRow({ ...row, prompt_template: null })).toBeNull();
  });

  it('merges runtime scheduling fields and falls back to the TriggerDO work grant', () => {
    const config = buildTriggerConfigFromRow(row, {
      lastScheduledAt: '2026-01-01T01:00:00.000Z',
      nextScheduledAt: '2026-01-01T02:00:00.000Z',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000001',
    });
    expect(config).toMatchObject({
      triggerId: 'trigger-1',
      namespace: 'user/user-1',
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'example-model',
      variant: 'high',
      promptTemplate: 'Run task',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'secret-hash',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000001',
      lastScheduledAt: '2026-01-01T01:00:00.000Z',
      nextScheduledAt: '2026-01-01T02:00:00.000Z',
    });
  });

  it('strips secrets and requires both auth fields for webhookAuthConfigured', () => {
    const config = buildTriggerConfigFromRow(row, {
      utsWorkGrantId: '00000000-0000-4000-8000-000000000001',
    });
    const sanitized = sanitizeTriggerConfigForResponse(config);
    expect(sanitized).toMatchObject({
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
    });
    expect(sanitized).not.toHaveProperty('webhookAuthSecretHash');
    expect(sanitized).not.toHaveProperty('utsWorkGrantId');

    const missingSecret = sanitizeTriggerConfigForResponse({
      ...config!,
      webhookAuthSecretHash: undefined,
    });
    expect(missingSecret).toMatchObject({ webhookAuthConfigured: false });
    expect(missingSecret?.webhookAuthHeader).toBeUndefined();
  });
});

describe('webhook trigger contract', () => {
  it('defines the canonical trigger target and activation mode tuples', () => {
    expect(WEBHOOK_TRIGGER_TARGETS).toEqual(['cloud_agent', 'cloud_agent_chat', 'kiloclaw_chat']);
    expect(TRIGGER_ACTIVATION_MODES).toEqual(['webhook', 'scheduled']);
  });

  it('validates targets and activation modes with the shared schemas', () => {
    expect(webhookTriggerTargetSchema.options).toEqual([...WEBHOOK_TRIGGER_TARGETS]);
    expect(triggerActivationModeSchema.options).toEqual([...TRIGGER_ACTIVATION_MODES]);
    for (const target of WEBHOOK_TRIGGER_TARGETS) {
      expect(webhookTriggerTargetSchema.parse(target)).toBe(target);
    }
    expect(webhookTriggerTargetSchema.safeParse('unknown').success).toBe(false);
    for (const mode of TRIGGER_ACTIVATION_MODES) {
      expect(triggerActivationModeSchema.parse(mode)).toBe(mode);
    }
    expect(triggerActivationModeSchema.safeParse('unknown').success).toBe(false);
    expect(triggerActivationModeSchema.catch('webhook').parse('unknown')).toBe('webhook');
  });
});
