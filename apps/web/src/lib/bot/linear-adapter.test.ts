import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getLinearAdapter } from './linear-adapter';

// Stub the chat-adapter Linear package to avoid pulling in network/runtime
// initialization. The base class models the SDK's protected webhook hooks so
// tests can observe which events trigger installation context/refreshes.
jest.mock(
  '@chat-adapter/linear',
  () => {
    class LinearAdapter {
      config: unknown;
      mode: string | undefined;
      refreshCalls = 0;
      withWebhookInstallationCalls = 0;

      constructor(config?: { mode?: string }) {
        this.config = config;
        this.mode = config?.mode;
      }

      async handleWebhook(request: Request) {
        const payload = (await request.clone().json()) as {
          type?: string;
          organizationId?: string;
        };
        if (payload.type === 'Comment') await this.onCommentEvent(payload as never, undefined);
        else if (payload.type === 'Reaction') await this.onReactionEvent(payload as never);
        else if (payload.type === 'AgentSessionEvent') {
          await this.onAgentSessionEvent(payload as never, undefined);
        }
        return new Response('ok', { status: 200 });
      }

      protected async onCommentEvent(_payload: unknown, _options?: unknown) {
        await this.withWebhookInstallation(() => undefined);
      }

      protected async onReactionEvent(_payload: unknown) {
        await this.withWebhookInstallation(() => undefined);
      }

      protected async onAgentSessionEvent(_payload: unknown, _options?: unknown) {
        await this.withWebhookInstallation(() => undefined);
      }

      protected async withWebhookInstallation(fn: () => unknown) {
        this.withWebhookInstallationCalls += 1;
        this.refreshCalls += 1;
        return await fn();
      }
    }

    return { createLinearAdapter: jest.fn(), LinearAdapter };
  },
  { virtual: true }
);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  LINEAR_CLIENT_ID: 'fixture-linear-client-id',
}));

afterEach(() => {
  jest.restoreAllMocks();
});

describe('linear-adapter module', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env });
  });

  test('imports without throwing when Linear secrets are unset', async () => {
    delete process.env.LINEAR_CLIENT_SECRET;
    delete process.env.LINEAR_WEBHOOK_SECRET;
    // Load a fresh module instance after removing credentials to exercise its import boundary.
    await jest.isolateModulesAsync(async () => {
      await expect(import('./linear-adapter')).resolves.toBeDefined();
    });
  });

  test('creates the configured Linear adapter on first use', async () => {
    process.env.LINEAR_CLIENT_SECRET = ' fixture-client-secret\n';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
    await expect(getLinearAdapter()).resolves.toMatchObject({
      config: {
        clientSecret: ' fixture-client-secret\n',
        webhookSecret: 'fixture-webhook-secret',
      },
    });
  });

  test('ignores Comment and Reaction webhooks in agent-sessions mode without OAuth refreshes', async () => {
    process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret-webhook-skip';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret-webhook-skip';
    const adapter = await getLinearAdapter();
    const counters = adapter as unknown as {
      mode: string;
      refreshCalls: number;
      withWebhookInstallationCalls: number;
    };
    expect(counters.mode).toBe('agent-sessions');

    const comment = await adapter.handleWebhook(
      new Request('http://localhost/api/webhooks/linear', {
        method: 'POST',
        body: JSON.stringify({ type: 'Comment', action: 'create', organizationId: 'org-1' }),
      })
    );
    expect(comment.status).toBe(200);
    const reaction = await adapter.handleWebhook(
      new Request('http://localhost/api/webhooks/linear', {
        method: 'POST',
        body: JSON.stringify({ type: 'Reaction', action: 'create', organizationId: 'org-1' }),
      })
    );
    expect(reaction.status).toBe(200);
    expect(counters.withWebhookInstallationCalls).toBe(0);
    expect(counters.refreshCalls).toBe(0);

    const session = await adapter.handleWebhook(
      new Request('http://localhost/api/webhooks/linear', {
        method: 'POST',
        body: JSON.stringify({
          type: 'AgentSessionEvent',
          action: 'created',
          organizationId: 'org-1',
        }),
      })
    );
    expect(session.status).toBe(200);
    expect(counters.withWebhookInstallationCalls).toBe(1);
    expect(counters.refreshCalls).toBe(1);
  });

  test('does not use the cached environment adapter if an enrolled read fails', async () => {
    process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const envAdapter = await getLinearAdapter();
    const error = new Error('credential unavailable');
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) => {
          if (name === 'LINEAR_CLIENT_SECRET') throw error;
          return envValue;
        },
        { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' }
      )
    );

    try {
      await expect(getLinearAdapter()).rejects.toThrow('Linear adapter credentials unavailable');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
    await expect(getLinearAdapter()).resolves.toBe(envAdapter);
  });

  test.each([
    ['LINEAR_CLIENT_SECRET', ''],
    ['LINEAR_WEBHOOK_SECRET', ' \t\n'],
  ])(
    'rejects blank selected %s instead of using its environment value',
    async (secretName, value) => {
      process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret';
      process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(async (name: string, env: string) => (name === secretName ? value : env), {
          fromSts: (name: string) => name === secretName,
        })
      );

      try {
        await expect(getLinearAdapter()).rejects.toThrow('Linear adapter credentials unavailable');
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
    }
  );
});
