import { captureRequestError } from '@sentry/nextjs';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeInstrumentation } =
      await import('@kilocode/web-shared/lib/observability/node-instrumentation');
    registerNodeInstrumentation('kilocode-app');
    // The STS reader uses Node APIs; keep it out of the separately built Edge instrumentation.
    const { installWebRuntimeSecrets } = await import('./runtime-secrets');
    installWebRuntimeSecrets();
    // Names this app in `x-kilo-caller` on every Bouncer call and sends the route's STS token,
    // the only Bouncer credential (`bouncer/sts-auth.ts`). The scopes come from
    // `BOUNCER_APP_SCOPES`, generated from the production grant of `web.yaml` by
    // `services/sts/scripts/compile-policies.mjs`.
    const { installBouncerAuth } = await import('@kilocode/web-shared/lib/bouncer/sts-auth');
    installBouncerAuth('kilocode-app');
    // The credential of the shared auto-routing clients: only this app's switches
    // (`src/lib/auto-routing-sender.ts`), resolved once here, when the sender is built.
    const [{ installAutoRoutingSender }, { createWebAutoRoutingSender }] = await Promise.all([
      import('@kilocode/web-shared/lib/ai-gateway/auto-routing-sender'),
      import('./lib/auto-routing-sender'),
    ]);
    installAutoRoutingSender(createWebAutoRoutingSender());
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('../sentry.edge.config');
  }
}

export const onRequestError = captureRequestError;
