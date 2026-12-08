import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// The package's test script runs from this service's directory, so the path resolves to its own
// config; from any other directory the read finds no file and fails.
const production = unstable_readConfig({ config: 'wrangler.jsonc' });

describe('kiloclaw-inbound-email wrangler.jsonc', () => {
  it('settles a queue batch without waiting for its waitUntil work', () => {
    expect(production.name).toBe('kiloclaw-inbound-email');
    expect(production.compatibility_flags).toEqual([
      'nodejs_compat',
      'queue_consumer_no_wait_for_wait_until',
    ]);
  });

  it('keeps the queue consumer and its retry policy', () => {
    expect(production.queues.consumers).toEqual([
      {
        queue: 'kiloclaw-inbound-email',
        max_batch_size: 1,
        max_batch_timeout: 5,
        max_retries: 5,
        dead_letter_queue: 'kiloclaw-inbound-email-dlq',
      },
    ]);
  });

  // Scope: the environment that fixes the secret source (src/secrets.ts), every binding a secret
  // read can reach, and the log export that carries its marker.
  it('runs `production` with STS and the Secrets Store binding, without a source setting', () => {
    // Only the top level deploys; deploy-workers.yml refuses an environment the file lacks.
    expect(production.definedEnvironments).toEqual([]);
    expect(production.vars).toEqual({
      INBOUND_EMAIL_DOMAIN: 'kiloclaw.ai',
      MAX_EMAIL_RAW_BYTES: '1048576',
      MAX_EMAIL_TEXT_CHARS: '32000',
      WORKER_ENV: 'production',
    });
    expect(production.services).toEqual([
      { binding: 'KILOCLAW', service: 'kiloclaw' },
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'kiloclaw-inbound-email' },
      },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
    expect(production.logpush).toBe(true);
    // Email Routing and the queue consumer are the only ingress; the public hostname only ever
    // answered scanner probes, so the deploy retires it instead of attaching a route. Wrangler's
    // resolved config can leave `routes` out, and the legacy `route` is the other key a deploy
    // applies: read both, so a route under either fails here.
    const declaredRoutes: { routes?: readonly unknown[]; route?: unknown } = production;
    expect(
      declaredRoutes.routes ?? (declaredRoutes.route === undefined ? [] : [declaredRoutes.route])
    ).toEqual([]);
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
  });
});
