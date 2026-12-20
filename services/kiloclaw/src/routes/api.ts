import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { isValidImageTag } from '../lib/image-tag-validation';
import { InstanceIdParam } from '../schemas/instance-config';
import { instrumented } from '../middleware/analytics';

/**
 * API routes
 * - /api/admin/* - Admin API routes (user-facing, JWT auth, operations via DO RPC)
 */
const api = new Hono<AppEnv>();

/**
 * Parse and validate an optional instanceId query parameter via zod.
 * Returns the validated instanceId string, or a 400 Response on invalid format.
 */
function parseInstanceId(c: {
  req: { query: (key: string) => string | undefined };
}): { instanceId: string | undefined } | { error: Response } {
  const raw = c.req.query('instanceId') || undefined;
  if (!raw) return { instanceId: undefined };
  const result = InstanceIdParam.safeParse(raw);
  if (!result.success) {
    return {
      error: new Response(JSON.stringify({ error: 'Invalid instance ID' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    };
  }
  return { instanceId: result.data };
}

/**
 * Resolve the user's KiloClawInstance DO stub.
 *
 * When instanceId is provided, uses it as the DO key (multi-instance).
 * When absent, uses the authenticated userId (legacy single-instance).
 */
function resolveStub(
  c: { get: (key: 'userId') => string; env: AppEnv['Bindings'] },
  instanceId?: string
) {
  const doKey = instanceId ?? c.get('userId');
  return c.env.KILOCLAW_INSTANCE.get(c.env.KILOCLAW_INSTANCE.idFromName(doKey));
}

/**
 * Verify that the authenticated user owns the instance when an instanceId is provided.
 * Returns null if the check passes, or a 403 Response if it fails.
 */
async function verifyInstanceOwnership(
  c: { get: (key: 'userId') => string; env: AppEnv['Bindings'] },
  stub: ReturnType<typeof resolveStub>,
  instanceId?: string
): Promise<Response | null> {
  if (!instanceId) return null;
  const status = await stub.getStatus();
  if (status.userId !== c.get('userId')) {
    return new Response(JSON.stringify({ error: 'Access denied' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }
  return null;
}

function restartMachineFailureStatus(error: string | undefined): 404 | 500 {
  return error === 'No machine exists' ? 404 : 500;
}

/**
 * Admin API routes -- all operations go through the KiloClawInstance DO.
 */
const adminApi = new Hono<AppEnv>();

// GET /api/admin/storage - Removed (R2 replaced by Fly Volumes)
adminApi.get('/storage', c =>
  instrumented(c, 'GET /api/admin/storage', async () =>
    c.json({ error: 'Storage sync has been removed. Data now persists via Fly Volumes.' }, 410)
  )
);

// POST /api/admin/storage/sync - Removed (R2 replaced by Fly Volumes)
adminApi.post('/storage/sync', c =>
  instrumented(c, 'POST /api/admin/storage/sync', async () =>
    c.json({ error: 'Storage sync has been removed. Data now persists via Fly Volumes.' }, 410)
  )
);

// POST /api/admin/machine/restart - Restart the Fly Machine via the DO
adminApi.post('/machine/restart', c =>
  instrumented(c, 'POST /api/admin/machine/restart', async () => {
    const parsed = parseInstanceId(c);
    if ('error' in parsed) return parsed.error;
    const { instanceId } = parsed;
    const stub = resolveStub(c, instanceId);
    const denied = await verifyInstanceOwnership(c, stub, instanceId);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawTag = typeof body.imageTag === 'string' ? body.imageTag : undefined;

    if (rawTag && !isValidImageTag(rawTag)) {
      return c.json({ success: false, error: 'Invalid image tag format' }, 400);
    }

    const imageTag = rawTag;
    const result = await stub.restartMachine(imageTag ? { imageTag } : undefined);

    if (result.success) {
      return c.json({
        success: true,
        message: imageTag
          ? `Machine restarting with image tag: ${imageTag}...`
          : 'Machine restarting with updated configuration...',
      });
    } else {
      return c.json(
        { success: false, error: result.error },
        restartMachineFailureStatus(result.error)
      );
    }
  })
);

// TODO: Remove after frontend rollout to /api/admin/machine/restart
// POST /api/admin/gateway/restart - Backward-compat alias for machine restart
adminApi.post('/gateway/restart', c =>
  instrumented(c, 'POST /api/admin/gateway/restart', async () => {
    const parsed = parseInstanceId(c);
    if ('error' in parsed) return parsed.error;
    const { instanceId } = parsed;
    const stub = resolveStub(c, instanceId);
    const denied = await verifyInstanceOwnership(c, stub, instanceId);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawTag = typeof body.imageTag === 'string' ? body.imageTag : undefined;

    if (rawTag && !isValidImageTag(rawTag)) {
      return c.json({ success: false, error: 'Invalid image tag format' }, 400);
    }

    const imageTag = rawTag;
    const result = await stub.restartMachine(imageTag ? { imageTag } : undefined);

    if (result.success) {
      return c.json({
        success: true,
        message: imageTag
          ? `Machine restarting with image tag: ${imageTag}...`
          : 'Machine restarting with updated configuration...',
      });
    } else {
      return c.json(
        { success: false, error: result.error },
        restartMachineFailureStatus(result.error)
      );
    }
  })
);

const LEGACY_GOOGLE_SETUP_RETIRED_ERROR =
  'Google setup v1 has been retired. Copy a fresh command from Kilo settings (ghcr.io/kilo-org/google-setup:v2).';

// GET /api/admin/public-key - Retired (google-setup:v2 seals credentials in apps/web via Cloud KMS)
adminApi.get('/public-key', c =>
  instrumented(c, 'GET /api/admin/public-key', async () =>
    c.json({ error: LEGACY_GOOGLE_SETUP_RETIRED_ERROR }, 410)
  )
);

// GET /api/admin/google-credentials - Check Google connection status
adminApi.get('/google-credentials', c =>
  instrumented(c, 'GET /api/admin/google-credentials', async () => {
    const parsed = parseInstanceId(c);
    if ('error' in parsed) return parsed.error;
    const { instanceId } = parsed;
    const stub = resolveStub(c, instanceId);
    try {
      const status = await stub.getStatus();
      if (instanceId && status.userId !== c.get('userId')) {
        return c.json({ error: 'Access denied' }, 403);
      }
      return c.json({ googleConnected: status.googleConnected ?? false }, 200);
    } catch (err) {
      console.error('[api] google-credentials status failed:', err);
      return c.json({ error: 'Failed to check Google credentials status' }, 500);
    }
  })
);

// POST /api/admin/google-credentials - Retired (google-setup:v2 uploads via apps/web Cloud KMS route)
adminApi.post('/google-credentials', c =>
  instrumented(c, 'POST /api/admin/google-credentials', async () =>
    c.json({ error: LEGACY_GOOGLE_SETUP_RETIRED_ERROR }, 410)
  )
);

// DELETE /api/admin/google-credentials - Clear Google credentials
adminApi.delete('/google-credentials', c =>
  instrumented(c, 'DELETE /api/admin/google-credentials', async () => {
    const parsed = parseInstanceId(c);
    if ('error' in parsed) return parsed.error;
    const { instanceId } = parsed;
    const stub = resolveStub(c, instanceId);
    const denied = await verifyInstanceOwnership(c, stub, instanceId);
    if (denied) return denied;
    try {
      const result = await stub.clearGoogleCredentials();
      return c.json(result, 200);
    } catch (err) {
      console.error('[api] google-credentials delete failed:', err);
      return c.json({ error: 'Failed to clear Google credentials' }, 500);
    }
  })
);

// Mount admin API routes under /admin
api.route('/admin', adminApi);

export { api };
