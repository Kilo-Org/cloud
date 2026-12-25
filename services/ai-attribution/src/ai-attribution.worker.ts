import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { useWorkersLogger } from 'workers-tagged-logger';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  AttributionTrackerDO,
  attributionTrackerKey,
  getAttributionTrackerDO,
} from './dos/AttributionTracker.do';
import { logger } from './util/logger';
import { resError, resSuccess } from '@kilocode/worker-utils';
import {
  attributionProtectedResourceMetadata,
  authMiddleware,
  identityMiddleware,
  selectUtsUserRoute,
  type AttributionUserBearerEnv,
  type AttributionUserRoute,
} from './util/auth';
import {
  attributionOrgRateLimitMiddleware,
  attributionUserRateLimitMiddleware,
} from './util/rate-limit';
import { adminAuthMiddleware } from './util/admin-auth';
import {
  adminDelete,
  adminGet,
  adminPost,
  adminReceiver,
  adminReceiverEnv,
  type AdminCredentialEnv,
} from './util/admin-credential';
import {
  AdminAttributionsQueryParams,
  AdminDebugDataQueryParams,
  AdminDeleteAttributionParams,
  AdminTrackAttributionRequest,
  AttributionsTrackRequestBody,
  AttributionEventResponse,
  MAX_TRACK_BODY_BYTES,
} from './schemas';

export { AttributionTrackerDO };

export type HonoContext = {
  Bindings: Env & AdminCredentialEnv & AttributionUserBearerEnv;
  Variables: {
    user_id: string;
    token: string;
    organization_id: string;
    organization_role: string;
    // The token's `apiTokenPepper` claim: a string, an explicit null, or undefined when absent.
    token_pepper: string | null | undefined;
    // Which credential admitted the request: the legacy Kilo JWT, or a verified UTS token.
    credential_kind: 'legacy' | 'uts';
    // The verified UTS grant's sign-in record and whether it is an interactive user token.
    uts_amr?: readonly string[] | undefined;
    uts_interactive?: boolean;
    uts_token_org?: string | undefined;
    uts_sso_org?: string | undefined;
    // The UTS contract of the route, named before the bearer middleware runs. A route without one
    // is served by the legacy credential only.
    uts_route?: AttributionUserRoute;
  };
};

const app = new Hono<HonoContext>();

// TODO: remove cast once workers-tagged-logger publishes a version compiled against hono >=4.12.7
// workers-tagged-logger@1.0.0 was compiled against an older hono whose Handler
// type is structurally incompatible with hono >=4.12.7 (missing [GET_MATCH_RESULT]).
// The runtime middleware is fully compatible; only the .d.ts is stale.
app.use('*', useWorkersLogger('ai-attribution') as unknown as MiddlewareHandler);

app.get('/health', c => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// Each route names its UTS contract before the shared bearer middleware runs, so a UTS token is
// verified for exactly the scope the route needs. Both routes act in the token's organization.
app.use('/attributions/whoami', selectUtsUserRoute('identityRead'));
app.use('/attributions/track', selectUtsUserRoute('attributionsWrite'));

// Apply auth middleware to all /attributions/* routes. The order matters: verify the
// bearer, charge the caller's per-user budget before any database lookup, then decide
// whether that identity may act, and only then charge the shared organization budget so
// rejected or non-member callers do not consume it.
app.use('/attributions/*', authMiddleware);
app.use('/attributions/*', attributionUserRateLimitMiddleware);
app.use('/attributions/*', identityMiddleware);
app.use('/attributions/*', attributionOrgRateLimitMiddleware);

app.get('/attributions/whoami', c => {
  return c.json(
    resSuccess({
      user_id: c.get('user_id'),
      organization_id: c.get('organization_id'),
      organization_role: c.get('organization_role'),
    })
  );
});

async function parseTrackBody<T>(
  c: Context<HonoContext>,
  schema: { parse: (value: unknown) => T },
  organization_id: string
): Promise<{ ok: true; payload: T } | { ok: false; response: Response }> {
  let bodyText: string | undefined;
  try {
    const declaredLength = Number(c.req.header('Content-Length') ?? Number.NaN);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRACK_BODY_BYTES) {
      return { ok: false, response: c.json(resError('Request body too large'), 413) };
    }
    if (c.req.raw.body !== null) {
      const bounded = await readBoundedStream(
        c.req.raw.body as ReadableStream<Uint8Array>,
        MAX_TRACK_BODY_BYTES
      );
      if (!bounded.ok) {
        return { ok: false, response: c.json(resError('Request body too large'), 413) };
      }
      bodyText = new TextDecoder().decode(bounded.bytes);
    }
  } catch (error) {
    // An upload that ends before completion surfaces here as a read error;
    // return a plain 400 instead of surfacing an internal failure.
    logger.warn('Attribution tracking request ended before completion', {
      error: error instanceof Error ? error.message : String(error),
      organization_id,
    });
    return { ok: false, response: c.json(resError('Invalid request payload'), 400) };
  }

  try {
    const body: unknown = bodyText === undefined ? {} : JSON.parse(bodyText);
    return { ok: true, payload: schema.parse(body) };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      response: c.json(resError('Invalid request payload:\n' + errMsg), 400),
    };
  }
}

app.post('/attributions/track', async c => {
  const user_id = c.get('user_id');
  const organization_id = c.get('organization_id');

  const parsed = await parseTrackBody(c, AttributionsTrackRequestBody, organization_id);
  if (!parsed.ok) return parsed.response;

  return trackAttribution(c, parsed.payload, user_id, organization_id);
});

async function trackAttribution(
  c: Context<HonoContext>,
  payload: AttributionsTrackRequestBody,
  user_id: string,
  organization_id: string
) {
  const env = c.env;

  const stub = getAttributionTrackerDO(env, {
    organization_id,
    project_id: payload.project_id,
    file_path: payload.file_path,
  });

  try {
    const result = await stub.trackAttribution({
      ...payload,
      user_id,
      organization_id,
    });

    return c.json(resSuccess(result));
  } catch (error) {
    console.error(error);
    logger.error('Failed to track attribution', {
      error: error instanceof Error ? error.message : String(error),
      organization_id,
      project_id: payload.project_id,
      branch: payload.branch,
      file_path: payload.file_path,
    });
    return c.json(resError('Failed to track attribution'), 500);
  }
}

app.use('/admin/*', adminAuthMiddleware);

// RFC 9728 protected-resource metadata, named by every STS and UTS challenge. One document serves
// both credential families on this origin: the STS document while UTS is off, the UTS document
// while STS is off, and both issuers and scope sets while both answer.
app.get(adminReceiver.metadataPath, async c => {
  const metadata = await attributionProtectedResourceMetadata(
    c.env,
    adminReceiver.stsProtectedResourceMetadata(adminReceiverEnv(c.env))
  );
  if (metadata === null) return c.json({ success: false, error: 'Not found' }, 404);
  return metadata;
});

adminPost(app, '/admin/attributions/track', async c => {
  const parsed = await parseTrackBody(c, AdminTrackAttributionRequest, 'admin');
  if (!parsed.ok) return parsed.response;

  const { user_id, organization_id, ...payload } = parsed.payload;
  const userOutcome = await c.env.ATTRIBUTION_TRACK_USER_RATE_LIMITER.limit({ key: user_id });
  if (!userOutcome.success) {
    return c.json(resError('Too many attribution requests, slow down'), 429);
  }
  const organizationOutcome = await c.env.ATTRIBUTION_TRACK_ORG_RATE_LIMITER.limit({
    key: organization_id,
  });
  if (!organizationOutcome.success) {
    return c.json(resError('Too many attribution requests, slow down'), 429);
  }

  return trackAttribution(c, payload, user_id, organization_id);
});

adminGet(app, '/admin/health', c => {
  return c.json(
    resSuccess({
      status: 'ok',
      timestamp: new Date().toISOString(),
    })
  );
});

adminGet(app, '/admin/attributions', async c => {
  const env = c.env;

  let params: AdminAttributionsQueryParams;
  try {
    const query = c.req.query();
    params = AdminAttributionsQueryParams.parse({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return c.json(resError('Invalid query parameters:\n' + errMsg), 400);
  }

  const target = {
    organization_id: params.organization_id,
    project_id: params.project_id,
    file_path: params.file_path,
  };
  const stub = getAttributionTrackerDO(env, target);

  try {
    const linesAddedByHash = await stub.getLinesAddedByHash(target, params.branch);
    return c.json(resSuccess({ lines_added: linesAddedByHash }));
  } catch (error) {
    console.error(error);
    logger.error('Failed to get attributions', {
      error: error instanceof Error ? error.message : String(error),
      ...params,
    });
    return c.json(resError('Failed to get attributions'), 500);
  }
});

adminGet(app, '/admin/attribution-events', async c => {
  const env = c.env;

  let params: AdminAttributionsQueryParams;
  try {
    const query = c.req.query();
    params = AdminAttributionsQueryParams.parse({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return c.json(resError('Invalid query parameters:\n' + errMsg), 400);
  }

  const target = {
    organization_id: params.organization_id,
    project_id: params.project_id,
    file_path: params.file_path,
  };
  const stub = getAttributionTrackerDO(env, target);

  try {
    const events = await stub.getAttributionEvents(target, params.branch);
    const validatedEvents = events.map(e => AttributionEventResponse.parse(e));
    return c.json(resSuccess({ events: validatedEvents }));
  } catch (error) {
    console.error(error);
    logger.error('Failed to get attribution events', {
      error: error instanceof Error ? error.message : String(error),
      ...params,
    });
    return c.json(resError('Failed to get attribution events'), 500);
  }
});

adminGet(app, '/admin/debug-data', async c => {
  const env = c.env;

  let params: AdminDebugDataQueryParams;
  try {
    const query = c.req.query();
    params = AdminDebugDataQueryParams.parse({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
      limit: query.limit || undefined,
      cursor: query.cursor ? (JSON.parse(query.cursor) as unknown) : undefined,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return c.json(resError('Invalid query parameters:\n' + errMsg), 400);
  }

  const target = {
    organization_id: params.organization_id,
    project_id: params.project_id,
    file_path: params.file_path,
  };
  const stub = getAttributionTrackerDO(env, target);

  try {
    const debugData = await stub.getDebugData(target, {
      branch: params.branch,
      limit: params.limit,
      cursor: params.cursor,
    });
    const doKey = attributionTrackerKey(target);
    return c.json(resSuccess({ doKey, ...debugData }));
  } catch (error) {
    console.error(error);
    logger.error('Failed to get debug data', {
      error: error instanceof Error ? error.message : String(error),
      ...params,
    });
    return c.json(resError('Failed to get debug data'), 500);
  }
});

adminDelete(app, '/admin/attribution/:id', async c => {
  const env = c.env;

  let params: AdminDeleteAttributionParams;
  try {
    const query = c.req.query();
    const id = c.req.param('id');
    params = AdminDeleteAttributionParams.parse({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      attribution_id: id,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return c.json(resError('Invalid parameters:\n' + errMsg), 400);
  }

  const target = {
    organization_id: params.organization_id,
    project_id: params.project_id,
    file_path: params.file_path,
  };
  const stub = getAttributionTrackerDO(env, target);

  try {
    const deleted = await stub.deleteAttribution(target, params.attribution_id);
    if (!deleted) {
      return c.json(resError('Attribution not found'), 404);
    }
    return c.json(resSuccess({ deleted: true, attribution_id: params.attribution_id }));
  } catch (error) {
    console.error(error);
    logger.error('Failed to delete attribution', {
      error: error instanceof Error ? error.message : String(error),
      ...params,
    });
    return c.json(resError('Failed to delete attribution'), 500);
  }
});

app.notFound(c => {
  return c.json({ success: false, error: 'Not found' }, 404);
});

app.onError((err, c) => {
  logger.error('Unhandled error', {
    error: err.message,
    stack: err.stack,
  });
  return c.json({ success: false, error: 'Internal server error' }, 500);
});

export default app;
