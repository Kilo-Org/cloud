import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { CALLBACK_DELIVERY_MAX_ATTEMPTS } from './callbacks/delivery.js';

// Resolves the effective config Wrangler deploys, inheritance applied, so a key the environment
// silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('cloud-agent-next wrangler.jsonc', () => {
  it('serves production only on its custom domains', () => {
    expect(unstable_readConfig({ config }).workers_dev).toBe(false);
  });

  it('keeps request URLs, which carry session tickets, out of persisted logs', () => {
    expect(unstable_readConfig({ config }).observability).toMatchObject({
      redact_query_string: true,
      logs: { invocation_logs: false },
    });
  });

  it.each([undefined, 'dev'])('limits control-log uploads per sandbox in %s', env => {
    expect(unstable_readConfig({ config, env }).ratelimits).toEqual([
      expect.objectContaining({
        name: 'CONTROL_LOG_LIMITER',
        simple: { limit: 120, period: 60 },
      }),
    ]);
  });

  it('leaves the production wakeup allowlist to the Worker secret', () => {
    expect(unstable_readConfig({ config }).vars).not.toHaveProperty('CLOUD_WAKEUP_ORG_IDS');
    expect(unstable_readConfig({ config, env: 'dev' }).vars?.CLOUD_WAKEUP_ORG_IDS).toBe('');
  });

  it('routes exhausted callback delivery messages to the dead-letter queue', () => {
    for (const [env, dlq] of [
      [undefined, 'cloud-agent-next-callback-queue-dlq'],
      ['dev', 'cloud-agent-next-callback-queue-dlq-dev'],
    ] as const) {
      const consumers = unstable_readConfig({ config, env }).queues?.consumers ?? [];
      const callback = consumers.find(consumer =>
        consumer.queue?.startsWith('cloud-agent-next-callback-queue')
      );
      expect(callback?.max_retries).toBe(CALLBACK_DELIVERY_MAX_ATTEMPTS - 1);
      expect(callback?.dead_letter_queue).toBe(dlq);
    }
  });

  it('ships no UTS or credential rollback switch', () => {
    const production = unstable_readConfig({ config });

    for (const name of [
      'RUNTIME_TOKEN_AUDIENCE_MODE',
      'UTS_WORKTREE_CHAT_ACCEPT',
      'UTS_ENTRY_TICKET_ACCEPT',
      'PREVIEW_SESSION_ISSUER',
    ]) {
      expect(production.vars, name).not.toHaveProperty(name);
    }
    // The handle and grant paths stay Worker-signed until the STS scopes and UTS routes deploy.
    expect(production.vars?.RUNTIME_HANDLE_ISSUER).toBe('legacy');
    expect(production.vars?.SANDBOX_GRANT_ISSUER).toBe('legacy');
  });
});
