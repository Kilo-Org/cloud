import type { Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { RUNTIME_ARTIFACT_HTTP_PREFIX, SHA256_PATTERN } from './runtime-release.js';
import { runtimeArtifactObjectKey } from './runtime-artifact-keys.js';
import { validateRuntimeArtifactGrant } from './runtime-artifact-grant.js';
import { describeStorageError } from './storage-failure.js';

export const RUNTIME_ARTIFACT_READ_FAILED_LOG_TAG = 'cloud_agent_runtime_artifact_read_failed';

export function registerRuntimeArtifactRoutes(app: Hono<HonoContext>): void {
  app.get(`${RUNTIME_ARTIFACT_HTTP_PREFIX}:sha256`, async c => {
    let signingSecret: string;
    try {
      signingSecret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
    } catch (error) {
      const failure = secretReadFailure(error);
      logger
        .withFields({
          logTag: RUNTIME_ARTIFACT_READ_FAILED_LOG_TAG,
          stage: 'secret_read',
          secretReason: failure?.reason ?? 'unclassified',
          retryable: failure?.retryable ?? false,
        })
        .error('Runtime artifact read failed');
      return c.text('Authentication unavailable', 503);
    }
    // The bootstrap retries 5xx responses; 401 is a permanent startup failure.
    if (!signingSecret) return c.text('Authentication unavailable', 503);
    const grant = validateRuntimeArtifactGrant(
      c.req.header('Authorization') ?? null,
      signingSecret
    );
    if (!grant) return c.text('Unauthorized', 401);
    const hash = c.req.param('sha256');
    if (!SHA256_PATTERN.test(hash)) return c.text('Not found', 404);
    if (!grant.hashes.includes(hash)) return c.text('Forbidden', 403);
    if (!c.env.RUNTIME_RELEASE_BUCKET) return c.text('Artifact storage unavailable', 503);
    try {
      const object = await c.env.RUNTIME_RELEASE_BUCKET.get(runtimeArtifactObjectKey(hash));
      if (!object) return c.text('Not found', 404);
      return new Response(object.body, {
        headers: {
          'Content-Type': 'application/zstd',
          'Content-Length': String(object.size),
          'Cache-Control': 'no-store',
        },
      });
    } catch (error) {
      logger
        .withFields({
          logTag: RUNTIME_ARTIFACT_READ_FAILED_LOG_TAG,
          stage: 'object_read',
          ...describeStorageError(error),
        })
        .error('Runtime artifact read failed');
      return c.text('Artifact storage unavailable', 503);
    }
  });
}
