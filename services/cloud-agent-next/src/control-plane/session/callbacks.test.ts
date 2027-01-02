import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CLOUD_AGENT_FAILURE_CODES,
  CloudAgentSafeFailureSchema,
} from '@kilocode/worker-utils/cloud-agent-failure';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { AssistantAnswer, TurnAssistantAnswers } from '../../callbacks/assistant-answer.js';
import type { SessionMessage } from './messages.js';
import { CALLBACK_QUEUE_MAX_SERIALIZED_BYTES } from '../../callbacks/queue-payload.js';
import { CALLBACK_PROVENANCE_QUEUE, type CallbackQueueMessage } from '../../callbacks/types.js';
import {
  signQueueMessage,
  verifyQueueMessage,
  type WorkerCapabilityEnv,
} from '../../do-capability.js';
import { storeMessageCallbackTrace } from './message-callback-trace.js';
import {
  CALLBACK_ENQUEUE_MAX_ATTEMPTS,
  CALLBACK_ENQUEUE_RETRY_MS,
  CALLBACK_OUTBOX_CACHE_MAX_ENTRIES,
  CALLBACK_QUEUE_SEND_TIMEOUT_MS,
  CALLBACK_OUTBOX_CACHE_TTL_MS,
  CALLBACK_OUTBOX_PREFIX,
  QUESTION_CALLBACK_MAX_ID_LENGTH,
  QUESTION_CALLBACK_STATE_KEY,
  QUESTION_CALLBACK_WINDOW_MS,
  createMessageCallbacks,
  lastSeenBranch,
  parseCallbackOutboxValue,
  type PendingCallbackJob,
} from './callbacks.js';
import { messageFailureText } from './failure-messages.js';

const metadata = {
  metadataSchemaVersion: 2,
  identity: { sessionId: 'workspace_activity', userId: 'user' },
  auth: { kiloSessionId: 'ses_root' },
  lifecycle: { version: 1, timestamp: 1 },
  callback: { target: { url: 'https://example.com/callback' } },
} satisfies SessionMetadata;

describe('control-plane callback recent activity', () => {
  it('reports the observed branch before the requested upstream branch', () => {
    expect(
      lastSeenBranch({
        ...metadata,
        repository: { type: 'github', repo: 'acme/repo', upstreamBranch: 'main' },
        workspace: { branchName: 'kilo/generated', observedBranchName: 'feature/switched' },
      })
    ).toBe('feature/switched');
    expect(
      lastSeenBranch({
        ...metadata,
        repository: { type: 'github', repo: 'acme/repo', upstreamBranch: 'main' },
        workspace: { branchName: 'kilo/generated' },
      })
    ).toBe('kilo/generated');
    expect(
      lastSeenBranch({
        ...metadata,
        repository: { type: 'github', repo: 'acme/repo', upstreamBranch: 'main' },
      })
    ).toBe('main');
  });

  it('persists one question callback at the SDK limits, directed to the launching chat', () => {
    const stored = new Map<string, PendingCallbackJob>();
    const launchingSessionId = 'workspace_22345678-1234-4234-8234-123456789abc';
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: PendingCallbackJob) => stored.set(key, value),
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as DurableObjectStorage['kv'],
      },
      getMetadata: () => ({
        ...metadata,
        parentCloudAgentSessionId: launchingSessionId,
        callback: { target: { url: 'workspace:new-chat', launchingSessionId } },
      }),
      getCallbackQueue: () => undefined,
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    const question = {
      id: 'question-1',
      questions: Array.from({ length: 32 }, (_, index) => ({
        question: index === 0 ? 'Q'.repeat(4_097) : 'Continue?',
        header: 'Continue',
        options: Array.from({ length: 32 }, (_, option) => ({
          label: `Option ${option + 1}`,
          description: 'Answer',
        })),
      })),
    };
    expect(callbacks.persistQuestionCallback(question)).toBe(true);
    expect(callbacks.persistQuestionCallback(question)).toBe(false);
    const pending = parseCallbackOutboxValue(
      stored.get(`${CALLBACK_OUTBOX_PREFIX}question:question-1`)
    );
    expect(pending?.job).toMatchObject({
      type: 'interaction',
      target: { url: `workspace:${launchingSessionId}` },
      payload: { cloudAgentSessionId: metadata.identity.sessionId, question },
    });
  });

  it.each(['workspace:new-chat', 'workspace:workspace_22345678-1234-4234-8234-123456789abc'])(
    'retains the parent message identity through durable outbox repair and retries for %s',
    async url => {
      const stored = new Map<string, PendingCallbackJob>();
      const sent: PendingCallbackJob['job'][] = [];
      const dependencies = {
        storage: {
          kv: {
            get: <T>(key: string) => stored.get(key) as T | undefined,
            put: (key: string, value: PendingCallbackJob) => stored.set(key, value),
            delete: (key: string) => stored.delete(key),
            list: () => stored,
          } as DurableObjectStorage['kv'],
        },
        getMetadata: () => ({ ...metadata, callback: { target: { url } } }),
        getCallbackQueue: () => ({
          send: async (job: PendingCallbackJob['job']) => {
            sent.push(structuredClone(job));
            if (sent.length === 1) throw new Error('Ambiguous queue send');
            return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
          },
        }),
        getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
      };
      const message = {
        messageId: 'original_user',
        intent: { agent: {} },
        state: 'completed',
        createdAt: 1,
        acceptedAt: 2,
        settledAt: 3,
        reason: null,
      } as SessionMessage;
      const callbacks = createMessageCallbacks(dependencies);
      expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
        true
      );
      const key = `${CALLBACK_OUTBOX_PREFIX}${message.messageId}`;
      const pending = stored.get(key);
      expect(pending?.job.parentSession).toEqual({
        userId: metadata.identity.userId,
        messageId: expect.stringMatching(/^msg_/),
      });
      expect(parseCallbackOutboxValue(pending)).toEqual(pending);
      expect(
        parseCallbackOutboxValue({ ...pending, job: { ...pending?.job, parentSession: undefined } })
      ).toBeUndefined();
      await callbacks.repair();
      expect(stored.size).toBe(1);
      await createMessageCallbacks(dependencies).repair(Date.now() + 60_000);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      expect(stored.size).toBe(0);
    }
  );

  it('attaches the message trace carrier before signing the callback queue job', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const tracestate = 'kilo=test';
    const stored = new Map<string, unknown>();
    const sent: CallbackQueueMessage[] = [];
    const env = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) } as WorkerCapabilityEnv;
    const storage = {
      kv: {
        get: <T>(key: string) => stored.get(key) as T | undefined,
        put: (key: string, value: unknown) => stored.set(key, value),
        delete: (key: string) => stored.delete(key),
        list: () => stored,
      } as DurableObjectStorage['kv'],
    };
    const callbacks = createMessageCallbacks({
      storage,
      getMetadata: () => metadata,
      getCallbackQueue: () => ({
        send: async message => {
          sent.push(structuredClone(message));
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
      signJob: job => signQueueMessage(env, CALLBACK_PROVENANCE_QUEUE, job),
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    const message = {
      messageId: 'trace_user',
      intent: { agent: {} },
      state: 'completed',
      createdAt: 1,
      acceptedAt: 2,
      settledAt: 3,
      reason: null,
    } as SessionMessage;
    storeMessageCallbackTrace(storage, message.messageId, {
      traceparent,
      tracestate,
    });
    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
    await callbacks.repair();

    expect(sent).toHaveLength(1);
    const delivered = sent[0]!;
    expect(delivered.trace_context).toEqual({ traceparent, tracestate });
    const { provenance, ...signed } = delivered;
    expect(verifyQueueMessage(env, CALLBACK_PROVENANCE_QUEUE, signed, provenance)).toBe('verified');
    expect(
      verifyQueueMessage(
        env,
        CALLBACK_PROVENANCE_QUEUE,
        { ...signed, trace_context: { traceparent: `00-${'5'.repeat(32)}-${'5'.repeat(16)}-01` } },
        provenance
      )
    ).toBe('refused');
    const traceKey = `callback_message_trace:${message.messageId}`;
    expect(stored.has(traceKey)).toBe(false);
    expect(stored.size).toBe(0);
  });

  it('reserves the escaped trace carrier and provenance when fitting near-limit callbacks', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const tracestate = '"\\'.repeat(256);
    const stored = new Map<string, unknown>();
    const sent: CallbackQueueMessage[] = [];
    const env = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) } as WorkerCapabilityEnv;
    const storage = {
      kv: {
        get: <T>(key: string) => stored.get(key) as T | undefined,
        put: (key: string, value: unknown) => {
          stored.set(key, value);
        },
        delete: (key: string) => stored.delete(key),
        list: () => stored,
      } as DurableObjectStorage['kv'],
    };
    const finalText = 'x'.repeat(CALLBACK_QUEUE_MAX_SERIALIZED_BYTES - 800);
    const callbacks = createMessageCallbacks({
      storage,
      getMetadata: () => metadata,
      getCallbackQueue: () => ({
        send: async message => {
          sent.push(structuredClone(message));
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
      signJob: job => signQueueMessage(env, CALLBACK_PROVENANCE_QUEUE, job),
      getTurnAssistantAnswersForUserMessage: () => ({
        finalAnswer: { text: finalText, tools: [] },
        recentAnswers: [],
      }),
    });
    const untraced = {
      messageId: 'msg_untraced',
      intent: { agent: {} },
      state: 'completed',
      createdAt: 1,
      acceptedAt: 2,
      settledAt: 3,
      reason: null,
    } as SessionMessage;
    const traced = { ...untraced, messageId: 'msg_traced_x' };
    expect(callbacks.persistDrainedBatchCallback([untraced], new Set([untraced.messageId]))).toBe(
      true
    );
    const untracedJob = JSON.parse(
      JSON.stringify(stored.get(`${CALLBACK_OUTBOX_PREFIX}${untraced.messageId}`))
    ).job;
    expect(untracedJob.payload.lastAssistantMessageText).toBe(finalText);
    expect(new TextEncoder().encode(JSON.stringify(untracedJob)).byteLength).toBeGreaterThan(
      CALLBACK_QUEUE_MAX_SERIALIZED_BYTES - 1_200
    );
    storeMessageCallbackTrace(storage, traced.messageId, { traceparent, tracestate });
    expect(callbacks.persistDrainedBatchCallback([traced], new Set([traced.messageId]))).toBe(true);
    await callbacks.repair();
    const delivered = sent.find(
      message => !('type' in message) && message.payload.messageId === traced.messageId
    );
    expect(delivered).toBeDefined();
    expect(delivered?.trace_context).toEqual({ traceparent, tracestate });
    expect(new TextEncoder().encode(JSON.stringify(delivered)).byteLength).toBeLessThanOrEqual(
      CALLBACK_QUEUE_MAX_SERIALIZED_BYTES
    );
  });

  it('drops superseded terminal message traces while open messages keep the session from draining', async () => {
    const stored = new Map<string, unknown>();
    const storage = {
      kv: {
        get: <T>(key: string) => stored.get(key) as T | undefined,
        put: (key: string, value: unknown) => {
          stored.set(key, value);
        },
        delete: (key: string) => stored.delete(key),
        list: () => stored,
      } as DurableObjectStorage['kv'],
    };
    const callbacks = createMessageCallbacks({
      storage,
      getMetadata: () => metadata,
      getCallbackQueue: () => undefined,
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    const trace = (traceparent: string) => ({
      traceparent: `00-${traceparent.repeat(32)}-${'5'.repeat(16)}-01`,
    });
    const open = {
      messageId: 'msg_open',
      intent: { agent: {} },
      state: 'accepted',
      createdAt: 1,
      acceptedAt: 2,
      settledAt: null,
      reason: null,
    } as SessionMessage;
    const first = {
      ...open,
      messageId: 'msg_cancel_1',
      state: 'cancelled',
      settledAt: 3,
      reason: 'interrupted',
    } as SessionMessage;
    const second = {
      ...open,
      messageId: 'msg_cancel_2',
      state: 'cancelled',
      settledAt: 4,
      reason: 'interrupted',
    } as SessionMessage;
    storeMessageCallbackTrace(storage, open.messageId, trace('1'));
    storeMessageCallbackTrace(storage, first.messageId, trace('2'));
    storeMessageCallbackTrace(storage, second.messageId, trace('3'));

    expect(
      callbacks.persistDrainedBatchCallback(
        [open, first, second],
        new Set([first.messageId, second.messageId])
      )
    ).toBe(false);
    expect(stored.has(`callback_message_trace:${first.messageId}`)).toBe(false);
    expect(stored.has(`callback_message_trace:${second.messageId}`)).toBe(true);
    expect(stored.has(`callback_message_trace:${open.messageId}`)).toBe(true);

    const third = {
      ...open,
      messageId: 'msg_cancel_3',
      state: 'cancelled',
      settledAt: 5,
      reason: 'interrupted',
    } as SessionMessage;
    storeMessageCallbackTrace(storage, third.messageId, trace('4'));
    expect(
      callbacks.persistDrainedBatchCallback(
        [open, first, second, third],
        new Set([third.messageId])
      )
    ).toBe(false);
    expect(stored.has(`callback_message_trace:${second.messageId}`)).toBe(false);
    expect(stored.has(`callback_message_trace:${third.messageId}`)).toBe(true);
    expect(stored.has(`callback_message_trace:${open.messageId}`)).toBe(true);

    const completedOpen = { ...open, state: 'completed', settledAt: 6 } as SessionMessage;
    expect(
      callbacks.persistDrainedBatchCallback(
        [completedOpen, first, second, third],
        new Set([completedOpen.messageId])
      )
    ).toBe(true);
    expect([...stored.keys()].filter(key => key.startsWith('callback_message_trace:'))).toEqual([]);
    const pending = stored.get(`${CALLBACK_OUTBOX_PREFIX}${third.messageId}`) as
      | PendingCallbackJob
      | undefined;
    expect(pending?.traceContext).toEqual(trace('4'));
  });

  it.each([
    { state: 'completed', finalText: '' },
    { state: 'completed', finalText: 'Complete answer' },
    { state: 'completed', finalText: 'x'.repeat(CALLBACK_QUEUE_MAX_SERIALIZED_BYTES) },
    { state: 'failed', finalText: '' },
    { state: 'cancelled', finalText: '' },
  ] satisfies { state: SessionMessage['state']; finalText: string }[])(
    'snapshots completed activity without changing final text: $state ($finalText.length chars)',
    ({ state, finalText }) => {
      const stored = new Map<string, PendingCallbackJob>();
      const recentMessages: AssistantAnswer[] = [
        { text: 'Checking the build', tools: [{ name: 'bash', status: 'completed' }] },
        { text: finalText, tools: [] },
      ];
      const getTurnAssistantAnswersForUserMessage = vi.fn((): TurnAssistantAnswers => ({
        finalAnswer: recentMessages[1] ?? null,
        recentAnswers: recentMessages,
      }));
      const callbacks = createMessageCallbacks({
        storage: {
          kv: {
            get: <T>(key: string) => stored.get(key) as T | undefined,
            put: (key: string, value: PendingCallbackJob) => {
              stored.set(key, value);
            },
            delete: (key: string) => stored.delete(key),
            list: () => stored,
          } as DurableObjectStorage['kv'],
        },
        getMetadata: () => metadata,
        getCallbackQueue: () => undefined,
        getTurnAssistantAnswersForUserMessage,
      });
      const message = {
        messageId: 'original_user',
        intent: { agent: {} },
        state,
        createdAt: 1,
        acceptedAt: 2,
        settledAt: 3,
        reason: null,
      } as SessionMessage;
      expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
        true
      );
      const job = stored.get(`${CALLBACK_OUTBOX_PREFIX}${message.messageId}`)?.job;
      const payload = job && !('type' in job) ? job.payload : undefined;
      expect(payload?.lastAssistantMessageText).toBe(
        finalText && finalText.length < CALLBACK_QUEUE_MAX_SERIALIZED_BYTES ? finalText : undefined
      );
      if (state === 'completed') {
        expect(getTurnAssistantAnswersForUserMessage).toHaveBeenCalledWith(
          'workspace_activity',
          'ses_root',
          'original_user'
        );
        const activity = JSON.parse(payload?.recentActivity ?? 'null');
        expect(activity.partial).toBe(true);
        expect(activity.messages[0]).toEqual({
          text: 'Checking the build',
          tools: [{ name: 'bash', status: 'completed' }],
        });
        expect(activity.messages).toHaveLength(finalText ? 2 : 1);
      } else {
        expect(getTurnAssistantAnswersForUserMessage).not.toHaveBeenCalled();
        expect(payload?.recentActivity).toBeUndefined();
      }
    }
  );
});

describe('control-plane callback outbox cache', () => {
  afterEach(() => vi.useRealTimers());

  function useFakeClock(start = 1_000_000) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    return start;
  }

  function pendingJob(dueAt: number, messageId = 'msg_cached'): PendingCallbackJob {
    return {
      job: {
        target: { url: 'https://example.com/callback' },
        payload: {
          sessionId: metadata.identity.sessionId,
          cloudAgentSessionId: metadata.identity.sessionId,
          messageId,
          status: 'completed',
        },
      },
      attempts: 0,
      dueAt,
    };
  }

  function completedMessage(messageId = 'msg_new'): SessionMessage {
    return {
      messageId,
      intent: { agent: {} },
      state: 'completed',
      createdAt: 1,
      acceptedAt: 2,
      settledAt: 3,
      reason: null,
    } as SessionMessage;
  }

  function createHarness(options?: {
    metadata?: SessionMetadata;
    send?: (job: PendingCallbackJob['job']) => Promise<unknown>;
  }) {
    const stored = new Map<string, unknown>();
    const list = vi.fn(() => stored);
    const sent: PendingCallbackJob['job'][] = [];
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: unknown) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list,
        } as unknown as DurableObjectStorage['kv'],
      },
      getMetadata: () => options?.metadata ?? metadata,
      getCallbackQueue: () => ({
        send: async (job: PendingCallbackJob['job']) => {
          sent.push(structuredClone(job));
          if (options?.send) await options.send(job);
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    return { stored, list, sent, callbacks };
  }

  it('serves repeated outbox reads from the cache without rescanning storage', () => {
    const start = useFakeClock();
    const { callbacks, list, stored } = createHarness();
    stored.set(`${CALLBACK_OUTBOX_PREFIX}msg_cached`, pendingJob(start + 100));

    expect(callbacks.nextCallbackDueAt()).toBe(start + 100);
    expect(callbacks.pendingCallbackCount()).toBe(1);
    expect(callbacks.nextCallbackDueAt()).toBe(start + 100);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('reloads after TTL expiry or when the clock moves backward', () => {
    const start = useFakeClock();
    const { callbacks, list, stored } = createHarness();
    stored.set(`${CALLBACK_OUTBOX_PREFIX}msg_cached`, pendingJob(start + 100));

    expect(callbacks.nextCallbackDueAt()).toBe(start + 100);
    expect(list).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + CALLBACK_OUTBOX_CACHE_TTL_MS);
    expect(callbacks.nextCallbackDueAt()).toBe(start + 100);
    expect(list).toHaveBeenCalledTimes(2);

    vi.setSystemTime(start + CALLBACK_OUTBOX_CACHE_TTL_MS - 1);
    expect(callbacks.nextCallbackDueAt()).toBe(start + 100);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('reloads from storage after explicit invalidation', () => {
    useFakeClock();
    const { callbacks, list, stored } = createHarness();
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);

    stored.set(`${CALLBACK_OUTBOX_PREFIX}msg_cached`, pendingJob(Date.now() + 100));
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);

    callbacks.invalidate();
    expect(callbacks.pendingCallbackCount()).toBe(1);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('keeps the cache synchronized across terminal persistence and repair', async () => {
    useFakeClock();
    const { callbacks, list, sent } = createHarness();
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);

    const message = completedMessage();
    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
    expect(callbacks.pendingCallbackCount()).toBe(1);
    expect(callbacks.nextCallbackDueAt()).toBeTypeOf('number');
    expect(list).toHaveBeenCalledTimes(2);

    await callbacks.repair();
    expect(sent).toHaveLength(1);
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(callbacks.nextCallbackDueAt()).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('reads storage fresh before repair despite the cached outbox', async () => {
    const start = useFakeClock();
    const { callbacks, sent, stored } = createHarness();
    const key = `${CALLBACK_OUTBOX_PREFIX}msg_cached`;
    stored.set(key, pendingJob(start + 60_000));
    expect(callbacks.pendingCallbackCount()).toBe(1);

    stored.set(key, pendingJob(start));
    await callbacks.repair(start);
    expect(sent).toHaveLength(1);
  });

  it('keeps reserved retry state cached when repair cannot send', async () => {
    const start = useFakeClock();
    let failSend = true;
    const { callbacks, list, stored } = createHarness({
      send: async () => {
        if (failSend) throw new Error('send failed');
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      },
    });
    const key = `${CALLBACK_OUTBOX_PREFIX}msg_cached`;
    stored.set(key, pendingJob(start));
    expect(callbacks.pendingCallbackCount()).toBe(1);
    expect(list).toHaveBeenCalledTimes(1);

    await callbacks.repair(start);
    expect(stored.get(key)).toMatchObject({
      attempts: 1,
      dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
    });
    expect(callbacks.nextCallbackDueAt()).toBe(start + CALLBACK_ENQUEUE_RETRY_MS);
    expect(list).toHaveBeenCalledTimes(2);

    failSend = false;
    await callbacks.repair(start + CALLBACK_ENQUEUE_RETRY_MS);
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('keeps question callback counts cached and synchronized', () => {
    useFakeClock();
    const { callbacks, list } = createHarness({
      metadata: {
        ...metadata,
        parentCloudAgentSessionId: 'workspace_parent',
        callback: { target: { url: 'workspace:new-chat', launchingSessionId: 'workspace_parent' } },
      },
    });
    const question = (id: string) => ({
      id,
      questions: [
        {
          question: 'Continue?',
          header: 'Continue',
          options: [{ label: 'Yes', description: 'Go' }],
        },
      ],
    });
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-cached-${index}`))).toBe(true);
    }
    expect(callbacks.pendingCallbackCount()).toBe(4);
    expect(callbacks.persistQuestionCallback(question('q-cached-overflow'))).toBe(false);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('bypasses the cache when the outbox exceeds the bounded entry cap', () => {
    const start = useFakeClock();
    const { callbacks, list, stored } = createHarness();
    for (let index = 0; index <= CALLBACK_OUTBOX_CACHE_MAX_ENTRIES; index++) {
      stored.set(`${CALLBACK_OUTBOX_PREFIX}msg_${index}`, pendingJob(start + index));
    }

    expect(callbacks.pendingCallbackCount()).toBe(CALLBACK_OUTBOX_CACHE_MAX_ENTRIES + 1);
    expect(callbacks.pendingCallbackCount()).toBe(CALLBACK_OUTBOX_CACHE_MAX_ENTRIES + 1);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('drops a populated cache when a new entry exceeds the cap', () => {
    const start = useFakeClock();
    const { callbacks, list, stored } = createHarness();
    for (let index = 0; index < CALLBACK_OUTBOX_CACHE_MAX_ENTRIES; index++) {
      stored.set(`${CALLBACK_OUTBOX_PREFIX}msg_${index}`, pendingJob(start + index));
    }
    expect(callbacks.pendingCallbackCount()).toBe(CALLBACK_OUTBOX_CACHE_MAX_ENTRIES);
    expect(list).toHaveBeenCalledTimes(1);

    const message = completedMessage();
    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
    expect(callbacks.pendingCallbackCount()).toBe(CALLBACK_OUTBOX_CACHE_MAX_ENTRIES + 1);
    expect(list).toHaveBeenCalledTimes(3);
    expect(callbacks.pendingCallbackCount()).toBe(CALLBACK_OUTBOX_CACHE_MAX_ENTRIES + 1);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('derives final assistant text and recent activity from one turn-answer query', () => {
    useFakeClock();
    const recentAnswers: AssistantAnswer[] = [
      { text: 'Checking the build', tools: [{ name: 'bash', status: 'completed' }] },
      { text: '  Final answer  ', tools: [] },
    ];
    const getTurnAssistantAnswersForUserMessage = vi.fn((): TurnAssistantAnswers => ({
      finalAnswer: { text: '  Removed final message  ', tools: [] },
      recentAnswers,
    }));
    const stored = new Map<string, PendingCallbackJob>();
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: PendingCallbackJob) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as unknown as DurableObjectStorage['kv'],
      },
      getMetadata: () => metadata,
      getCallbackQueue: () => undefined,
      getTurnAssistantAnswersForUserMessage,
    });
    const message = completedMessage();

    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
    expect(getTurnAssistantAnswersForUserMessage).toHaveBeenCalledTimes(1);
    const job = stored.get(`${CALLBACK_OUTBOX_PREFIX}${message.messageId}`);
    const payload = job && !('type' in job.job) ? job.job.payload : undefined;
    expect(payload?.lastAssistantMessageText).toBe('Removed final message');
    const activity = JSON.parse(payload?.recentActivity ?? 'null');
    expect(activity.messages).toHaveLength(2);
    expect(activity.messages[1].text).toBe('Final answer');
  });
});

describe('control-plane callback outbox batching', () => {
  function pendingJob(dueAt: number, messageId: string, attempts = 0): PendingCallbackJob {
    return {
      job: {
        target: { url: 'https://example.com/callback' },
        payload: {
          sessionId: metadata.identity.sessionId,
          cloudAgentSessionId: metadata.identity.sessionId,
          messageId,
          status: 'completed',
        },
      },
      attempts,
      dueAt,
    };
  }

  function createBatchHarness(options?: {
    sendBatch?: (messages: Array<{ body: CallbackQueueMessage }>) => Promise<unknown>;
  }) {
    const stored = new Map<string, unknown>();
    const batches: CallbackQueueMessage[][] = [];
    const sent: CallbackQueueMessage[] = [];
    const send = vi.fn(async (message: CallbackQueueMessage) => {
      sent.push(structuredClone(message));
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const sendBatch = vi.fn(async (messages: Array<{ body: CallbackQueueMessage }>) => {
      const batch = messages.map(message => structuredClone(message.body));
      batches.push(batch);
      if (options?.sendBatch) await options.sendBatch(messages);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: unknown) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as unknown as DurableObjectStorage['kv'],
      },
      getMetadata: () => metadata,
      getCallbackQueue: () => ({ send, sendBatch }),
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    return { stored, batches, sent, send, sendBatch, callbacks };
  }

  it('splits more than 100 due entries into bounded sendBatch chunks in order', async () => {
    const now = 1_000_000;
    const { callbacks, stored, batches, sent, send } = createBatchHarness();
    for (let index = 0; index < 250; index++) {
      stored.set(
        `${CALLBACK_OUTBOX_PREFIX}msg_${index}`,
        pendingJob(now - 1, `msg_${String(index).padStart(3, '0')}`)
      );
    }

    await callbacks.repair(now);

    expect(batches.map(batch => batch.length)).toEqual([100, 100, 50]);
    expect(
      batches.flat().map(message => ('type' in message ? undefined : message.payload.messageId))
    ).toEqual(Array.from({ length: 250 }, (_, index) => `msg_${String(index).padStart(3, '0')}`));
    expect(send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(stored.size).toBe(0);
  });

  it('splits batches by the conservative serialized-byte budget', async () => {
    const now = 1_000_000;
    const { callbacks, stored, batches } = createBatchHarness();
    for (let index = 0; index < 5; index++) {
      const messageId = `msg_${index}`;
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, {
        job: {
          target: { url: 'https://example.com/callback' },
          payload: {
            sessionId: metadata.identity.sessionId,
            cloudAgentSessionId: metadata.identity.sessionId,
            messageId,
            status: 'completed',
            lastAssistantMessageText: 'x'.repeat(70_000),
          },
        },
        attempts: 0,
        dueAt: now - 1,
      } satisfies PendingCallbackJob);
    }

    await callbacks.repair(now);

    expect(batches.map(batch => batch.length)).toEqual([2, 2, 1]);
    for (const batch of batches) {
      const bytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
      expect(bytes).toBeLessThan(256 * 1024);
    }
    expect(stored.size).toBe(0);
  });

  it('counts UTF-8 bytes rather than UTF-16 code units when packing batches', async () => {
    const now = 1_000_000;
    const { callbacks, stored, batches } = createBatchHarness();
    for (let index = 0; index < 6; index++) {
      const messageId = `msg_${index}`;
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, {
        job: {
          target: { url: 'https://example.com/callback' },
          payload: {
            sessionId: metadata.identity.sessionId,
            cloudAgentSessionId: metadata.identity.sessionId,
            messageId,
            status: 'completed',
            // Each character encodes to two UTF-8 bytes, placing three messages
            // over the 200 KB budget even though the UTF-16 length is under it.
            lastAssistantMessageText: 'é'.repeat(40_000),
          },
        },
        attempts: 0,
        dueAt: now - 1,
      } satisfies PendingCallbackJob);
    }

    await callbacks.repair(now);

    expect(batches.map(batch => batch.length)).toEqual([2, 2, 2]);
    for (const batch of batches) {
      const bytes = new TextEncoder().encode(
        JSON.stringify(batch.map(body => ({ body, contentType: 'json' })))
      ).byteLength;
      expect(bytes).toBeLessThanOrEqual(200_000);
    }
    expect(stored.size).toBe(0);
  });

  it('serializes each outbound message once instead of probing candidate batches', async () => {
    const now = 1_000_000;
    const { callbacks, stored, batches } = createBatchHarness();
    for (let index = 0; index < 3; index++) {
      const messageId = `msg_${index}`;
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, {
        job: {
          target: { url: 'https://example.com/callback' },
          payload: {
            sessionId: metadata.identity.sessionId,
            cloudAgentSessionId: metadata.identity.sessionId,
            messageId,
            status: 'completed',
            lastAssistantMessageText: 'x'.repeat(70_000),
          },
        },
        attempts: 0,
        dueAt: now - 1,
      } satisfies PendingCallbackJob);
    }

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let stringifyCalls = 0;
    let stringifiedArrays = 0;
    try {
      await callbacks.repair(now);
      stringifyCalls = stringifySpy.mock.calls.length;
      stringifiedArrays = stringifySpy.mock.calls.filter(([value]) => Array.isArray(value)).length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(batches.map(batch => batch.length)).toEqual([2, 1]);
    expect(stringifiedArrays).toBe(0);
    expect(stringifyCalls).toBe(3);
    expect(stored.size).toBe(0);
  });

  it('accounts for per-entry wrapper bytes when packing near the byte budget', async () => {
    const now = 1_000_000;
    const { callbacks, stored, batches } = createBatchHarness();
    const encoder = new TextEncoder();
    for (let index = 0; index < 2; index++) {
      const messageId = `msg_${index}`;
      const makeJob = (lastAssistantMessageText: string) => ({
        target: { url: 'https://example.com/callback' },
        payload: {
          sessionId: metadata.identity.sessionId,
          cloudAgentSessionId: metadata.identity.sessionId,
          messageId,
          status: 'completed' as const,
          lastAssistantMessageText,
        },
      });
      const baseEntryBytes = encoder.encode(
        JSON.stringify({ body: makeJob(''), contentType: 'json' })
      ).byteLength;
      // Two entries at exactly 100 KB each exceed the 200 KB batch budget once
      // the array brackets and separator are included, even though the payload
      // objects alone would fit.
      const job = makeJob('x'.repeat(100_000 - baseEntryBytes));
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, {
        job,
        attempts: 0,
        dueAt: now - 1,
      } satisfies PendingCallbackJob);
    }

    await callbacks.repair(now);

    expect(batches.map(batch => batch.length)).toEqual([1, 1]);
    const combinedBytes = encoder.encode(
      JSON.stringify(batches.flat().map(body => ({ body, contentType: 'json' })))
    ).byteLength;
    expect(combinedBytes).toBeGreaterThan(200_000);
    expect(stored.size).toBe(0);
  });

  it('retains retry reservations, abandons exhausted entries, and continues after a failed batch', async () => {
    const now = 1_000_000;
    let batchCall = 0;
    const { callbacks, stored, batches } = createBatchHarness({
      sendBatch: async () => {
        batchCall += 1;
        if (batchCall === 1) throw new Error('batch failed');
      },
    });
    for (let index = 0; index < 101; index++) {
      const messageId = `msg_${index}`;
      stored.set(
        `${CALLBACK_OUTBOX_PREFIX}${messageId}`,
        pendingJob(now - 1, messageId, index === 0 ? CALLBACK_ENQUEUE_MAX_ATTEMPTS - 1 : 0)
      );
    }

    await callbacks.repair(now);

    expect(batches.map(batch => batch.length)).toEqual([100, 1]);
    expect(stored.has(`${CALLBACK_OUTBOX_PREFIX}msg_0`)).toBe(false);
    for (let index = 1; index < 100; index++) {
      expect(stored.get(`${CALLBACK_OUTBOX_PREFIX}msg_${index}`)).toMatchObject({
        attempts: 1,
        dueAt: now + CALLBACK_ENQUEUE_RETRY_MS,
      });
    }
    expect(stored.has(`${CALLBACK_OUTBOX_PREFIX}msg_100`)).toBe(false);
    expect(stored.size).toBe(99);
  });
});

describe('control-plane callback outbox timeouts', () => {
  afterEach(() => vi.useRealTimers());

  function useFakeClock(start = 1_000_000) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(start);
    return start;
  }

  function pendingJob(
    dueAt: number,
    messageId: string,
    options?: { attempts?: number; traceContext?: PendingCallbackJob['traceContext'] }
  ): PendingCallbackJob {
    return {
      job: {
        target: { url: 'https://example.com/callback' },
        payload: {
          sessionId: metadata.identity.sessionId,
          cloudAgentSessionId: metadata.identity.sessionId,
          messageId,
          status: 'completed',
          idempotencyKey: messageId,
        },
      },
      attempts: options?.attempts ?? 0,
      dueAt,
      ...(options?.traceContext === undefined ? {} : { traceContext: options.traceContext }),
    };
  }

  function createHarness(options?: {
    send?: (message: CallbackQueueMessage) => Promise<unknown>;
    sendBatch?: (messages: Array<{ body: CallbackQueueMessage }>) => Promise<unknown>;
    signJob?: (job: CallbackQueueMessage) => string | undefined;
  }) {
    const start = Date.now();
    const stored = new Map<string, unknown>();
    const sent: CallbackQueueMessage[] = [];
    const batches: CallbackQueueMessage[][] = [];
    const send = vi.fn(async (message: CallbackQueueMessage) => {
      sent.push(structuredClone(message));
      if (options?.send) await options.send(message);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const sendBatch = vi.fn(async (messages: Array<{ body: CallbackQueueMessage }>) => {
      batches.push(messages.map(message => structuredClone(message.body)));
      if (options?.sendBatch) await options.sendBatch(messages);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: unknown) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as unknown as DurableObjectStorage['kv'],
      },
      getMetadata: () => metadata,
      getCallbackQueue: () =>
        options?.sendBatch === undefined && options?.send !== undefined
          ? { send }
          : { send, sendBatch },
      ...(options?.signJob === undefined ? {} : { signJob: options.signJob }),
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    return { callbacks, stored, sent, batches, send, sendBatch, start };
  }

  it('bounds a stalled single send and settles a coalesced repair at the deadline', async () => {
    const start = useFakeClock();
    const stalled = Promise.withResolvers<never>();
    const { callbacks, stored, send } = createHarness({
      send: async () => await stalled.promise,
    });
    const key = `${CALLBACK_OUTBOX_PREFIX}msg_stalled`;
    stored.set(key, pendingJob(start, 'msg_stalled'));

    const repair = callbacks.repair(start);
    expect(callbacks.repair(start)).toBe(repair);
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS - 1);
    expect(send).toHaveBeenCalledTimes(1);
    let settled = false;
    void repair.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await repair;
    expect(settled).toBe(true);
    expect(stored.get(key)).toMatchObject({
      attempts: 1,
      dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
    });
    expect(callbacks.nextCallbackDueAt()).toBe(start + CALLBACK_ENQUEUE_RETRY_MS);
  });

  it('ignores late success and rejection from timed-out sends without mutating newer state', async () => {
    const start = useFakeClock();
    const lateSuccess = Promise.withResolvers<unknown>();
    const first = createHarness({ send: async () => await lateSuccess.promise });
    const successKey = `${CALLBACK_OUTBOX_PREFIX}msg_late_success`;
    first.stored.set(successKey, pendingJob(start, 'msg_late_success'));
    const firstRepair = first.callbacks.repair(start);
    const firstSend = first.send.mock.results[0]?.value as Promise<unknown>;
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await firstRepair;

    const newerSuccess = {
      ...pendingJob(start + CALLBACK_ENQUEUE_RETRY_MS, 'msg_late_success', { attempts: 2 }),
      dueAt: start + CALLBACK_ENQUEUE_RETRY_MS + 123,
    };
    first.stored.set(successKey, newerSuccess);
    first.callbacks.invalidate();
    lateSuccess.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
    await lateSuccess.promise;
    await firstSend;
    expect(first.stored.get(successKey)).toEqual(newerSuccess);

    const lateRejection = Promise.withResolvers<unknown>();
    const second = createHarness({ send: async () => await lateRejection.promise });
    const rejectionKey = `${CALLBACK_OUTBOX_PREFIX}msg_late_rejection`;
    second.stored.set(rejectionKey, pendingJob(start, 'msg_late_rejection'));
    const secondRepair = second.callbacks.repair(start);
    const secondSend = second.send.mock.results[0]?.value as Promise<unknown>;
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await secondRepair;

    const newerRejection = {
      ...pendingJob(start + CALLBACK_ENQUEUE_RETRY_MS, 'msg_late_rejection', { attempts: 2 }),
      dueAt: start + CALLBACK_ENQUEUE_RETRY_MS + 456,
    };
    second.stored.set(rejectionKey, newerRejection);
    second.callbacks.invalidate();
    lateRejection.reject(new Error('late queue failure'));
    const secondSendAssertion = expect(secondSend).rejects.toThrow('late queue failure');
    await expect(lateRejection.promise).rejects.toThrow('late queue failure');
    await secondSendAssertion;
    expect(second.stored.get(rejectionKey)).toEqual(newerRejection);
  });

  it('abandons a timed-out entry once the maximum attempt policy is exhausted', async () => {
    const start = useFakeClock();
    const stalled = Promise.withResolvers<never>();
    const { callbacks, stored } = createHarness({ send: async () => await stalled.promise });
    const key = `${CALLBACK_OUTBOX_PREFIX}msg_exhausted`;
    stored.set(
      key,
      pendingJob(start, 'msg_exhausted', { attempts: CALLBACK_ENQUEUE_MAX_ATTEMPTS - 1 })
    );

    const repair = callbacks.repair(start);
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await repair;

    expect(stored.has(key)).toBe(false);
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(callbacks.nextCallbackDueAt()).toBeUndefined();
  });

  it('stops single sends after timeout and defers unsent entries without consuming attempts', async () => {
    const start = useFakeClock();
    const first = Promise.withResolvers<never>();
    let calls = 0;
    const { callbacks, stored, sent } = createHarness({
      send: async () => {
        calls += 1;
        if (calls === 1) await first.promise;
      },
    });
    for (const messageId of ['msg_0', 'msg_1', 'msg_2']) {
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, pendingJob(start, messageId));
    }

    const repair = callbacks.repair(start);
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await repair;

    expect(calls).toBe(1);
    expect(stored.get(`${CALLBACK_OUTBOX_PREFIX}msg_0`)).toMatchObject({
      attempts: 1,
      dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
    });
    for (const messageId of ['msg_1', 'msg_2']) {
      expect(stored.get(`${CALLBACK_OUTBOX_PREFIX}${messageId}`)).toMatchObject({
        attempts: 0,
        dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
      });
    }
    expect(callbacks.nextCallbackDueAt()).toBe(start + CALLBACK_ENQUEUE_RETRY_MS);

    await callbacks.repair(start + CALLBACK_ENQUEUE_RETRY_MS);
    expect(calls).toBe(4);
    expect(
      sent.map(message => ('messageId' in message.payload ? message.payload.messageId : undefined))
    ).toEqual(['msg_0', 'msg_0', 'msg_1', 'msg_2']);
    expect(stored.size).toBe(0);
  });

  it('stops batch dispatch after timeout and defers a backlog without consuming attempts', async () => {
    const start = useFakeClock();
    const first = Promise.withResolvers<never>();
    let calls = 0;
    const { callbacks, stored, batches } = createHarness({
      sendBatch: async () => {
        calls += 1;
        if (calls === 1) await first.promise;
      },
    });
    for (let index = 0; index < 250; index += 1) {
      const messageId = `msg_${index}`;
      stored.set(`${CALLBACK_OUTBOX_PREFIX}${messageId}`, pendingJob(start, messageId));
    }

    const repair = callbacks.repair(start);
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await repair;

    expect(calls).toBe(1);
    expect(batches.map(batch => batch.length)).toEqual([100]);
    for (let index = 0; index < 100; index += 1) {
      expect(stored.get(`${CALLBACK_OUTBOX_PREFIX}msg_${index}`)).toMatchObject({
        attempts: 1,
        dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
      });
    }
    for (let index = 100; index < 250; index += 1) {
      expect(stored.get(`${CALLBACK_OUTBOX_PREFIX}msg_${index}`)).toMatchObject({
        attempts: 0,
        dueAt: start + CALLBACK_ENQUEUE_RETRY_MS,
      });
    }
    expect(callbacks.nextCallbackDueAt()).toBe(start + CALLBACK_ENQUEUE_RETRY_MS);

    const retryAt = start + CALLBACK_ENQUEUE_RETRY_MS;
    await callbacks.repair(retryAt);
    expect(batches.map(batch => batch.length)).toEqual([100, 100, 100, 50]);
    expect(stored.size).toBe(0);
  });

  it('preserves callback identity, trace and signing across a timed-out retry', async () => {
    const start = useFakeClock();
    const traceContext = {
      traceparent: `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
      tracestate: 'kilo=test',
    };
    const stalled = Promise.withResolvers<never>();
    let calls = 0;
    const { callbacks, stored, sent } = createHarness({
      send: async () => {
        calls += 1;
        if (calls === 1) await stalled.promise;
      },
      signJob: () => 'provenance',
    });
    stored.set(
      `${CALLBACK_OUTBOX_PREFIX}msg_retry`,
      pendingJob(start, 'msg_retry', { traceContext })
    );

    const repair = callbacks.repair(start);
    await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
    await repair;
    await callbacks.repair(start + CALLBACK_ENQUEUE_RETRY_MS);

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1]).toMatchObject({
      payload: { messageId: 'msg_retry', idempotencyKey: 'msg_retry' },
      trace_context: traceContext,
      provenance: 'provenance',
    });
    expect(stored.size).toBe(0);
  });
});

describe('control-plane callback outbox schema', () => {
  const canonicalJob = {
    target: { url: 'https://example.com/callback' },
    payload: {
      sessionId: 'workspace_activity',
      cloudAgentSessionId: 'workspace_activity',
      executionId: 'msg_legacy',
      status: 'interrupted' as const,
      errorMessage: 'partial text',
      errorMessageTruncation: { originalUtf8ByteLength: 10, retainedUtf8ByteLength: 4 },
    },
    webhookAuth: 'sts' as const,
  };

  it('round-trips canonical payloads, truncation metadata, and unknown fields', () => {
    const pending = {
      attempts: 1,
      dueAt: 123,
      job: {
        ...canonicalJob,
        futureJobField: 'kept',
        target: { ...canonicalJob.target, futureTargetField: 'kept' },
        payload: { ...canonicalJob.payload, futurePayloadField: 'kept' },
      },
    };
    expect(parseCallbackOutboxValue(pending)).toEqual(pending);
  });

  it('rejects malformed callback payloads and truncation metadata', () => {
    const pending = { attempts: 0, dueAt: 123, job: canonicalJob };
    expect(
      parseCallbackOutboxValue({
        ...pending,
        job: { ...pending.job, payload: { ...pending.job.payload, status: 'unknown' } },
      })
    ).toBeUndefined();
    expect(
      parseCallbackOutboxValue({
        ...pending,
        job: {
          ...pending.job,
          payload: {
            ...pending.job.payload,
            errorMessageTruncation: { originalUtf8ByteLength: -1, retainedUtf8ByteLength: 4 },
          },
        },
      })
    ).toBeUndefined();
    expect(
      parseCallbackOutboxValue({
        ...pending,
        job: { ...pending.job, webhookAuth: 'invalid' },
      })
    ).toBeUndefined();
  });

  it('requires valid parent routing context for workspace callback targets', () => {
    const workspaceJob = {
      ...canonicalJob,
      target: { url: 'workspace:new-chat' },
    };
    expect(
      parseCallbackOutboxValue({ attempts: 0, dueAt: 123, job: workspaceJob })
    ).toBeUndefined();
    expect(
      parseCallbackOutboxValue({
        attempts: 0,
        dueAt: 123,
        job: {
          ...workspaceJob,
          parentSession: { userId: '', messageId: 'msg_0123456789abABCDEFGHIJKLMN' },
        },
      })
    ).toBeUndefined();
    expect(
      parseCallbackOutboxValue({
        attempts: 0,
        dueAt: 123,
        job: { ...workspaceJob, parentSession: { userId: 'user', messageId: 'legacy' } },
      })
    ).toBeUndefined();
    const valid = {
      attempts: 0,
      dueAt: 123,
      job: {
        ...workspaceJob,
        parentSession: { userId: 'user', messageId: 'msg_0123456789abABCDEFGHIJKLMN' },
      },
    };
    expect(parseCallbackOutboxValue(valid)).toEqual(valid);
  });
});

describe('control-plane child question callback bounds', () => {
  afterEach(() => vi.useRealTimers());

  function question(id: string, text = 'Continue?') {
    return {
      id,
      questions: [
        {
          question: text,
          header: 'Continue',
          options: [{ label: 'Yes', description: 'Go' }],
        },
      ],
    };
  }

  function createHarness() {
    const stored = new Map<string, unknown>();
    const sent: PendingCallbackJob['job'][] = [];
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: unknown) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as DurableObjectStorage['kv'],
      },
      getMetadata: () => ({
        ...metadata,
        parentCloudAgentSessionId: 'workspace_parent',
        callback: { target: { url: 'workspace:new-chat', launchingSessionId: 'workspace_parent' } },
      }),
      getCallbackQueue: () => ({
        send: async (job: PendingCallbackJob['job']) => {
          sent.push(job);
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    return { stored, sent, callbacks };
  }

  function useFakeClock(start = 1_000_000) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    return start;
  }

  it('caps pending question callbacks even when the rate window has rolled', () => {
    const start = useFakeClock();
    const { callbacks } = createHarness();
    for (let index = 0; index < 4; index++) {
      vi.setSystemTime(start + index * (QUESTION_CALLBACK_WINDOW_MS + 1));
      expect(callbacks.persistQuestionCallback(question(`q-${index}`))).toBe(true);
    }
    vi.setSystemTime(start + 5 * (QUESTION_CALLBACK_WINDOW_MS + 1));
    expect(callbacks.persistQuestionCallback(question('q-overflow'))).toBe(false);
  });

  it('enforces the sliding window across outbox drains', async () => {
    const start = useFakeClock();
    const { callbacks, stored } = createHarness();
    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-${index}`))).toBe(true);
    }
    await callbacks.repair();
    expect(
      Array.from(stored.keys()).filter(key => key.startsWith(CALLBACK_OUTBOX_PREFIX))
    ).toHaveLength(0);
    expect(callbacks.persistQuestionCallback(question('q-after-drain'))).toBe(false);
    vi.setSystemTime(start + QUESTION_CALLBACK_WINDOW_MS + 1);
    expect(callbacks.persistQuestionCallback(question('q-after-drain'))).toBe(true);
  });

  it('caps total question callbacks over the session lifetime', async () => {
    let now = useFakeClock();
    const { callbacks } = createHarness();
    for (let round = 0; round < 5; round++) {
      vi.setSystemTime(now);
      for (let index = 0; index < 4; index++) {
        expect(callbacks.persistQuestionCallback(question(`q-${round}-${index}`))).toBe(true);
      }
      await callbacks.repair();
      now += QUESTION_CALLBACK_WINDOW_MS + 1;
    }
    vi.setSystemTime(now);
    expect(callbacks.persistQuestionCallback(question('q-session-overflow'))).toBe(false);
  });

  it('deduplicates question IDs across repairs without spending budget', async () => {
    const start = useFakeClock();
    const { callbacks } = createHarness();
    expect(callbacks.persistQuestionCallback(question('q-duplicate'))).toBe(true);
    await callbacks.repair();
    vi.setSystemTime(start + QUESTION_CALLBACK_WINDOW_MS + 1);
    expect(callbacks.persistQuestionCallback(question('q-duplicate'))).toBe(false);
    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-fresh-${index}`))).toBe(true);
    }
  });

  it('rejects oversized question IDs without consuming budget', () => {
    useFakeClock();
    const { callbacks } = createHarness();
    expect(
      callbacks.persistQuestionCallback(question('x'.repeat(QUESTION_CALLBACK_MAX_ID_LENGTH + 1)))
    ).toBe(false);
    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-${index}`))).toBe(true);
    }
  });

  it('does not spend budget on invalid or oversized question payloads', () => {
    useFakeClock();
    const { callbacks } = createHarness();
    expect(callbacks.persistQuestionCallback({ id: 'missing-questions' })).toBe(false);
    expect(
      callbacks.persistQuestionCallback(
        question('q-huge', 'x'.repeat(CALLBACK_QUEUE_MAX_SERIALIZED_BYTES))
      )
    ).toBe(false);
    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-${index}`))).toBe(true);
    }
  });

  it('does not block terminal batch callbacks when question limits are exhausted', () => {
    useFakeClock();
    const { callbacks } = createHarness();
    for (let index = 0; index < 4; index++) {
      expect(callbacks.persistQuestionCallback(question(`q-${index}`))).toBe(true);
    }
    const message = {
      messageId: 'original_user',
      intent: { agent: {} },
      state: 'completed',
      createdAt: 1,
      acceptedAt: 2,
      settledAt: 3,
      reason: null,
    } as SessionMessage;
    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
  });

  it('ignores non-outbox KV keys when enumerating pending callbacks', () => {
    useFakeClock();
    const { callbacks, stored } = createHarness();
    stored.set(QUESTION_CALLBACK_STATE_KEY, { corrupted: true });
    expect(callbacks.pendingCallbackCount()).toBe(0);
    expect(callbacks.persistQuestionCallback(question('q-1'))).toBe(true);
    expect(callbacks.pendingCallbackCount()).toBe(1);
  });
});

describe('control-plane callback compute account limit', () => {
  function callbackPayloadFor(message: SessionMessage, computeAccountLimitCode = true) {
    const stored = new Map<string, PendingCallbackJob>();
    const callbacks = createMessageCallbacks({
      storage: {
        kv: {
          get: <T>(key: string) => stored.get(key) as T | undefined,
          put: (key: string, value: PendingCallbackJob) => {
            stored.set(key, value);
          },
          delete: (key: string) => stored.delete(key),
          list: () => stored,
        } as DurableObjectStorage['kv'],
      },
      getMetadata: () => metadata,
      getCallbackQueue: () => undefined,
      computeAccountLimitCodeEnabled: () => computeAccountLimitCode,
      getTurnAssistantAnswersForUserMessage: () => ({ finalAnswer: null, recentAnswers: [] }),
    });
    expect(callbacks.persistDrainedBatchCallback([message], new Set([message.messageId]))).toBe(
      true
    );
    const job = stored.get(`${CALLBACK_OUTBOX_PREFIX}${message.messageId}`)?.job;
    return job && !('type' in job) ? job.payload : undefined;
  }

  const quotaMessage = {
    messageId: 'msg_quota',
    intent: { agent: {} },
    state: 'failed',
    createdAt: 1,
    acceptedAt: null,
    settledAt: 2,
    reason: 'byoc_aws_quota_exceeded',
  } as SessionMessage;

  it('keeps the legacy callback failure before activation', () => {
    const payload = callbackPayloadFor(quotaMessage, false);

    expect(payload).toMatchObject({
      status: 'failed',
      errorMessage: messageFailureText('byoc_aws_quota_exceeded'),
      failure: {
        stage: 'pre_dispatch',
        code: 'container_limit_reached',
        message:
          'Concurrent container limit reached. Stop an existing container before starting another.',
      },
      clientError: {
        code: 'CONTAINER_LIMIT_REACHED',
        retryable: false,
      },
    });
  });

  it('carries the compute account limit code, quota guidance and a non-retryable client error', () => {
    const payload = callbackPayloadFor(quotaMessage);
    const awsMessage = messageFailureText('byoc_aws_quota_exceeded');

    expect(payload).toMatchObject({
      status: 'failed',
      errorMessage: awsMessage,
      failure: {
        stage: 'pre_dispatch',
        code: 'compute_account_limit_reached',
        message:
          'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
      },
      clientError: {
        code: 'COMPUTE_ACCOUNT_LIMIT_REACHED',
        message: awsMessage,
        retryable: false,
      },
    });
    expect(payload?.failure?.message).not.toContain('container');
    expect(awsMessage).toContain('AWS account');
  });

  it('lets a reader that predates the new code keep the failed outcome and AWS message', () => {
    const payload = callbackPayloadFor(quotaMessage);
    if (payload === undefined) throw new Error('missing quota callback payload');

    // The callback readers deployed before this change have a strict failure
    // contract that does not know the new code, so the whole failure object is
    // dropped. The top-level status and errorMessage still carry the failed
    // outcome and the actionable AWS message.
    const frozenLegacyFailureCodeSchema = z
      .enum(CLOUD_AGENT_FAILURE_CODES)
      .refine(code => code !== 'compute_account_limit_reached');
    const FrozenLegacySafeFailureSchema = CloudAgentSafeFailureSchema.safeExtend({
      code: frozenLegacyFailureCodeSchema.optional(),
    });
    const FrozenLegacyCallbackFailureSchema = z.preprocess(failure => {
      const parsed = FrozenLegacySafeFailureSchema.safeParse(failure);
      return parsed.success ? parsed.data : undefined;
    }, FrozenLegacySafeFailureSchema.optional());
    const LegacyCallbackPayloadSchema = z.object({
      status: z.enum(['completed', 'failed', 'interrupted']),
      errorMessage: z.string().optional(),
      failure: FrozenLegacyCallbackFailureSchema,
    });

    const legacy = LegacyCallbackPayloadSchema.parse(payload);
    expect(legacy.failure).toBeUndefined();
    expect(legacy.status).toBe('failed');
    expect(legacy.failure?.message ?? legacy.errorMessage).toBe(
      messageFailureText('byoc_aws_quota_exceeded')
    );
  });
});
