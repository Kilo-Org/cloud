import { getPgDb } from '../db/pg.js';
import { loadEnvironmentBuildInput } from '@kilocode/cloud-agent-profile';
import type { EnvironmentBuildRequestResult } from '../shared/environment-build-status.js';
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
import { isUuid, mapConfigServiceFailure } from './config-support.js';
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

/**
 * Manual environment builds from the `/v1` surface. The caller is admitted before the
 * coordinator records anything: a rollout/role refusal, an unready BYOC connection and an
 * unentitled managed builder fail before the ensure balance requirement, and the coordinator
 * resolves the target again; the admitted provider is passed with the request so a
 * configuration change between admission and the build record refuses it. Exempt and admitted
 * shadow managed builders skip the compute balance because neither writes a compute charge.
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
    const environmentId = reference.environmentId;
    const claim = await claimIdempotency(c.env, {
      userId: auth.principal.userId,
      orgId: auth.principal.orgId,
      operation: 'environments.builds',
      parentId: environmentId,
      key,
      intent: { expectedRevision: body.expectedRevision },
      activeForMs: BUILD_CLAIM_MS,
    });
    const builds = c.env.ENVIRONMENT_BUILD.getByName(environmentId);
    if (claim.kind === 'replay') {
      // The first accepted answer carries the immutable build id; a replay serves the same
      // Location. History pruning can remove that build, so a replay never advertises a dead id.
      if (claim.status === 202 && claim.resourceId !== null) {
        const existing = await builds.build({ environmentId, buildId: claim.resourceId });
        if (existing === null) throw notFound('No such build');
        return replayResponse(
          claim,
          `/v1/environments/${environmentId}/builds/${claim.resourceId}`
        );
      }
      return replayResponse(claim);
    }
    try {
      // A ledger claim whose acknowledgement was lost already accepted (or coalesced) a build.
      // Recover that build before fresh balance and target admission.
      const recovered = await builds.acceptedBuild({
        environmentId,
        requestId: claim.resourceId,
      });
      // An accepted request whose build was pruned answers 404; fresh admission must not run.
      if (recovered.kind === 'pruned') throw notFound('No such build');
      if (recovered.kind === 'accepted') {
        const body = { status: 'accepted' as const, buildId: recovered.buildId, created: false };
        await claim.complete({ status: 202, body, resourceId: recovered.buildId });
        // History pruning during the claim write must not advertise a dead build id.
        const existing = await builds.build({ environmentId, buildId: recovered.buildId });
        if (existing === null) throw notFound('No such build');
        return json(body, 202, {
          location: `/v1/environments/${environmentId}/builds/${recovered.buildId}`,
        });
      }
      const database = getPgDb(c.env);
      const input = await loadEnvironmentBuildInput(database, environmentId).catch(
        mapConfigServiceFailure
      );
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
      const targetAdmission = await admitEnvironmentBuildTarget(
        c.env,
        auth.principal,
        target.target
      );
      if (!targetAdmission.skipComputeBalance) {
        await assertBillableBalance(c.env, auth.token, auth.principal.orgId);
      }
      const result = environmentBuildRequestResultSchema.parse(
        await builds.requestBuild({
          environmentId,
          owner: reference.owner,
          expectedRevision: body.expectedRevision,
          requestId: claim.resourceId,
          trigger: 'manual',
          actorUserId: auth.principal.userId,
          expectedTarget: target.target,
          admission: 'sandbox_v1',
        })
      );
      if (result.status !== 'accepted') throw buildRefusal(result);
      await claim.complete({ status: 202, body: result, resourceId: result.buildId });
      return json(result, 202, {
        location: `/v1/environments/${environmentId}/builds/${result.buildId}`,
      });
    } catch (error) {
      await claim.fail();
      throw error;
    }
  },

  'GET /v1/environments/:id/builds/current': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'read');
    const environmentId = reference.environmentId;
    const status = await c.env.ENVIRONMENT_BUILD.getByName(environmentId).status({
      environmentId,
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
    if (!isUuid(id)) throw notFound('No such environment');
    if (!isUuid(buildId)) throw notFound('No such build');
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'read');
    const environmentId = reference.environmentId;
    const build = await c.env.ENVIRONMENT_BUILD.getByName(environmentId).build({
      environmentId,
      buildId,
    });
    if (build === null) throw notFound('No such build');
    return json(environmentBuildSummarySchema.parse(build));
  },

  'GET /v1/environments/:id/builds/:buildId/logs': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const buildId = buildIdOf(c);
    if (!isUuid(id)) throw notFound('No such environment');
    if (!isUuid(buildId)) throw notFound('No such build');
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const environmentId = reference.environmentId;
    const query = parseQuery(environmentBuildLogsQuerySchema, new URL(c.req.url));
    const logs = await c.env.ENVIRONMENT_BUILD.getByName(environmentId).logs({
      environmentId,
      buildId,
      cursor: query.cursor,
      limit: query.limit,
    });
    if (logs === null) throw notFound('No such build');
    return json(environmentBuildLogsSchema.parse(logs));
  },

  'POST /v1/environments/:id/builds/:buildId/cancel': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const buildId = buildIdOf(c);
    if (!isUuid(id)) throw notFound('No such environment');
    if (!isUuid(buildId)) throw notFound('No such build');
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const environmentId = reference.environmentId;
    const result = await c.env.ENVIRONMENT_BUILD.getByName(environmentId).cancel({
      environmentId,
      buildId,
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

/** The public refusal of a build the coordinator would not accept, with a stable code. */
function buildRefusal(
  result: Exclude<EnvironmentBuildRequestResult, { status: 'accepted' }>
): V1Failure {
  if (result.status === 'conflict') {
    switch (result.reason) {
      case 'build_in_progress':
        return new V1Failure(409, 'build_in_progress', 'Another build is in progress', {
          details: { buildId: result.buildId },
        });
      case 'revision_changed':
        return new V1Failure(
          409,
          'build_revision_changed',
          'The environment configuration changed'
        );
      case 'cleanup_pending':
        return new V1Failure(409, 'build_cleanup_pending', 'The previous build is cleaning up', {
          details: { buildId: result.buildId },
        });
    }
  }
  switch (result.reason) {
    case 'not_found':
      return new V1Failure(404, 'not_found', 'No such environment');
    case 'unsupported_provider':
      return new V1Failure(409, 'build_unsupported', 'The environment cannot build a snapshot');
    case 'repository_unauthorized':
      return new V1Failure(
        409,
        'build_repository_unauthorized',
        'The repository is not authorized for this build'
      );
    case 'billing_blocked':
      return new V1Failure(409, 'build_billing_blocked', 'The build was refused for billing');
    case 'container_limit_reached':
      return new V1Failure(
        409,
        'build_container_limit_reached',
        'The build compute is at its limit'
      );
    default:
      return new V1Failure(409, `build_${result.reason}`, 'The build was refused', {
        details: { reason: result.reason },
      });
  }
}

export type EnvironmentBuildHandlers = typeof environmentBuildHandlers;
