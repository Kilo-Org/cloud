import { startupFailureReportSchema } from '../sandbox-control/startup-failure.js';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { logger } from '../logger.js';
import type { HonoContext } from '../hono-context.js';
import { declaredLength, readBoundedBytes } from '../sandbox-control/sandbox-transfer-http.js';
import {
  environmentBuildEventsSchema,
  environmentBuildResultSchema,
} from '../shared/environment-build-protocol.js';
import type { RunnerAuth, RunnerRefusal } from './coordinator.js';
import { parseRunnerBearer, verifyRunnerCredential } from './runner-credential.js';

/**
 * The build-specific control endpoint (plan: "The runner uses a build-specific
 * authenticated control endpoint"). Each request carries the signed runner
 * credential; the path must name the same environment and build, and the
 * coordinator checks the allocation and derived credential before acting. A
 * session credential can never pass here, and this route never reaches a
 * Sandbox DO.
 */

const MAX_BODY_BYTES = 256 * 1024;
const idSchema = z.string().uuid();

export const ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG = 'environment_build_secret_read_failed';

type RunnerContext = Context<HonoContext>;

function refusalResponse(c: RunnerContext, refusal: RunnerRefusal): Response {
  switch (refusal.refused) {
    case 'unauthorized':
      return c.json({ error: 'unauthorized' }, 401);
    case 'gone':
      return c.json({ error: 'build is not running' }, 410);
    case 'unavailable':
      return c.json({ error: 'temporarily unavailable' }, 503);
  }
}

async function authenticate(c: RunnerContext): Promise<RunnerAuth | Response> {
  const environmentId = idSchema.safeParse(c.req.param('environmentId'));
  const buildId = idSchema.safeParse(c.req.param('buildId'));
  if (!environmentId.success || !buildId.success) return c.json({ error: 'not found' }, 404);
  const token = parseRunnerBearer(c.req.header('authorization') ?? null);
  if (token === null) return c.json({ error: 'unauthorized' }, 401);
  let secret: string;
  try {
    secret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
  } catch (error) {
    const failure = secretReadFailure(error);
    logger
      .withFields({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        stage: 'secret_read',
        environmentId: environmentId.data,
        buildId: buildId.data,
        secretReason: failure?.reason ?? 'unclassified',
        retryable: failure?.retryable ?? false,
        errorClass: error instanceof Error ? error.name : typeof error,
      })
      .error('Environment build runner authentication failed');
    return c.json({ error: 'temporarily unavailable' }, 503);
  }
  if (!secret) {
    logger
      .withFields({
        logTag: ENVIRONMENT_BUILD_SECRET_READ_FAILED_LOG_TAG,
        stage: 'secret_read',
        environmentId: environmentId.data,
        buildId: buildId.data,
        secretReason: 'empty',
        retryable: false,
        errorClass: 'EmptySecret',
      })
      .error('Environment build runner authentication failed');
    return c.json({ error: 'temporarily unavailable' }, 503);
  }
  const claims = verifyRunnerCredential(token, secret);
  if (claims === null) return c.json({ error: 'unauthorized' }, 401);
  if (claims.environmentId !== environmentId.data || claims.buildId !== buildId.data) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  return {
    environmentId: claims.environmentId,
    buildId: claims.buildId,
    allocationId: claims.allocationId,
    credential: claims.credential,
  };
}

async function readJson(c: RunnerContext): Promise<unknown> {
  const declared = declaredLength(c.req.header('content-length'));
  if (declared === 'invalid' || (declared !== undefined && declared > MAX_BODY_BYTES)) {
    throw new Error('body too large');
  }
  const bytes = await readBoundedBytes(c.req.raw, MAX_BODY_BYTES);
  if (bytes === undefined) throw new Error('body too large');
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function coordinator(c: RunnerContext, environmentId: string) {
  return c.env.ENVIRONMENT_BUILD.getByName(environmentId);
}

export function registerEnvironmentBuildRoutes(app: Hono<HonoContext>): void {
  app.post('/environment-build/:environmentId/:buildId/retire-scm', async c => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    const reply = await coordinator(c, auth.environmentId).runnerRetireScm(auth);
    if (reply !== 'ok') return refusalResponse(c, reply);
    return c.json({ ok: true }, 200, { 'cache-control': 'no-store' });
  });
  app.post('/environment-build/:environmentId/:buildId/startup-failure', async c => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    let report;
    try {
      report = startupFailureReportSchema.parse(await readJson(c));
    } catch {
      return c.json({ error: 'invalid startup report' }, 400);
    }
    if (report.allocationId !== auth.allocationId) return c.json({ error: 'unauthorized' }, 401);
    const reply = await coordinator(c, auth.environmentId).runnerStartupFailure(auth, report.code);
    if (reply !== 'ok') return refusalResponse(c, reply);
    return c.json({ ok: true });
  });

  app.get('/environment-build/:environmentId/:buildId/input', async c => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    const reply = await coordinator(c, auth.environmentId).runnerInput(auth);
    if ('refused' in reply) return refusalResponse(c, reply);
    return c.json(reply, 200, { 'cache-control': 'no-store' });
  });

  app.post('/environment-build/:environmentId/:buildId/events', async c => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    let events;
    try {
      events = environmentBuildEventsSchema.parse(await readJson(c));
    } catch {
      return c.json({ error: 'invalid events' }, 400);
    }
    const reply = await coordinator(c, auth.environmentId).runnerEvents(auth, events);
    if ('refused' in reply) return refusalResponse(c, reply);
    return c.json(reply);
  });

  app.post('/environment-build/:environmentId/:buildId/result', async c => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    let result;
    try {
      result = environmentBuildResultSchema.parse(await readJson(c));
    } catch {
      return c.json({ error: 'invalid result' }, 400);
    }
    const reply = await coordinator(c, auth.environmentId).runnerResult(auth, result);
    if (reply !== 'ok') return refusalResponse(c, reply);
    return c.json({ ok: true });
  });
}
