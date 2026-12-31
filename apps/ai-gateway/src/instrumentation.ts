import { captureRequestError } from '@sentry/nextjs';
import {
  GATEWAY_OPTIONAL_SECRET_NAMES,
  GATEWAY_PRODUCTION_SECRET_NAMES,
} from '@kilocode/web-shared/lib/ai-gateway/production-secret-names';

export async function register() {
  if (process.env.VERCEL_TARGET_ENV === 'staging') {
    throw new Error('The staging Vercel target is retired and cannot start.');
  }
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeInstrumentation } =
      await import('@kilocode/web-shared/lib/observability/node-instrumentation');
    registerNodeInstrumentation('kilocode-ai-gateway');
    // Install only in Node; the runtime secret transport uses Node APIs.
    const { installStsSecretRead } = await import('@kilocode/web-shared/lib/sts-secret-reader');
    installStsSecretRead(GATEWAY_PRODUCTION_SECRET_NAMES, {
      requireCompleteBundle: true,
      optionalNames: GATEWAY_OPTIONAL_SECRET_NAMES,
    });
    // Names this app in `x-kilo-caller` on every Bouncer call and sends the route's STS token,
    // the only Bouncer credential (`bouncer/sts-auth.ts`). The scopes come from
    // `BOUNCER_APP_SCOPES`, generated from the production grant of `ai-gateway.yaml` by
    // `services/sts/scripts/compile-policies.mjs`.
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
