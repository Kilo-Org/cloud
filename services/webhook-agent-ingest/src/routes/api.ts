import {
  sanitizeTriggerConfigForResponse,
  skipIfRunningUnsupported,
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
  TriggerConfigInput,
  TriggerConfigUpdateInput,
  formatTriggerConfigIssues,
  readTriggerConfig,
  resolveCanonicalTriggerConfig,
  validateTriggerCreateExecution,
  validateTriggerUpdateCrossFields,
} from '../util/trigger-config';
import { buildTriggerDOKey, getTriggerDOStub } from '../util/trigger-do';

export { TriggerConfigInput, TriggerConfigUpdateInput };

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
  const doKey = buildTriggerDOKey(namespace, triggerId);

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
  const doKey = buildTriggerDOKey(namespace, triggerId);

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
  const errors: Record<string, string> = {};
  for (let i = 0; i < triggerIds.length; i += EXECUTION_IDENTITY_CONCURRENCY) {
    const chunk = triggerIds.slice(i, i + EXECUTION_IDENTITY_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(
        async (
          triggerId
        ): Promise<
          | { triggerId: string; executionUserId: string | null }
          | { triggerId: string; error: string }
        > => {
          const doKey = buildTriggerDOKey(namespace, triggerId);
          try {
            const executionUserId = await getTriggerDOStub(c.env, doKey).getExecutionUserId();
            return { triggerId, executionUserId: executionUserId ?? null };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error('Failed to read trigger execution identity', {
              namespace,
              triggerId,
              error: message,
            });
            return { triggerId, error: message };
          }
        }
      )
    );
    for (const result of results) {
      if ('error' in result) {
        errors[result.triggerId] = result.error;
      } else {
        entries.push([result.triggerId, result.executionUserId]);
      }
    }
  }

  return c.json(
    resSuccess({
      executionUserIds: Object.fromEntries(entries),
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
    })
  );
});

type RouteContext = Context<HonoContext>;

async function readStoredConfigForResponse(
  c: RouteContext,
  doKey: string,
  namespace: string,
  triggerId: string
) {
  try {
    return await getTriggerDOStub(c.env, doKey).getConfigForResponse();
  } catch (error) {
    // The mutation already succeeded; failing the response would make the caller
    // roll back its registry row while the Trigger DO stays live.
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
    if (parsedConfig.error.issues.some(issue => issue.message === skipIfRunningUnsupported)) {
      const target =
        body &&
        typeof body === 'object' &&
        'targetType' in body &&
        typeof body.targetType === 'string'
          ? body.targetType
          : 'cloud_agent';
      logger.warn(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target,
      });
    }
    return c.json(resError(formatTriggerConfigIssues(parsedConfig.error.issues)), 400);
  }

  const config = parsedConfig.data;
  const executionIssues = validateTriggerCreateExecution({
    targetType: config.targetType,
    activationMode: config.activationMode,
    executionUserId: config.executionUserId,
    hasWebhookAuth: config.webhookAuth !== undefined,
    isOrganization: namespace.startsWith('org/'),
  });
  if (executionIssues.length > 0) {
    return c.json(resError(formatTriggerConfigIssues(executionIssues)), 400);
  }

  try {
    const result = await getTriggerDOStub(c.env, doKey).configure(namespace, triggerId, config);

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
  const doKey = buildTriggerDOKey(namespace, triggerId);

  try {
    const legacyConfig = await readTriggerConfig(getTriggerDOStub(c.env, doKey));
    const config = await resolveCanonicalTriggerConfig(c.env, namespace, triggerId, legacyConfig);

    if (!config) {
      return c.json(resError('Trigger not found'), 404);
    }

    return c.json(resSuccess(sanitizeTriggerConfigForResponse(config)));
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
  const doKey = buildTriggerDOKey(namespace, triggerId);
  try {
    const result = await getTriggerDOStub(c.env, doKey).invokeScheduled();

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
  } catch (error) {
    logger.error('Failed to invoke scheduled trigger', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

async function handleUpdateTrigger(c: RouteContext, namespace: string, triggerId: string) {
  const doKey = buildTriggerDOKey(namespace, triggerId);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid request body';
    return c.json(resError(message), 400);
  }

  const parsedUpdates = TriggerConfigUpdateInput.safeParse(body);
  if (!parsedUpdates.success) {
    return c.json(resError(formatTriggerConfigIssues(parsedUpdates.error.issues)), 400);
  }

  const updates = parsedUpdates.data;

  if (Object.keys(updates).length === 0) {
    return c.json(resError('No updates provided'), 400);
  }

  try {
    const legacyConfig = await readTriggerConfig(getTriggerDOStub(c.env, doKey));
    const existingConfig = await resolveCanonicalTriggerConfig(
      c.env,
      namespace,
      triggerId,
      legacyConfig
    );

    if (!existingConfig) {
      return c.json(resError('Trigger not found'), 404);
    }

    const updateIssues = validateTriggerUpdateCrossFields(updates, existingConfig);
    if (updateIssues.some(issue => issue.message === skipIfRunningUnsupported)) {
      logger.warn(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target: existingConfig.targetType,
      });
    }
    if (updateIssues.length > 0) {
      return c.json(resError(formatTriggerConfigIssues(updateIssues)), 400);
    }

    const result = await getTriggerDOStub(c.env, doKey).updateConfig(updates);

    if (!result.success) {
      return c.json(resError('Failed to update trigger'), 500);
    }

    logger.info('Trigger updated', {
      namespace,
      triggerId,
    });

    const updatedConfig = await readStoredConfigForResponse(c, doKey, namespace, triggerId);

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
  const doKey = buildTriggerDOKey(namespace, triggerId);

  try {
    const exists = await getTriggerDOStub(c.env, doKey).exists();

    if (!exists) {
      return c.json(resError('Trigger not found'), 404);
    }

    const stub = getTriggerDOStub(c.env, doKey);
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
  const doKey = buildTriggerDOKey(namespace, triggerId);

  try {
    const exists = await getTriggerDOStub(c.env, doKey).exists();

    if (!exists) {
      return c.json(resError('Trigger not found'), 404);
    }

    const request = await getTriggerDOStub(c.env, doKey).getRequest(requestId);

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
  const doKey = buildTriggerDOKey(namespace, triggerId);
  const registryRowId = c.req.query('registryRowId');
  if (registryRowId !== undefined && registryRowId.length === 0) {
    return c.json(resError('Invalid registry row id'), 400);
  }

  try {
    // Always wipe storage, even when the config is already absent: orphaned captured
    // requests or auth state must not survive an erasure.
    const result = registryRowId
      ? await getTriggerDOStub(c.env, doKey).deleteTrigger({ rowId: registryRowId })
      : await getTriggerDOStub(c.env, doKey).deleteTrigger();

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

export { api };
