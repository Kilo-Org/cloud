import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { RetryProbeDO } from '../__tests__/callback-test-worker';
import { webhookRequest } from './request-history-fixtures';

declare global {
  namespace Cloudflare {
    interface Env {
      /** Bound by wrangler.test.jsonc for the retry probe below. */
      RETRY_PROBE: DurableObjectNamespace<RetryProbeDO>;
    }
  }
}

const NAMESPACE = 'user/retry-user';
const GRANT_ID = '00000000-0000-4000-8000-0000000000aa';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const signedRequest = {
  ...webhookRequest,
  headers: { 'x-webhook-signature': 'native-retry-secret' },
};

function triggerStub(triggerId: string) {
  return env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${NAMESPACE}/${triggerId}`));
}

async function configuredTrigger(triggerId: string, grantId?: string) {
  const stub = triggerStub(triggerId);
  await stub.configure(NAMESPACE, triggerId, {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Process {{body}}',
    webhookAuth: { header: 'x-webhook-signature', secret: 'native-retry-secret' },
    ...(grantId === undefined ? {} : { utsWorkGrantId: grantId }),
  });
  return stub;
}

function probeStub(kind: 'retryable' | 'overloaded' | 'plain') {
  const namespace = env.RETRY_PROBE;
  return namespace.get(namespace.idFromName(kind));
}

describe('native Durable Object retries', () => {
  it('repeats every marked read without changing stored state', async () => {
    const triggerId = 'native-retry-reads';
    const stub = await configuredTrigger(triggerId, GRANT_ID);
    const capture = await stub.captureRequest(signedRequest);
    if (!capture.success) throw new Error('Expected captureRequest to succeed');
    const requestId = capture.requestId;
    await stub.claimDispatch(requestId, {
      cloudAgentSessionId: 'session-a',
      capabilityHash: HASH,
      capabilityExpiresAt: Date.now() + 60_000,
      startedAt: new Date().toISOString(),
      workGrantId: GRANT_ID,
    });

    const admission = {
      cloudAgentSessionId: 'session-a',
      phase: 'initiate',
      source: {
        grantId: GRANT_ID,
        organizationId: null,
        requestId,
        scope: 'cloud-agent-next:webhook.personal.execute',
        subject: 'retry-user',
        target: `${NAMESPACE}/${triggerId}`,
      },
    };
    const readAll = () =>
      Promise.all([
        stub.getConfig(),
        stub.getConfigForResponse(),
        stub.getAuthConfig(),
        stub.listRequests(),
        stub.getRequest(requestId),
      ]);

    const before = await readAll();
    expect(await stub.isActive()).toBe(true);
    expect(await stub.exists()).toBe(true);
    expect(await stub.authorizeAutomationDispatch(admission)).toBe(true);
    expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(true);

    expect(await stub.isActive()).toBe(true);
    expect(await stub.exists()).toBe(true);
    expect(await stub.authorizeAutomationDispatch(admission)).toBe(true);
    expect(await stub.hasLiveCallbackCapability(requestId, HASH)).toBe(true);
    expect(await stub.hasLiveCallbackCapability(requestId, OTHER_HASH)).toBe(false);

    expect(await readAll()).toEqual(before);
    expect(await stub.listRequests()).toHaveLength(1);
    expect((await stub.getRequest(requestId))?.processStatus).toBe('inprogress');
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('creates a second request when captureRequest runs twice', async () => {
    const stub = await configuredTrigger('native-retry-capture');
    const first = await stub.captureRequest(signedRequest);
    const second = await stub.captureRequest(signedRequest);
    if (!first.success || !second.success) {
      throw new Error('Expected captureRequest to succeed');
    }

    expect(second.requestId).not.toBe(first.requestId);
    const { requests } = await stub.listRequests();
    expect(requests.map(request => request.id).sort()).toEqual(
      [first.requestId, second.requestId].sort()
    );
  });

  it('settles a claim and a failure once, and reports their repeats as no-ops', async () => {
    const stub = await configuredTrigger('native-retry-claims');
    const capture = await stub.captureRequest(signedRequest);
    if (!capture.success) throw new Error('Expected captureRequest to succeed');
    const requestId = capture.requestId;
    const claim = {
      cloudAgentSessionId: 'session-a',
      capabilityHash: HASH,
      capabilityExpiresAt: Date.now() + 60_000,
      startedAt: new Date().toISOString(),
    };

    expect(await stub.claimDispatch(requestId, claim)).toEqual({ outcome: 'claimed' });
    expect(
      await stub.claimDispatch(requestId, {
        ...claim,
        cloudAgentSessionId: 'session-b',
        capabilityHash: OTHER_HASH,
      })
    ).toEqual({
      outcome: 'lost',
      processStatus: 'inprogress',
      cloudAgentSessionId: 'session-a',
    });

    const failure = {
      process_status: 'failed',
      completed_at: new Date().toISOString(),
      error_message: 'delivery refused',
    } as const;
    expect(
      await stub.failUnclaimedRequest(requestId, failure, {
        cloudAgentSessionId: 'session-a',
        capabilityHash: HASH,
      })
    ).toEqual({ failed: true });
    expect(
      await stub.failUnclaimedRequest(requestId, failure, {
        cloudAgentSessionId: 'session-a',
        capabilityHash: HASH,
      })
    ).toEqual({ failed: false });
    expect(await stub.failUnclaimedRequest(requestId, failure, null)).toEqual({ failed: false });
    expect((await stub.getRequest(requestId))?.processStatus).toBe('failed');
  });

  it.each(['retryable', 'overloaded', 'plain'] as const)(
    'surfaces a %s failure after one caller attempt',
    async kind => {
      const stub = probeStub(kind);
      await expect(stub.recordFailure(kind)).rejects.toThrow(`probe ${kind} failure`);
      expect(await stub.attempts()).toBe(1);
    }
  );

  it('rejects a stub retry budget outside the runtime range', () => {
    const id = env.TRIGGER_DO.idFromName('native-retry-budget');
    expect(() => env.TRIGGER_DO.get(id, { retry: { maxRetries: 11 } })).toThrow(RangeError);
    expect(() => env.TRIGGER_DO.get(id, { retry: { timeoutMs: 499 } })).toThrow(RangeError);
  });
});
