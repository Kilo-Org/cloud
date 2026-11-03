import { SELF, createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';
import { STS_ISSUERS, STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import { MAX_PAYLOAD_SIZE } from '../../src/util/constants';
import { triggerConfig } from '../../src/db/sqlite-schema';
import webhookWorker from '../../src/index';
import { serviceClaims, signToken, testSigner } from '../unit/sts-token-fixture';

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

    it('acknowledges but skips a webhook while a skip-if-running trigger has a run in progress', async () => {
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);
      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
        skipIfRunning: true,
      });
      const send = () =>
        SELF.fetch(`http://localhost/inbound/user/${testUserId}/${testTriggerId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'push' }),
        });

      const first = await send();
      expect(first.status).toBe(200);
      const skipped = await send();
      expect(skipped.status).toBe(200);
      expect(await skipped.json()).toMatchObject({ success: true, data: { skipped: true } });
      expect((await stub.listRequests()).requests).toHaveLength(1);
    });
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
      } finally {
        vi.unstubAllGlobals();
      }
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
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
  });
});
