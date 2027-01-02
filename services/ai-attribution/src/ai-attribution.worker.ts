import { Hono, type Context } from 'hono';
import { useWorkersLogger } from 'workers-tagged-logger';
import { matchedRoutes } from 'hono/route';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  AttributionTrackerDO,
  attributionTrackerKey,
  getAttributionTrackerDO,
  type AttributionTarget,
} from './dos/AttributionTracker.do';
import { logger } from './util/logger';
import { parseTraceContext, runWithTraceContext, traceLogFields, type TraceContext } from './trace';
import {
  classifyDurableObjectFailure,
  redactErrorForLog,
  resError,
  resSuccess,
} from '@kilocode/worker-utils';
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
  AdminAttributionEventsQueryParams,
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
    // The validated inbound W3C trace context, when the caller supplied one.
    trace_context: TraceContext | undefined;
  };
};

type LoggedOperation =
  | 'read_track_body'
  | 'track_attribution'
  | 'get_attributions'
  | 'get_attribution_events'
  | 'get_debug_data'
  | 'delete_attribution'
  | 'unhandled_error';

const UNKNOWN_ERROR_CLASS = 'UnknownError';
const UNKNOWN_ERROR_CODE = 'UnknownErrorCode';
const UNKNOWN_ROUTE = 'unknown';
const UNKNOWN_METHOD = 'OTHER';

const KNOWN_ERROR_CLASSES = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'ZodError',
]);

const KNOWN_ERROR_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
  'SQLITE_NOTADB',
  'SQLITE_CONSTRAINT',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_ERROR',
  'SQLITE_MISUSE',
  'SQLITE_READONLY',
  'SQLITE_TOOBIG',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ABORT_ERR',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const KNOWN_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);

function errorLogFields(error: unknown): {
  error: string;
  stack: string | undefined;
  errorClass: string;
  errorCode: string;
} {
  const { error: message, stack } = redactErrorForLog(error);
  const errorClass =
    (error instanceof Error || error instanceof DOMException) && KNOWN_ERROR_CLASSES.has(error.name)
      ? error.name
      : UNKNOWN_ERROR_CLASS;
  const errorCode =
    classifyDurableObjectFailure(error) ??
    (() => {
      if (!(error instanceof Error)) return UNKNOWN_ERROR_CODE;
      const code = (error as { code?: unknown }).code;
      return typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : UNKNOWN_ERROR_CODE;
    })();
  return { error: message, stack, errorClass, errorCode };
}

function routeForLog(c: Context<HonoContext>): string {
  try {
    const route = matchedRoutes(c).at(-1)?.path;
    return route?.startsWith('/') ? route : UNKNOWN_ROUTE;
  } catch {
    return UNKNOWN_ROUTE;
  }
}

function methodForLog(method: string): string {
  const upperMethod = method.toUpperCase();
  return KNOWN_HTTP_METHODS.has(upperMethod) ? upperMethod : UNKNOWN_METHOD;
}

const app = new Hono<HonoContext>();

app.use('*', useWorkersLogger('ai-attribution'));

app.use('*', async (c, next) => {
  const traceContext = parseTraceContext(c.req.raw.headers);
  c.set('trace_context', traceContext);
  return await runWithTraceContext(traceContext, () => next());
});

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
      ...traceLogFields(c.get('trace_context')),
      ...errorLogFields(error),
      operation: 'read_track_body',
      statusCode: 400,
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
    logger.error('Failed to track attribution', {
      ...traceLogFields(c.get('trace_context')),
      ...errorLogFields(error),
      operation: 'track_attribution',
      statusCode: 500,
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

function parseAdminQuery<T>(
  c: Context<HonoContext>,
  schema: { parse: (value: unknown) => T },
  buildInput: (query: Record<string, string>) => unknown,
  errorPrefix: 'Invalid query parameters:\n' | 'Invalid parameters:\n'
): { ok: true; params: T } | { ok: false; response: Response } {
  try {
    return { ok: true, params: schema.parse(buildInput(c.req.query())) };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return { ok: false, response: c.json(resError(errorPrefix + errMsg), 400) };
  }
}

function adminAttributionTarget(params: AttributionTarget): AttributionTarget {
  return {
    organization_id: params.organization_id,
    project_id: params.project_id,
    file_path: params.file_path,
  };
}

async function runAdminTracker(
  c: Context<HonoContext>,
  params: AttributionTarget,
  failureMessage: string,
  operation: LoggedOperation,
  action: (
    stub: ReturnType<typeof getAttributionTrackerDO>,
    target: AttributionTarget
  ) => Promise<Response>
): Promise<Response> {
  const target = adminAttributionTarget(params);
  const stub = getAttributionTrackerDO(c.env, target);

  try {
    return await action(stub, target);
  } catch (error) {
    logger.error(failureMessage, {
      ...traceLogFields(c.get('trace_context')),
      ...errorLogFields(error),
      operation,
      statusCode: 500,
      ...params,
    });
    return c.json(resError(failureMessage), 500);
  }
}

adminGet(app, '/admin/attributions', async c => {
  const parsed = parseAdminQuery(
    c,
    AdminAttributionsQueryParams,
    query => ({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
    }),
    'Invalid query parameters:\n'
  );
  if (!parsed.ok) return parsed.response;
  const { params } = parsed;

  return runAdminTracker(
    c,
    params,
    'Failed to get attributions',
    'get_attributions',
    async (stub, target) => {
      const linesAddedByHash = await stub.getLinesAddedByHash(target, params.branch);
      return c.json(resSuccess({ lines_added: linesAddedByHash }));
    }
  );
});

adminGet(app, '/admin/attribution-events', async c => {
  const parsed = parseAdminQuery(
    c,
    AdminAttributionEventsQueryParams,
    query => ({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
      limit: query.limit || undefined,
      cursor: query.cursor ? (JSON.parse(query.cursor) as unknown) : undefined,
    }),
    'Invalid query parameters:\n'
  );
  if (!parsed.ok) return parsed.response;
  const { params } = parsed;
  const paginated = params.limit !== undefined || params.cursor !== undefined;

  return runAdminTracker(
    c,
    params,
    'Failed to get attribution events',
    'get_attribution_events',
    async (stub, target) => {
      if (paginated) {
        const page = await stub.getAttributionEventsPage(target, {
          branch: params.branch,
          limit: params.limit,
          cursor: params.cursor,
        });
        const validatedEvents = page.events.map(e => AttributionEventResponse.parse(e));
        return c.json(resSuccess({ events: validatedEvents, nextCursor: page.nextCursor }));
      }

      const events = await stub.getAttributionEvents(target, params.branch);
      const validatedEvents = events.map(e => AttributionEventResponse.parse(e));
      return c.json(resSuccess({ events: validatedEvents }));
    }
  );
});

adminGet(app, '/admin/debug-data', async c => {
  const parsed = parseAdminQuery(
    c,
    AdminDebugDataQueryParams,
    query => ({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      branch: query.branch || undefined,
      limit: query.limit || undefined,
      cursor: query.cursor ? (JSON.parse(query.cursor) as unknown) : undefined,
    }),
    'Invalid query parameters:\n'
  );
  if (!parsed.ok) return parsed.response;
  const { params } = parsed;

  return runAdminTracker(
    c,
    params,
    'Failed to get debug data',
    'get_debug_data',
    async (stub, target) => {
      const debugData = await stub.getDebugData(target, {
        branch: params.branch,
        limit: params.limit,
        cursor: params.cursor,
      });
      const doKey = attributionTrackerKey(target);
      return c.json(resSuccess({ doKey, ...debugData }));
    }
  );
});

adminDelete(app, '/admin/attribution/:id', async c => {
  const parsed = parseAdminQuery(
    c,
    AdminDeleteAttributionParams,
    query => ({
      organization_id: query.organization_id,
      project_id: query.project_id,
      file_path: query.file_path,
      attribution_id: c.req.param('id'),
    }),
    'Invalid parameters:\n'
  );
  if (!parsed.ok) return parsed.response;
  const { params } = parsed;

  return runAdminTracker(
    c,
    params,
    'Failed to delete attribution',
    'delete_attribution',
    async (stub, target) => {
      const deleted = await stub.deleteAttribution(target, params.attribution_id);
      if (!deleted) {
        return c.json(resError('Attribution not found'), 404);
      }
      return c.json(resSuccess({ deleted: true, attribution_id: params.attribution_id }));
    }
  );
});

app.notFound(c => {
  return c.json({ success: false, error: 'Not found' }, 404);
});

app.onError((err, c) => {
  logger.error('Unhandled error', {
    ...traceLogFields(c.get('trace_context')),
    ...errorLogFields(err),
    operation: 'unhandled_error',
    statusCode: 500,
    route: routeForLog(c),
    method: methodForLog(c.req.method),
  });
  return c.json({ success: false, error: 'Internal server error' }, 500);
});

export default app;
