import { loadEnvironmentBuildInput } from '@kilocode/cloud-agent-profile';
import {
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildRequestResultSchema,
  environmentBuildStatusSchema,
  environmentBuildSummarySchema,
} from '../shared/environment-build-status.js';
import { resolveEnvironmentBuildTarget } from '../environment-build/target.js';
import { requestContext } from '../request-context.js';
import { admitEnvironmentBuildTarget, assertBillableBalance } from './admission.js';
import { configDb, mapConfigServiceFailure } from './config-support.js';
import {
  requestEnvironmentBuildBodySchema,
  environmentBuildLogsQuerySchema,
} from './config-schemas.js';
import { requireEnvironmentAccess } from './environments.js';
import { V1Failure, invalid, notFound, parseBody, parseQuery, readJsonBody } from './errors.js';
import { claimIdempotency, readIdempotencyKey, replayResponse } from './idempotency.js';
import { json, requireAuth, type V1Handler } from './http.js';

const BUILD_BODY_BYTES = 64 * 1024;
const BUILD_CLAIM_MS = 2 * 60_000;

function buildIdOf(c: { req: { param(name: string): string | undefined } }): string {
  return c.req.param('buildId') ?? '';
}

/** A build id is the coordinator's immutable UUID; anything else names no build. */
function isBuildId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Manual environment builds from the `/v1` surface. The caller is admitted before the
 * coordinator records anything: a rollout/role refusal, an unready BYOC connection, an
 * unentitled managed builder and the $1 balance check all fail before a builder can start.
 * The coordinator resolves the target again; the admitted provider is passed with the
 * request so a configuration change between admission and the build record refuses it.
 */
export const environmentBuildHandlers = {
  'POST /v1/environments/:id/builds': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const body = parseBody(
      requestEnvironmentBuildBodySchema,
      await readJsonBody(c.req.raw, BUILD_BODY_BYTES)
    );
    const key = readIdempotencyKey(c.req.raw);
    if (key === null) {
      throw invalid(
        'idempotency_key_required',
        'An Idempotency-Key header is required to request a build'
      );
    }
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const claim = await claimIdempotency(c.env, {
      userId: auth.principal.userId,
      orgId: auth.principal.orgId,
      operation: 'environments.builds',
      parentId: id,
      key,
      intent: { expectedRevision: body.expectedRevision },
      activeForMs: BUILD_CLAIM_MS,
    });
    if (claim.kind === 'replay') {
      // The first accepted answer carries the immutable build id; a replay must serve the same
      // Location so a client that lost the response can follow it.
      return replayResponse(
        claim,
        claim.status === 202 && claim.resourceId !== null
          ? `/v1/environments/${id}/builds/${claim.resourceId}`
          : undefined
      );
    }
    try {
      await assertBillableBalance(c.env, auth.token, auth.principal.orgId);
      const database = configDb(c.env);
      const input = await loadEnvironmentBuildInput(database, id).catch(mapConfigServiceFailure);
      if (input === null) throw notFound('No such environment');
      const target = await resolveEnvironmentBuildTarget({
        env: c.env,
        ctx: requestContext(c),
        db: database,
        reference: input.reference,
        repoFullName: input.repoFullName,
        commands: input.commands,
        sandboxAllocation: input.sandboxAllocation,
        egressMode: input.egressMode,
      });
      if (!target.ok) {
        throw new V1Failure(
          409,
          'build_unsupported',
          target.reason ?? 'The environment cannot build a snapshot'
        );
      }
      await admitEnvironmentBuildTarget(c.env, auth.principal, target.target);
      const result = environmentBuildRequestResultSchema.parse(
        await c.env.ENVIRONMENT_BUILD.getByName(id).requestBuild({
          environmentId: id,
          owner: reference.owner,
          expectedRevision: body.expectedRevision,
          requestId: claim.resourceId,
          trigger: 'manual',
          actorUserId: auth.principal.userId,
          expectedProvider: target.target.provider,
        })
      );
      const status = result.status === 'accepted' ? 202 : 409;
      await claim.complete({
        status,
        body: result,
        ...(result.status === 'accepted' ? { resourceId: result.buildId } : {}),
      });
      return json(
        result,
        status,
        result.status === 'accepted'
          ? { location: `/v1/environments/${id}/builds/${result.buildId}` }
          : {}
      );
    } catch (error) {
      await claim.fail();
      throw error;
    }
  },

  'GET /v1/environments/:id/builds/current': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'read');
    const status = await c.env.ENVIRONMENT_BUILD.getByName(id).status({
      environmentId: id,
      owner: reference.owner,
      configurationRevision: reference.configurationRevision,
    });
    return json(environmentBuildStatusSchema.parse(status));
  },

  'GET /v1/environments/:id/builds/:buildId': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const buildId = buildIdOf(c);
    // The literal `current` route is registered first; this route only reads a real id.
    if (!isBuildId(buildId)) throw notFound('No such build');
    await requireEnvironmentAccess(c.env, auth, id, 'read');
    const build = await c.env.ENVIRONMENT_BUILD.getByName(id).build({
      environmentId: id,
      buildId,
    });
    if (build === null) throw notFound('No such build');
    return json(environmentBuildSummarySchema.parse(build));
  },

  'GET /v1/environments/:id/builds/:buildId/logs': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const query = parseQuery(environmentBuildLogsQuerySchema, new URL(c.req.url));
    const logs = await c.env.ENVIRONMENT_BUILD.getByName(id).logs({
      environmentId: id,
      buildId: buildIdOf(c),
      cursor: query.cursor,
      limit: query.limit,
    });
    if (logs === null) throw notFound('No such build');
    return json(environmentBuildLogsSchema.parse(logs));
  },

  'POST /v1/environments/:id/builds/:buildId/cancel': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const result = await c.env.ENVIRONMENT_BUILD.getByName(id).cancel({
      environmentId: id,
      buildId: buildIdOf(c),
    });
    return json(environmentBuildCancelResultSchema.parse(result));
  },
} satisfies Readonly<
  Record<
    | 'POST /v1/environments/:id/builds'
    | 'GET /v1/environments/:id/builds/current'
    | 'GET /v1/environments/:id/builds/:buildId'
    | 'GET /v1/environments/:id/builds/:buildId/logs'
    | 'POST /v1/environments/:id/builds/:buildId/cancel',
    V1Handler
  >
>;

export type EnvironmentBuildHandlers = typeof environmentBuildHandlers;
