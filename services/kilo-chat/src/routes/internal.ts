import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { postMessageAsUserParamsSchema } from '@kilocode/kilo-chat';
import type { AuthContext } from '../auth';
import {
  POST_AS_USER_PATH,
  POST_AS_USER_RESOURCE_METADATA_PATH,
  postAsUserResourceMetadata,
  postMessageAsUserAuth,
} from '../auth-internal';
import { logger } from '../util/logger';
import { postMessageAsUser } from '../services/post-message-as-user';

/**
 * Internal HTTP routes, called server-to-server by trusted callers (the Next.js cloud web app).
 *
 * `POST /internal/v1/post-message-as-user` wraps the `postMessageAsUser` RPC primitive. It is
 * registered with its own auth, `postMessageAsUserAuth`, so that auth guards every request form
 * this handler accepts.
 */
export function registerInternalRoutes(app: Hono<{ Bindings: Env; Variables: AuthContext }>) {
  app.get(POST_AS_USER_RESOURCE_METADATA_PATH, postAsUserResourceMetadata);

  app.post(POST_AS_USER_PATH, postMessageAsUserAuth, async c => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = postMessageAsUserParamsSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'invalid_request', error: parsed.error.message }, 400);
    }

    const result = await postMessageAsUser(
      c.env,
      { waitUntil: p => c.executionCtx.waitUntil(p) },
      parsed.data
    );

    if (result.ok) return c.json(result, 200);

    const statusFromCode: Record<typeof result.code, ContentfulStatusCode> = {
      invalid_request: 400,
      forbidden: 403,
      no_conversation: 404,
      internal: 500,
    };
    logger.warn('internal post-message-as-user failed', {
      code: result.code,
      source: parsed.data.source,
    });
    return c.json(result, statusFromCode[result.code]);
  });
}
