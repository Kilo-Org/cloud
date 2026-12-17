import { releaseHealth } from './release-health.js';
import type { Hono } from 'hono';
import { awsStackProxyInstallationIdSchema } from '@kilocode/worker-utils/aws-stack-proxy';
import type { HonoContext } from '../hono-context.js';

/** The stack proxy's only entry point. It proves its instance role inside the link, not here. */
export function registerAwsStackProxyRoute(app: Hono<HonoContext>): void {
  app.post('/internal/aws-stack-proxy/health', releaseHealth);
  app.get('/aws-stack-proxy/:installationId/link', async context => {
    const installationId = awsStackProxyInstallationIdSchema.safeParse(
      context.req.param('installationId')
    );
    if (!installationId.success) return new Response('Not found', { status: 404 });
    if (context.req.header('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response('Expected WebSocket upgrade', { status: 426 });
    return context.env.AWS_STACK_PROXY.getByName(installationId.data).fetch(context.req.raw);
  });
}
