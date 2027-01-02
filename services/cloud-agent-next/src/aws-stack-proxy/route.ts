import { releaseHealth } from './release-health.js';
import type { Hono } from 'hono';
import {
  AWS_STACK_PROXY_LINK_PATH_PREFIX,
  AWS_STACK_PROXY_LINK_PATH_SUFFIX,
  AWS_STACK_PROXY_RELEASE_HEALTH_PATH,
  awsStackProxyInstallationIdSchema,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { HonoContext } from '../hono-context.js';

/**
 * Registers both stack proxy routes:
 * - `POST /internal/aws-stack-proxy/health`: production-only; requires a GitHub Actions OIDC
 *   bearer JWT from the release workflow, validated by `releaseHealth`.
 * - `GET /aws-stack-proxy/:installationId/link`: validates the installation ID and WebSocket
 *   upgrade, then forwards to the Durable Object without HTTP-boundary authentication. The proxy
 *   proves its instance role inside the WebSocket link, not in this route handler.
 */
export function registerAwsStackProxyRoute(app: Hono<HonoContext>): void {
  app.post(AWS_STACK_PROXY_RELEASE_HEALTH_PATH, releaseHealth);
  app.get(
    `${AWS_STACK_PROXY_LINK_PATH_PREFIX}:installationId${AWS_STACK_PROXY_LINK_PATH_SUFFIX}`,
    async context => {
      const installationId = awsStackProxyInstallationIdSchema.safeParse(
        context.req.param('installationId')
      );
      if (!installationId.success) return new Response('Not found', { status: 404 });
      if (context.req.header('Upgrade')?.toLowerCase() !== 'websocket')
        return new Response('Expected WebSocket upgrade', { status: 426 });
      return context.env.AWS_STACK_PROXY.getByName(installationId.data).fetch(context.req.raw);
    }
  );
}
