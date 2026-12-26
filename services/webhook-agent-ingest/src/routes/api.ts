import { webhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  MIN_WEBHOOK_SECRET_LENGTH,
  existingChatWorkspaceSettingsError,
  hasExistingChatWorkspaceSettings,
  meetsWebhookSecretStrength,
  skipIfRunningUnsupported,
  supportsSkipIfRunning,
  triggerChatIdRequired,
  triggerChatIdSchema,
  triggerChatRequiresCreator,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { HonoContext } from '../index';
import { logger } from '../util/logger';
import { resError, resSuccess } from '@kilocode/worker-utils';
import { internalApiMiddleware } from '../util/auth';
import { clampRequestLimit } from '../util/constants';
import { decodeUserIdFromPath, encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import {
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { validateCronExpression, enforcesMinimumInterval, isValidTimezone } from '../util/cron';
import type { TriggerConfigResponse } from '../dos/TriggerDO';
import {
  readTriggerConfig,
  readTriggerConfigForResponse,
  readTriggerConfigWithState,
  syncTriggerConfigToPostgres,
  toTriggerConfigResponse,
  type TriggerConfigLookup,
} from '../util/trigger-config';

/** A trigger may still read a saved Vercel allocation, but it cannot newly choose one. */
const writableSandboxAllocationSchema = sandboxAllocationSchema.refine(
  allocation => getSandboxAllocationProvider(allocation) !== 'vercel',
  'Vercel compute is retired'
);

const webhookSecretTooShort = `Webhook auth secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`;

const MAX_EXECUTION_IDENTITY_BATCH = 100;
const EXECUTION_IDENTITY_CONCURRENCY = 8;

const TriggerExecutionIdentitiesInput = z.object({
  triggerIds: z
    .array(
      z
        .string()
        .min(1)
        .refine(id => !id.includes('/'), 'Trigger ID must not contain "/"')
    )
    .max(MAX_EXECUTION_IDENTITY_BATCH),
});

const api = new Hono<HonoContext>();

api.use('*', internalApiMiddleware);

api.post('/triggers/user/:userId/:triggerId', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;
  const doKey = buildDOKey(namespace, triggerId);

  return handleCreateTrigger(c, namespace, triggerId, doKey);
});

api.post('/triggers/user/:userId/:triggerId/invoke', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  return handleInvokeScheduled(c, `user/${userId}`, triggerId);
});

api.get('/triggers/user/:userId/:triggerId/requests', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;

  return handleListRequests(c, namespace, triggerId);
});

api.get('/triggers/user/:userId/:triggerId/requests/:requestId', async c => {
  const { triggerId, requestId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;

  return handleGetRequest(c, namespace, triggerId, requestId);
});

api.get('/triggers/user/:userId/:triggerId', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;

  return handleGetTrigger(c, namespace, triggerId);
});

api.put('/triggers/user/:userId/:triggerId', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;

  return handleUpdateTrigger(c, namespace, triggerId);
});

api.delete('/triggers/user/:userId/:triggerId', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;

  return handleDeleteTrigger(c, namespace, triggerId);
});

api.post('/triggers/org/:orgId/:triggerId', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;
  const doKey = buildDOKey(namespace, triggerId);

  return handleCreateTrigger(c, namespace, triggerId, doKey);
});

api.post('/triggers/org/:orgId/:triggerId/invoke', async c => {
  const { orgId, triggerId } = c.req.param();
  return handleInvokeScheduled(c, `org/${orgId}`, triggerId);
});

api.get('/triggers/org/:orgId/:triggerId/requests', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;

  return handleListRequests(c, namespace, triggerId);
});

api.get('/triggers/org/:orgId/:triggerId/requests/:requestId', async c => {
  const { orgId, triggerId, requestId } = c.req.param();
  const namespace = `org/${orgId}`;

  return handleGetRequest(c, namespace, triggerId, requestId);
});

api.get('/triggers/org/:orgId/:triggerId', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;

  return handleGetTrigger(c, namespace, triggerId);
});

api.put('/triggers/org/:orgId/:triggerId', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;

  return handleUpdateTrigger(c, namespace, triggerId);
});

api.delete('/triggers/org/:orgId/:triggerId', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;

  return handleDeleteTrigger(c, namespace, triggerId);
});

api.post('/org/:orgId/triggers/execution-identities', async c => {
  const { orgId } = c.req.param();
  const namespace = `org/${orgId}`;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(resError('Invalid JSON body'), 400);
  }

  const parsed = TriggerExecutionIdentitiesInput.safeParse(body);
  if (!parsed.success) {
    return c.json(resError(parsed.error.message), 400);
  }

  const triggerIds = [...new Set(parsed.data.triggerIds)];
  const entries: Array<readonly [string, string | null]> = [];
  for (let i = 0; i < triggerIds.length; i += EXECUTION_IDENTITY_CONCURRENCY) {
    const chunk = triggerIds.slice(i, i + EXECUTION_IDENTITY_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async triggerId => {
        const doKey = buildDOKey(namespace, triggerId);
        try {
          const executionUserId = await triggerStub(c, doKey).getExecutionUserId();
          return [triggerId, executionUserId ?? null] as const;
        } catch (error) {
          logger.error('Failed to read trigger execution identity', {
            namespace,
            triggerId,
            error: error instanceof Error ? error.message : String(error),
          });
          return [triggerId, null] as const;
        }
      })
    );
    entries.push(...results);
  }

  return c.json(resSuccess({ executionUserIds: Object.fromEntries(entries) }));
});

type RouteContext = Context<HonoContext>;

export const TriggerConfigInput = z
  .object({
    targetType: webhookTriggerTargetSchema.default('cloud_agent'),
    cloudAgentSessionId: triggerChatIdSchema.optional(),
    executionUserId: z.string().min(1).optional(),
    kiloclawInstanceId: z.string().uuid().optional(),
    githubRepo: z.string().trim().min(1, 'githubRepo is required').optional(),
    mode: z.string().trim().min(1, 'mode is required').optional(),
    model: z.string().trim().min(1, 'model is required').optional(),
    variant: z.string().min(1).max(50).optional(),
    sandboxAllocation: writableSandboxAllocationSchema.optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string().trim().min(1, 'promptTemplate is required'),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1, 'webhookAuth.header is required'),
        secret: z
          .string()
          .trim()
          .min(1, 'webhookAuth.secret is required')
          .refine(meetsWebhookSecretStrength, webhookSecretTooShort),
      })
      .optional(),
    activationMode: z.enum(['webhook', 'scheduled']).default('webhook'),
    cronExpression: z.string().max(100).optional(),
    cronTimezone: z.string().max(50).optional().default('UTC'),
  })
  .superRefine((data, ctx) => {
    if (
      data.bodySchema != null &&
      (data.targetType === 'kiloclaw_chat' || data.activationMode !== 'webhook')
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Body validation is only available for Cloud Agent webhooks',
        path: ['bodySchema'],
      });
    }
    if (data.executionUserId !== undefined) {
      if (data.targetType === 'kiloclaw_chat') {
        ctx.addIssue({
          code: 'custom',
          message: 'executionUserId is only supported for Cloud Agent triggers',
          path: ['executionUserId'],
        });
      }
      if (data.activationMode !== 'scheduled' && !data.webhookAuth) {
        ctx.addIssue({
          code: 'custom',
          message: 'Webhook auth is required for creator execution',
          path: ['webhookAuth'],
        });
      }
    }
    if (data.activationMode === 'scheduled') {
      if (!data.cronExpression) {
        ctx.addIssue({
          code: 'custom',
          message: 'cronExpression is required for scheduled triggers',
          path: ['cronExpression'],
        });
      } else {
        const validation = validateCronExpression(data.cronExpression);
        if (!validation.valid) {
          ctx.addIssue({
            code: 'custom',
            message: validation.error ?? 'Invalid cron expression',
            path: ['cronExpression'],
          });
        } else if (!enforcesMinimumInterval(data.cronExpression, data.cronTimezone ?? 'UTC')) {
          ctx.addIssue({
            code: 'custom',
            message: 'Schedule interval must be at least 1 minute',
            path: ['cronExpression'],
          });
        }
      }
      if (data.cronTimezone && !isValidTimezone(data.cronTimezone)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid timezone',
          path: ['cronTimezone'],
        });
      }
      if (data.webhookAuth) {
        ctx.addIssue({
          code: 'custom',
          message: 'webhookAuth is not applicable for scheduled triggers',
          path: ['webhookAuth'],
        });
      }
    }
    if (data.targetType === 'cloud_agent' && !data.githubRepo) {
      ctx.addIssue({
        code: 'custom',
        message: 'githubRepo is required for cloud_agent triggers',
        path: ['githubRepo'],
      });
    }
    if (data.targetType !== 'kiloclaw_chat') {
      if (!data.mode)
        ctx.addIssue({
          code: 'custom',
          message: 'mode is required for cloud_agent triggers',
          path: ['mode'],
        });
      if (!data.model)
        ctx.addIssue({
          code: 'custom',
          message: 'model is required for cloud_agent triggers',
          path: ['model'],
        });
    }
    if (data.targetType === 'cloud_agent_chat') {
      if (!data.cloudAgentSessionId) {
        ctx.addIssue({
          code: 'custom',
          message: triggerChatIdRequired,
          path: ['cloudAgentSessionId'],
        });
      }
      if (hasExistingChatWorkspaceSettings(data)) {
        ctx.addIssue({ code: 'custom', message: existingChatWorkspaceSettingsError });
      }
    } else if (data.cloudAgentSessionId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A chat ID is only used for an existing chat target.',
        path: ['cloudAgentSessionId'],
      });
    }
    if (data.targetType === 'kiloclaw_chat') {
      if (!data.kiloclawInstanceId)
        ctx.addIssue({
          code: 'custom',
          message: 'kiloclawInstanceId is required for kiloclaw_chat triggers',
          path: ['kiloclawInstanceId'],
        });
      if (data.sandboxAllocation !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'sandboxAllocation is not applicable for kiloclaw_chat triggers',
          path: ['sandboxAllocation'],
        });
      }
      if (data.environmentId != null) {
        ctx.addIssue({
          code: 'custom',
          message: 'environmentId is not applicable for kiloclaw_chat triggers',
          path: ['environmentId'],
        });
      }
    }
  });

// Schema for partial updates (PUT endpoint)
// null = explicitly clear the field, undefined = leave unchanged
export const TriggerConfigUpdateInput = z
  .object({
    executionUserId: z.never().optional(),
    cloudAgentSessionId: z.never().optional(),
    mode: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    variant: z.string().min(1).max(50).nullable().optional(),
    sandboxAllocation: writableSandboxAllocationSchema.nullable().optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string().trim().min(1).optional(),
    isActive: z.boolean().optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().nullable().optional(),
    condenseOnComplete: z.boolean().nullable().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1).nullable().optional(),
        secret: z
          .string()
          .trim()
          .min(1)
          .refine(meetsWebhookSecretStrength, webhookSecretTooShort)
          .nullable()
          .optional(),
      })
      .optional(),
    // activationMode is immutable — not included here
    cronExpression: z.string().max(100).optional(),
    cronTimezone: z.string().max(50).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.cronExpression !== undefined) {
      const validation = validateCronExpression(data.cronExpression);
      if (!validation.valid) {
        ctx.addIssue({
          code: 'custom',
          message: validation.error ?? 'Invalid cron expression',
          path: ['cronExpression'],
        });
      } else if (!enforcesMinimumInterval(data.cronExpression, data.cronTimezone ?? 'UTC')) {
        ctx.addIssue({
          code: 'custom',
          message: 'Schedule interval must be at least 1 minute',
          path: ['cronExpression'],
        });
      }
    }
    if (data.cronTimezone !== undefined && !isValidTimezone(data.cronTimezone)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid timezone',
        path: ['cronTimezone'],
      });
    }
  });

function triggerConfigLookup(
  c: RouteContext,
  namespace: string,
  triggerId: string
): TriggerConfigLookup {
  return {
    namespace,
    triggerId,
    connectionString: c.env.HYPERDRIVE?.connectionString,
  };
}

type StoredConfigResponse = TriggerConfigResponse & {
  canonicalConfigSynced: boolean;
};

async function readStoredConfigForResponse(
  c: RouteContext,
  doKey: string,
  namespace: string,
  triggerId: string,
  options: { requireCanonicalSync?: boolean } = {}
): Promise<StoredConfigResponse | null> {
  try {
    // The Trigger DO just performed the mutation, so its full config (including secrets) is the
    // source to persist into PostgreSQL before returning the sanitized response.
    const config = await readTriggerConfig(triggerStub(c, doKey));
    if (!config) {
      if (options.requireCanonicalSync) {
        throw new Error('Trigger configuration was not found after mutation');
      }
      return null;
    }
    const lookup = triggerConfigLookup(c, namespace, triggerId);
    let synced = false;
    try {
      synced = await syncTriggerConfigToPostgres(lookup, config);
      if (!synced) {
        logger.warn('Trigger config was not persisted to PostgreSQL', {
          namespace,
          triggerId,
          reason: lookup.connectionString ? 'registry row missing' : 'no database binding',
        });
      }
    } catch (error) {
      logger.error('Failed to persist trigger config to PostgreSQL', {
        namespace,
        triggerId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (options.requireCanonicalSync) throw error;
    }
    if (options.requireCanonicalSync && !synced) {
      throw new Error('Trigger config could not be persisted to PostgreSQL');
    }
    return { ...toTriggerConfigResponse(config), canonicalConfigSynced: synced };
  } catch (error) {
    if (options.requireCanonicalSync) throw error;
    // The mutation already succeeded and PostgreSQL has no canonical row to keep in sync;
    // failing the response would make the caller roll back its registry row while the DO is live.
    logger.error('Failed to read trigger config for response', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function handleCreateTrigger(
  c: RouteContext,
  namespace: string,
  triggerId: string,
  doKey: string
) {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid request body';
    return c.json(resError(message), 400);
  }

  const parsedConfig = TriggerConfigInput.safeParse(body);
  if (!parsedConfig.success) {
    return c.json(resError(parsedConfig.error.message), 400);
  }

  const config = parsedConfig.data;
  if (config.skipIfRunning && !supportsSkipIfRunning(config.targetType)) {
    logger.warn(skipIfRunningUnsupported, {
      event: 'webhook_trigger_skip_option_rejected',
      target: config.targetType,
    });
    return c.json(resError(skipIfRunningUnsupported), 400);
  }
  if (config.executionUserId !== undefined && !namespace.startsWith('org/')) {
    return c.json(resError('executionUserId is only supported for organization triggers'), 400);
  }
  if (
    config.targetType === 'cloud_agent_chat' &&
    namespace.startsWith('org/') &&
    !config.executionUserId
  ) {
    return c.json(resError(triggerChatRequiresCreator), 400);
  }

  try {
    const result = await triggerStub(c, doKey).configure(namespace, triggerId, config);

    if (!result.success) {
      return c.json(resError('Failed to configure trigger'), 500);
    }

    const storedConfig = await readStoredConfigForResponse(c, doKey, namespace, triggerId);

    // Generate inbound URL (encode userId for OAuth IDs that contain '/')
    const inboundUrl = namespace.startsWith('user/')
      ? `/inbound/user/${encodeUserIdForPath(namespace.slice(5))}/${triggerId}`
      : `/inbound/org/${namespace.slice(4)}/${triggerId}`;

    logger.info('Trigger created', {
      namespace,
      triggerId,
    });

    return c.json(
      resSuccess({
        triggerId,
        namespace,
        message: 'Trigger created successfully',
        inboundUrl,
        ...(storedConfig ? { config: storedConfig } : {}),
      }),
      201
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('Webhook auth') || error.message.startsWith('Execution user'))
    ) {
      logger.warn('Failed to create trigger due to invalid configuration', {
        namespace,
        triggerId,
        error: error.message,
      });
      return c.json(resError(error.message), 400);
    }
    logger.error('Failed to create trigger', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleGetTrigger(c: RouteContext, namespace: string, triggerId: string) {
  const doKey = buildDOKey(namespace, triggerId);

  try {
    const config = await readTriggerConfigForResponse(
      triggerStub(c, doKey),
      triggerConfigLookup(c, namespace, triggerId)
    );

    if (!config) {
      return c.json(resError('Trigger not found'), 404);
    }

    return c.json(resSuccess(config));
  } catch (error) {
    logger.error('Failed to get trigger', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleInvokeScheduled(c: RouteContext, namespace: string, triggerId: string) {
  const doKey = buildDOKey(namespace, triggerId);
  try {
    const result = await triggerStub(c, doKey).invokeScheduled();

    if (result.success) {
      return c.json(resSuccess({ requestId: result.requestId }), 202);
    }

    const statusByError = {
      NOT_FOUND: 404,
      NOT_SCHEDULED: 400,
      INACTIVE: 409,
      INFLIGHT_LIMIT: 429,
      RUN_IN_PROGRESS: 409,
      QUEUE_FAILED: 500,
    } as const;
    const status = statusByError[result.error];
    return c.json(resError(result.error), status);
  } catch {
    logger.error('Failed to invoke scheduled trigger', { namespace, triggerId });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleUpdateTrigger(c: RouteContext, namespace: string, triggerId: string) {
  const doKey = buildDOKey(namespace, triggerId);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid request body';
    return c.json(resError(message), 400);
  }

  const parsedUpdates = TriggerConfigUpdateInput.safeParse(body);
  if (!parsedUpdates.success) {
    return c.json(resError(parsedUpdates.error.message), 400);
  }

  const updates = parsedUpdates.data;

  if (Object.keys(updates).length === 0) {
    return c.json(resError('No updates provided'), 400);
  }

  try {
    const existing = await readTriggerConfigWithState(
      triggerStub(c, doKey),
      triggerConfigLookup(c, namespace, triggerId)
    );

    if (!existing) {
      return c.json(resError('Trigger not found'), 404);
    }

    const existingConfig = existing.config;
    const requireCanonicalSync = existing.canonicalState !== 'legacy';

    if (updates.skipIfRunning && !supportsSkipIfRunning(existingConfig.targetType)) {
      logger.warn(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target: existingConfig.targetType,
      });
      return c.json(resError(skipIfRunningUnsupported), 400);
    }

    if (
      updates.bodySchema != null &&
      (existingConfig.targetType === 'kiloclaw_chat' || existingConfig.activationMode !== 'webhook')
    ) {
      return c.json(resError('Body validation is only available for Cloud Agent webhooks'), 400);
    }
    if (
      existingConfig.targetType === 'cloud_agent_chat' &&
      hasExistingChatWorkspaceSettings(updates)
    ) {
      return c.json(resError(existingChatWorkspaceSettingsError), 400);
    }

    if (existingConfig.targetType === 'kiloclaw_chat' && updates.sandboxAllocation !== undefined) {
      return c.json(
        resError('sandboxAllocation is not applicable for kiloclaw_chat triggers'),
        400
      );
    }

    if (existingConfig.targetType === 'kiloclaw_chat' && updates.environmentId != null) {
      return c.json(resError('environmentId is not applicable for kiloclaw_chat triggers'), 400);
    }

    const result = await triggerStub(c, doKey).updateConfig(updates);

    if (!result.success) {
      return c.json(resError('Failed to update trigger'), 500);
    }

    logger.info('Trigger updated', {
      namespace,
      triggerId,
    });

    const updatedConfig = await readStoredConfigForResponse(c, doKey, namespace, triggerId, {
      requireCanonicalSync,
    });

    return c.json(resSuccess(updatedConfig));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Webhook auth')) {
      logger.warn('Failed to update trigger due to invalid webhook auth', {
        namespace,
        triggerId,
        error: error.message,
      });
      return c.json(resError(error.message), 400);
    }
    logger.error('Failed to update trigger', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleListRequests(c: RouteContext, namespace: string, triggerId: string) {
  const limit = clampRequestLimit(c.req.query('limit'));
  const view = c.req.query('view');
  const doKey = buildDOKey(namespace, triggerId);

  try {
    const exists = await triggerStub(c, doKey).exists();

    if (!exists) {
      return c.json(resError('Trigger not found'), 404);
    }

    const stub = triggerStub(c, doKey);
    const result =
      view === 'summary'
        ? await stub.listRequestSummaries(limit)
        : view === 'admin_summary'
          ? await stub.listAdminRequestSummaries(limit)
          : await stub.listRequests(limit);

    return c.json(resSuccess(result));
  } catch (error) {
    logger.error('Failed to list requests', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleGetRequest(
  c: RouteContext,
  namespace: string,
  triggerId: string,
  requestId: string
) {
  const doKey = buildDOKey(namespace, triggerId);

  try {
    const exists = await triggerStub(c, doKey).exists();

    if (!exists) {
      return c.json(resError('Trigger not found'), 404);
    }

    const request = await triggerStub(c, doKey).getRequest(requestId);

    if (!request) {
      return c.json(resError('Request not found'), 404);
    }

    return c.json(resSuccess(request));
  } catch (error) {
    logger.error('Failed to get request', {
      namespace,
      triggerId,
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleDeleteTrigger(c: RouteContext, namespace: string, triggerId: string) {
  const doKey = buildDOKey(namespace, triggerId);

  try {
    // Always wipe storage, even when the config is already absent: orphaned captured
    // requests or auth state must not survive an erasure.
    const result = await triggerStub(c, doKey).deleteTrigger();

    if (!result.success) {
      return c.json(resError('Failed to delete trigger'), 500);
    }

    logger.info('Trigger deleted', {
      namespace,
      triggerId,
    });

    return c.json(
      resSuccess({
        message: 'Trigger deleted successfully',
      })
    );
  } catch (error) {
    logger.error('Failed to delete trigger', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

function buildDOKey(namespace: string, triggerId: string): string {
  return `${namespace}/${triggerId}`;
}

function triggerStub(c: RouteContext, doKey: string) {
  return c.env.TRIGGER_DO.get(c.env.TRIGGER_DO.idFromName(doKey));
}

export { api };
