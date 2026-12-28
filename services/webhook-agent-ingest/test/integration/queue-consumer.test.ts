import { randomBytes } from 'node:crypto';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE } from '@kilocode/worker-utils/github-authorization';
import type { WebhookDeliveryMessage } from '../../src/util/queue';
import { handleWebhookDeliveryBatch } from '../../src/queue-consumer';
import { requests } from '../../src/db/sqlite-schema';
import { seedTerminalRequestHistory, webhookRequest } from './request-history-fixtures';
import { mintFixtureServiceTokens } from '../cloud-agent-sts-fixture';

describe('Queue Consumer', () => {
  const testUserId = 'user123';
  const testTriggerId = 'queue-test-trigger';
  const namespace = `user/${testUserId}`;

  // Helper to create a queue message
  function createQueueMessage(
    body: WebhookDeliveryMessage
  ): ServiceBindingQueueMessage<WebhookDeliveryMessage> {
    return {
      id: randomBytes(16).toString('hex'),
      timestamp: new Date(),
      attempts: 1,
      body,
    };
  }

  describe('Message Processing', () => {
    it.each([
      ['webhook', false],
      ['scheduled', false],
      ['webhook', true],
      ['scheduled', true],
    ] as const)(
      'starts the same delayed %s delivery after pruning (grant backed: %s)',
      async (activationMode, grantBacked) => {
        const triggerId = `cooldown-${activationMode}`;
        const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
        const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000002';
        const workGrantId = grantBacked ? '00000000-0000-4000-8000-000000000001' : null;
        await stub.configure(namespace, triggerId, {
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'model-1',
          promptTemplate: 'Process {{body}}',
          utsWorkGrantId: workGrantId,
          activationMode,
          ...(activationMode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
        });
        const capture = () =>
          activationMode === 'scheduled'
            ? stub.invokeScheduled()
            : stub.captureRequest(webhookRequest);
        const first = await capture();
        if (!first.success) throw new Error('Expected request capture to succeed');
        const delivery = createQueueMessage({ namespace, triggerId, requestId: first.requestId });
        let elapsedSeconds = 0;
        const fetchCloudAgent = vi.fn(async (request: Request) => {
          if (new URL(request.url).pathname === '/trpc/prepareSession') {
            if (elapsedSeconds < 900) {
              return Response.json(
                { error: { message: GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE } },
                { status: 503 }
              );
            }
            return Response.json({ result: { data: { cloudAgentSessionId } } });
          }
          expect(new URL(request.url).pathname).toBe('/trpc/initiateFromKilocodeSessionV2');
          expect(await request.json()).toEqual({ cloudAgentSessionId });
          return Response.json({ result: { data: { status: 'running' } } });
        });
        const queueEnv = {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...env,
          ENVIRONMENT: 'development',
          WEBHOOK_AGENT_URL: 'https://hooks.example.test',
          STS: { mintTokens: mintFixtureServiceTokens },
          CALLBACK_TOKEN_SECRET: 'fixture-callback-secret',
          WEBHOOK_TOKEN_CACHE: { get: async () => 'fixture-bot-token' },
          CLOUD_AGENT: { fetch: fetchCloudAgent },
        } as unknown as Env;
        const deliver = async (attempts: number) => {
          const ack = vi.fn();
          const retry = vi.fn<Message<WebhookDeliveryMessage>['retry']>();
          const batch: MessageBatch<WebhookDeliveryMessage> = {
            queue: 'webhook-delivery-queue-test',
            messages: [{ ...delivery, attempts, ack, retry }],
            ackAll: vi.fn(),
            retryAll: vi.fn(),
          };
          await handleWebhookDeliveryBatch(batch, queueEnv);
          return { ack, retry };
        };
        const initial = await deliver(1);
        expect(initial.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 900 });
        expect(initial.ack).not.toHaveBeenCalled();
        expect(await stub.getRequest(first.requestId)).toMatchObject({ processStatus: 'captured' });

        await runInDurableObject(stub, (_instance, state) => {
          drizzle(state.storage)
            .update(requests)
            .set({ created_at: 1, timestamp: new Date(1000).toISOString() })
            .where(eq(requests.id, first.requestId))
            .run();
          seedTerminalRequestHistory(state.storage);
        });
        expect(await capture()).toMatchObject({ success: true });

        elapsedSeconds += initial.retry.mock.calls[0]?.[0]?.delaySeconds ?? 0;
        const redelivery = await deliver(2);
        expect(redelivery.ack).toHaveBeenCalledOnce();
        expect(redelivery.retry).not.toHaveBeenCalled();
        expect(fetchCloudAgent).toHaveBeenCalledTimes(3);
        expect(await stub.getRequest(first.requestId)).toMatchObject({
          processStatus: 'inprogress',
          cloudAgentSessionId,
        });
        if (workGrantId !== null) {
          expect(
            await stub.authorizeAutomationDispatch({
              cloudAgentSessionId,
              phase: 'initiate',
              source: {
                grantId: workGrantId,
                organizationId: null,
                requestId: first.requestId,
                scope: 'cloud-agent-next:webhook.personal.execute',
                subject: testUserId,
                target: `${namespace}/${triggerId}`,
              },
            })
          ).toBe(true);
        }
      }
    );

    it('should handle messages for non-existent request (evicted)', async () => {
      // Configure a trigger but don't capture a request
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      // Queue message for non-existent request
      const messages = [
        createQueueMessage({
          namespace,
          triggerId: testTriggerId,
          requestId: 'non-existent-request-id',
        }),
      ];

      // The consumer should ack the message (request was evicted)
      const result = await SELF.queue('webhook-delivery-queue-test', messages);

      expect(result.outcome).toBe('ok');
      expect(result.explicitAcks).toContain(messages[0].id);
      expect(result.retryMessages).toStrictEqual([]);
    });

    it('should skip already processed requests (idempotency)', async () => {
      // Configure trigger and capture a request
      const id = env.TRIGGER_DO.idFromName(`${namespace}/${testTriggerId}`);
      const stub = env.TRIGGER_DO.get(id);

      await stub.configure(namespace, testTriggerId, {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process this webhook:\n\n{{body}}',
      });

      const captureResult = await stub.captureRequest({
        method: 'POST',
        path: '/webhook',
        queryString: null,
        headers: { 'content-type': 'application/json' },
        body: '{"test": true}',
        contentType: 'application/json',
        sourceIp: '127.0.0.1',
      });

      expect(captureResult.success).toBe(true);
      if (!captureResult.success) {
        throw new Error('Expected captureRequest to succeed');
      }

      // Manually update the request to 'inprogress' (simulating already processed)
      await stub.updateRequest(captureResult.requestId, {
        process_status: 'inprogress',
        started_at: new Date().toISOString(),
      });

      // Try to process the already-processed request
      const messages = [
        createQueueMessage({
          namespace,
          triggerId: testTriggerId,
          requestId: captureResult.requestId,
        }),
      ];

      const result = await SELF.queue('webhook-delivery-queue-test', messages);

      // Should ack without processing (idempotency)
      expect(result.outcome).toBe('ok');
      expect(result.explicitAcks).toContain(messages[0].id);
      expect(result.retryMessages).toStrictEqual([]);

      // Verify request status didn't change
      const request = await stub.getRequest(captureResult.requestId);
      expect(request?.processStatus).toBe('inprogress');
    });
  });
});
