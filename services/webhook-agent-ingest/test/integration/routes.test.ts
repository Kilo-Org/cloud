import { SELF, createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';
import {
  STS_ISSUERS,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import { MAX_PAYLOAD_SIZE } from '../../src/util/constants';
import { triggerConfig } from '../../src/db/sqlite-schema';
import webhookWorker from '../../src/index';
import { serviceClaims, signToken, testSigner } from '@kilocode/sts-contracts/testing';

const STREAM_CHUNK_BYTES = 16 * 1024;

function streamedBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
}

function chunkedRequest(path: string, bytes: Uint8Array): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: streamedBody(bytes),
    duplex: 'half',
  } as RequestInit);
}

describe('Hono Routes', () => {
  describe('Webhook Ingestion - Personal Triggers', () => {
    const testUserId = 'user123';
    const testTriggerId = 'test-trigger';
    const namespace = `user/${testUserId}`;

    it('should return 404 for unconfigured personal trigger', async () => {
      const response = await SELF.fetch(`http://localhost/inbound/user/unconfigured/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true }),
      });

      expect(response.status).toBe(404);

      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Trigger not found');
    });

    it('should capture webhook for configured personal trigger', async () => {
      // First configure the trigger via DO
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      // Now send webhook
      const response = await SELF.fetch(
        `http://localhost/inbound/user/${testUserId}/${testTriggerId}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Custom-Header': 'test-value',
          },
          body: JSON.stringify({ event: 'test', data: { foo: 'bar' } }),
        }
      );

      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.data.requestId).toBeDefined();
      expect(body.data.message).toBe('Webhook captured successfully');
    });

    it('should return 413 for payload exceeding 256KB', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const largeBody = 'x'.repeat(256 * 1024 + 1);
      const response = await SELF.fetch(
        `http://localhost/inbound/user/${testUserId}/${testTriggerId}`,
        {
          method: 'POST',
          body: largeBody,
        }
      );

      expect(response.status).toBe(413);

      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Payload too large');
    });

    it('captures a streamed body of exactly the limit', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const payload = new TextEncoder().encode('x'.repeat(MAX_PAYLOAD_SIZE));
      expect(payload.byteLength).toBe(MAX_PAYLOAD_SIZE);

      const response = await SELF.fetch(
        chunkedRequest(`/inbound/user/${testUserId}/${testTriggerId}`, payload)
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);

      const listed = await stub.listRequests();
      expect(listed.requests).toHaveLength(1);
      expect(listed.requests[0].body).toHaveLength(MAX_PAYLOAD_SIZE);
    });

    it('rejects a streamed body one byte over the limit without capturing it', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const payload = new TextEncoder().encode('x'.repeat(MAX_PAYLOAD_SIZE + 1));

      const response = await SELF.fetch(
        chunkedRequest(`/inbound/user/${testUserId}/${testTriggerId}`, payload)
      );

      expect(response.status).toBe(413);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Payload too large');

      const listed = await stub.listRequests();
      expect(listed.requests).toHaveLength(0);
    });

    it('captures a multibyte body whose encoded size is within the limit', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const text = JSON.stringify({ note: 'é'.repeat(100_000) });
      const payload = new TextEncoder().encode(text);
      expect(payload.byteLength).toBeGreaterThan(text.length);
      expect(payload.byteLength).toBeLessThanOrEqual(MAX_PAYLOAD_SIZE);

      const response = await SELF.fetch(
        chunkedRequest(`/inbound/user/${testUserId}/${testTriggerId}`, payload)
      );

      expect(response.status).toBe(200);

      const listed = await stub.listRequests();
      expect(listed.requests).toHaveLength(1);
      expect(listed.requests[0].body).toBe(text);
    });

    it('captures a request that carries no body', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const response = await SELF.fetch(
        `http://localhost/inbound/user/${testUserId}/${testTriggerId}`
      );

      expect(response.status).toBe(200);

      const listed = await stub.listRequests();
      expect(listed.requests).toHaveLength(1);
      expect(listed.requests[0].method).toBe('GET');
      expect(listed.requests[0].body).toBe('');
    });

    it('should return 415 for unsupported content type', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const response = await SELF.fetch(
        `http://localhost/inbound/user/${testUserId}/${testTriggerId}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=----test',
          },
          body: '----test',
        }
      );

      expect(response.status).toBe(415);

      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Unsupported content type');
    });

    it('should return 429 when too many requests are in flight', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      for (let i = 0; i < 20; i++) {
        const result = await stub.captureRequest({
          method: 'POST',
          path: `/webhook-${i}`,
          queryString: null,
          headers: {},
          body: `body-${i}`,
          contentType: null,
          sourceIp: null,
        });
        expect(result.success).toBe(true);
      }

      const response = await SELF.fetch(
        `http://localhost/inbound/user/${testUserId}/${testTriggerId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'overflow' }),
        }
      );

      expect(response.status).toBe(429);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Too many in-flight requests');
    });

    it.each([true, false])(
      'handles overlapping deliveries with skipIfRunning=%s',
      async skipIfRunning => {
        const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
        const stub = env.TRIGGER_DO.get(id);
        await stub.configure(namespace, testTriggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'openai/gpt-4.1',
          promptTemplate: 'Process this webhook:\n\n{{body}}',
          skipIfRunning,
        });
        const send = () =>
          SELF.fetch(`http://localhost/inbound/user/${testUserId}/${testTriggerId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'push' }),
          });

        const responses = await Promise.all([send(), send()]);
        expect(responses.map(response => response.status)).toEqual([200, 200]);
        const bodies = await Promise.all(responses.map(response => response.json()));
        expect(bodies.filter(body => body.data?.skipped === true)).toHaveLength(
          skipIfRunning ? 1 : 0
        );
        expect((await stub.listRequests()).requests).toHaveLength(skipIfRunning ? 1 : 2);
      }
    );
  });

  describe('Webhook Ingestion - OAuth User ID (encoded)', () => {
    const oauthUserId = 'oauth/google:100000000000000000003';
    const encodedUserId = encodeUserIdForPath(oauthUserId);
    const testTriggerId = 'oauth-trigger';
    // The namespace uses the raw (decoded) userId internally
    const namespace = `user/${oauthUserId}`;

    it('should capture webhook for an OAuth user via encoded path', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      // Use the encoded userId in the URL path
      const response = await SELF.fetch(
        `http://localhost/inbound/user/${encodedUserId}/${testTriggerId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'oauth-test' }),
        }
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.data.requestId).toBeDefined();
    });

    it('should return 404 for unconfigured OAuth user trigger', async () => {
      const unknownEncoded = encodeUserIdForPath('oauth/google:999999999');
      const response = await SELF.fetch(
        `http://localhost/inbound/user/${unknownEncoded}/unknown-trigger`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ test: true }),
        }
      );

      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.success).toBe(false);
    });
  });

  describe('Webhook Ingestion - Organization Triggers', () => {
    const testOrgId = 'org456';
    const testTriggerId = 'org-trigger';
    const namespace = `org/${testOrgId}`;

    it('should return 404 for unconfigured org trigger', async () => {
      const response = await SELF.fetch(`http://localhost/inbound/org/unconfigured/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true }),
      });

      expect(response.status).toBe(404);

      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Trigger not found');
    });

    it('should capture webhook for configured org trigger', async () => {
      // First configure the trigger via DO
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      // Now send webhook
      const response = await SELF.fetch(
        `http://localhost/inbound/org/${testOrgId}/${testTriggerId}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-GitHub-Event': 'push',
          },
          body: JSON.stringify({ ref: 'refs/heads/main' }),
        }
      );

      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.data.requestId).toBeDefined();
      expect(body.data.message).toBe('Webhook captured successfully');
    });
  });

  describe('Completion callback auth boundary', () => {
    it('routes /api/callbacks past the internal-key middleware to the callback handler', async () => {
      // Regression for the webhook-stuck-`inprogress` bug: completion callbacks
      // authenticate with X-Callback-Token, not the internal API key. Because
      // `/api/callbacks` is mounted under `/api`, the internal-key middleware
      // previously 401'd them before the handler ran. With no internal key and
      // no webhook identity headers, the request must now reach the handler,
      // whose own 400 (missing webhook headers) proves it was not blocked by the
      // internal-key middleware.
      const response = await SELF.fetch('http://localhost/api/callbacks/execution', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Missing webhook identification headers');
    });
  });

  describe('Scheduled trigger invocation', () => {
    it('requires internal authentication and invokes a scheduled OAuth user trigger', async () => {
      const userId = 'oauth/google:invoke-user';
      const triggerId = 'invoke-trigger';
      const namespace = `user/${userId}`;
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
      await stub.configure(namespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Run now',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
        skipIfRunning: true,
      });

      const path = `/api/triggers/user/${encodeUserIdForPath(userId)}/${triggerId}/invoke`;
      const issuer = STS_ISSUERS.production;
      const signer = await testSigner();
      const token = await signToken(
        signer,
        serviceClaims({ issuer, workload: 'web', ...STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL })
      );
      const receiverEnv = {
        ...env,
        STS_ENVIRONMENT: 'production',
        STS_RESOURCE_ORIGIN: 'https://hooks.kilosessions.ai',
      } satisfies Env;
      vi.stubGlobal('fetch', async (input: string) => {
        expect(input).toBe(`${issuer}/.well-known/jwks.json`);
        return Response.json(signer.jwks);
      });
      const invoke = (headers: HeadersInit) =>
        webhookWorker.fetch(
          new Request(`http://localhost${path}`, { method: 'POST', headers }),
          receiverEnv,
          createExecutionContext()
        );
      try {
        const unauthorized = await invoke({ 'X-Internal-API-Key': 'retired-control-fixture' });
        expect(unauthorized.status).toBe(401);
        expect(unauthorized.headers.get('www-authenticate')).toContain(
          '/.well-known/oauth-protected-resource'
        );

        const response = await invoke({ authorization: `Bearer ${token}` });
        expect(response.status).toBe(202);
        const body = await response.json();
        expect(body).toMatchObject({ success: true, data: { requestId: expect.any(String) } });
        const skipped = await invoke({ authorization: `Bearer ${token}` });
        expect(skipped.status).toBe(409);
        expect(await skipped.json()).toMatchObject({ success: false, error: 'RUN_IN_PROGRESS' });
        expect((await stub.listRequests()).requests).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
    });
  });

  describe('Skip option target validation', () => {
    it.each([
      {
        targetType: 'cloud_agent_chat',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000003',
      },
      { targetType: 'kiloclaw_chat', kiloclawInstanceId: '00000000-0000-4000-8000-000000000004' },
    ] as const)('rejects enabling the skip option for $targetType', async target => {
      const userId = 'user-1';
      const namespace = `user/${userId}`;
      const triggerId = `skip-option-${target.targetType}`;
      const url = `http://localhost/api/triggers/user/${userId}/${triggerId}`;
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
      const config = { ...target, mode: 'code', model: 'model', promptTemplate: 'Run task' };
      const originalEnvironment = env.ENVIRONMENT;
      const originalSecret = env.INTERNAL_API_SECRET;
      Object.defineProperty(env, 'ENVIRONMENT', { configurable: true, value: 'development' });
      Object.defineProperty(env, 'INTERNAL_API_SECRET', {
        configurable: true,
        value: { get: async () => 'test-internal-secret' },
      });
      const send = (method: 'POST' | 'PUT', body: Record<string, unknown>) =>
        SELF.fetch(url, {
          method,
          headers: {
            'X-Internal-API-Key': 'test-internal-secret',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      try {
        const create = await send('POST', { ...config, skipIfRunning: true });
        expect(create.status).toBe(400);
        expect(await create.json()).toMatchObject({
          error: expect.stringContaining('new Cloud Agent run'),
        });
        expect(await stub.getConfig()).toBeNull();
        await stub.configure(namespace, triggerId, config);
        const update = await send('PUT', { skipIfRunning: true });
        expect(update.status).toBe(400);
        expect(await update.json()).toMatchObject({
          error: expect.stringContaining('new Cloud Agent run'),
        });
        expect((await stub.getConfig())?.skipIfRunning).toBe(false);
      } finally {
        Object.defineProperty(env, 'ENVIRONMENT', {
          configurable: true,
          value: originalEnvironment,
        });
        Object.defineProperty(env, 'INTERNAL_API_SECRET', {
          configurable: true,
          value: originalSecret,
        });
      }
    });
  });

  describe('Stored body schema patterns', () => {
    it('captures a body for a schema stored under the previous policy', async () => {
      const userId = 'body-schema-user';
      const triggerId = 'legacy-pattern';
      const namespace = `user/${userId}`;
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
      await stub.configure(namespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: '{{body}}',
        bodySchema: { type: 'object', properties: { event: { type: 'string' } } },
      });
      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .update(triggerConfig)
          .set({
            body_schema: {
              type: 'object',
              properties: { event: { type: 'string', pattern: '^(a+)+$' } },
              required: ['event'],
              additionalProperties: false,
            },
          })
          .where(eq(triggerConfig.trigger_id, triggerId))
          .run();
      });

      const started = Date.now();
      const response = await SELF.fetch(`http://localhost/inbound/user/${userId}/${triggerId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: `${'a'.repeat(40)}!` }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('captures a body for a stored over-budget pattern', async () => {
      const userId = 'body-schema-user';
      const triggerId = 'stored-over-budget-pattern';
      const namespace = `user/${userId}`;
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
      await stub.configure(namespace, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: '{{body}}',
        bodySchema: { type: 'object', properties: { event: { type: 'string' } } },
      });
      await runInDurableObject(stub, async (_instance, state) => {
        drizzle(state.storage)
          .update(triggerConfig)
          .set({
            body_schema: {
              type: 'object',
              properties: { event: { type: 'string', pattern: '^' + 'a+'.repeat(20) + 'b$' } },
              required: ['event'],
              additionalProperties: false,
            },
          })
          .where(eq(triggerConfig.trigger_id, triggerId))
          .run();
      });

      const started = Date.now();
      const response = await SELF.fetch(`http://localhost/inbound/user/${userId}/${triggerId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'aab' }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('deduplicates repeated POSTs carrying the same Idempotency-Key header', async () => {
      const userId = 'idemp-route-user';
      const triggerId = 'idemp-route-trigger';
      const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`user/${userId}/${triggerId}`));
      await stub.configure(`user/${userId}`, triggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
      });

      const first = await SELF.fetch(`http://localhost/inbound/user/${userId}/${triggerId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'pr-review:cloud:18936:deadbeef',
        },
        body: JSON.stringify({ event: 'review' }),
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        success: boolean;
        data: { requestId: string; deduplicated?: boolean; message: string };
      };
      expect(firstBody.success).toBe(true);
      expect(firstBody.data.deduplicated).toBeUndefined();

      const second = await SELF.fetch(`http://localhost/inbound/user/${userId}/${triggerId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'pr-review:cloud:18936:deadbeef',
        },
        body: JSON.stringify({ event: 'review' }),
      });
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as {
        success: boolean;
        data: { requestId: string; deduplicated?: boolean; message: string };
      };
      expect(secondBody.success).toBe(true);
      expect(secondBody.data.deduplicated).toBe(true);
      expect(secondBody.data.requestId).toBe(firstBody.data.requestId);
      expect(secondBody.data.message).toBe('Webhook already captured');

      const stored = await stub.listRequests();
      expect(stored.requests).toHaveLength(1);
    });
  });

  describe('protected resource metadata in development', () => {
    const metadataUrl = 'http://localhost/.well-known/oauth-protected-resource';

    it('serves only the callback scope when its receiver admits STS', async () => {
      const response = await webhookWorker.fetch(
        new Request(metadataUrl),
        {
          ENVIRONMENT: 'development',
          STS_ENVIRONMENT: 'production',
        } as Env,
        createExecutionContext()
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        resource: 'https://hooks.kilosessions.ai',
        scopes_supported: [STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK.scope],
      });
    });

    it('answers 404 when the legacy control API is the only resource', async () => {
      const response = await webhookWorker.fetch(
        new Request(metadataUrl),
        { ENVIRONMENT: 'development' } as Env,
        createExecutionContext()
      );
      expect(response.status).toBe(404);
    });
  });
});
