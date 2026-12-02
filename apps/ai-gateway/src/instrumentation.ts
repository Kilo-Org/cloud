import { captureRequestError } from '@sentry/nextjs';
import { GATEWAY_PRODUCTION_SECRET_NAMES } from '@kilocode/web-shared/lib/ai-gateway/production-secret-names';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeInstrumentation } =
      await import('@kilocode/web-shared/lib/observability/node-instrumentation');
    registerNodeInstrumentation('kilocode-ai-gateway');
    // Install only in Node; the runtime secret transport uses Node APIs.
    const { installSelectedSecretRead } =
      await import('@kilocode/web-shared/lib/sts-secret-reader');
    installSelectedSecretRead(GATEWAY_PRODUCTION_SECRET_NAMES, { requireCompleteBundle: true });
    // Names this app in `x-kilo-caller` on every Bouncer call; BOUNCER_CLIENT_AUTH is checked per
    // call (`bouncer/sts-auth.ts`), and unset sends the legacy key alone. The scopes come from
    // `BOUNCER_APP_SCOPES`, which a test keeps equal to the production grant of `ai-gateway.yaml`.
    const { installBouncerAuth } = await import('@kilocode/web-shared/lib/bouncer/sts-auth');
    installBouncerAuth('kilocode-ai-gateway');
    // The credential of the shared auto-routing clients: only this app's switches
    // (`auto-routing-gateway-sender.ts`), resolved once here, when the sender is built.
    const [{ installAutoRoutingSender }, { createGatewayAutoRoutingSender }] = await Promise.all([
      import('@kilocode/web-shared/lib/ai-gateway/auto-routing-sender'),
      import('@kilocode/web-shared/lib/ai-gateway/auto-routing-gateway-sender'),
    ]);
    installAutoRoutingSender(createGatewayAutoRoutingSender());
  }
}

export const onRequestError = captureRequestError;
