import { captureRequestError } from '@sentry/nextjs';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeInstrumentation } =
      await import('@kilocode/web-shared/lib/observability/node-instrumentation');
    registerNodeInstrumentation('kilocode-ai-gateway');
    // Install only in Node; the runtime secret transport uses Node APIs.
    const { installSelectedSecretRead } =
      await import('@kilocode/web-shared/lib/sts-secret-reader');
    installSelectedSecretRead(
      [
        'AI_GATEWAY_PROVIDER_API_KEY',
        'AUTO_ROUTING_DECISION_SECRET',
        'BYOK_KMS_SERVICE_TOKEN',
        'CLAUDE_FEDERATION_PRIVATE_KEY',
        'CREDIT_CATEGORIES_ENCRYPTION_KEY',
        'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
        'ENKRYPT_API_KEY',
        'MAILGUN_API_KEY',
        'MISTRAL_API_KEY',
        'NEXTAUTH_SECRET',
        'O11Y_KILO_GATEWAY_CLIENT_SECRET',
        'OPENAI_CHATGPT_API_KEY',
        'OPENAI_CLIENT_SECRET',
        'OPENROUTER_API_KEY',
        'POSTGRES_REPLICA_EU_URL',
        'POSTGRES_REPLICA_EU_URL_2',
        'POSTGRES_REPLICA_US_URL',
        'POSTGRES_URL',
        'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
        'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
        'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
        'STRIPE_SECRET_KEY',
        'UPSTASH_REDIS_REST_TOKEN',
        'USAGE_INGEST_PUBLISH_SECRET',
      ],
      { requireCompleteBundle: true }
    );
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
