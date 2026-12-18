import { describe, expect, it, vi } from 'vitest';
import type * as Zod from 'zod';
import {
  persistSandboxControlSessionEvent,
  publicEventProperties,
  type SandboxControlSessionEventInput,
} from './sandbox-control-event.js';

const schemaConstructions = vi.hoisted(() => ({ count: 0 }));

vi.mock('zod', async importOriginal => {
  const actual = await importOriginal<typeof Zod>();
  const countConstruction =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      schemaConstructions.count += 1;
      return fn(...args);
    };
  return {
    ...actual,
    z: {
      ...actual.z,
      object: countConstruction(actual.z.object as unknown as (...args: unknown[]) => unknown),
      record: countConstruction(actual.z.record as unknown as (...args: unknown[]) => unknown),
    },
  } as unknown as typeof actual;
});

const carriers = [
  {
    type: 'message.updated',
    properties: (error: unknown) => ({
      sessionID: 'kilo_fixture',
      info: { id: 'msg_fixture', role: 'assistant', error },
    }),
  },
  {
    type: 'message.part.updated',
    properties: (error: unknown) => ({
      sessionID: 'kilo_fixture',
      part: {
        id: 'part_fixture',
        messageID: 'msg_fixture',
        type: 'retry',
        attempt: 2,
        time: { created: 1 },
        error,
      },
    }),
  },
  {
    type: 'session.error',
    properties: (error: unknown) => ({ sessionID: 'kilo_fixture', error }),
  },
];

function deliver(payload: SandboxControlSessionEventInput) {
  const eventQueries = {
    insert: vi.fn().mockReturnValue(1),
    upsert: vi.fn().mockReturnValue(1),
    insertUnique: vi.fn().mockReturnValue(1),
  };
  const broadcast = vi.fn();
  persistSandboxControlSessionEvent({
    sessionId: 'workspace_fixture',
    payload,
    eventQueries,
    broadcast,
  });
  const live = JSON.parse(broadcast.mock.calls[0][0].payload);
  const storedCall = eventQueries.upsert.mock.calls[0] ?? eventQueries.insert.mock.calls[0];
  return { live, stored: JSON.parse(storedCall[0].payload) };
}

describe('session event public projection', () => {
  it('sanitizes native v2 assistant and retry failures without changing the source', () => {
    const error = { type: 'api', message: 'private-provider-body', status: 429 };
    const message = {
      id: 'msg_native',
      type: 'assistant',
      time: { created: 1 },
      error,
      retry: { attempt: 2, at: 3, error },
    };
    const projected = publicEventProperties({
      type: 'conversation.message.updated',
      properties: { message },
    });
    expect(projected).toMatchObject({
      message: {
        error: { type: 'api', message: 'Assistant request was rate limited', status: 429 },
        retry: { error: { message: 'Assistant request was rate limited' } },
      },
    });
    expect(JSON.stringify(projected)).not.toContain('private-provider');
    expect(message.error.message).toBe('private-provider-body');
  });

  it('sanitizes native v2 live failure events and retains their identity', () => {
    const projected = publicEventProperties({
      type: 'conversation.event',
      properties: {
        sessionID: 'ses_native',
        event: {
          id: 'evt_native',
          type: 'session.retry.scheduled',
          data: {
            sessionID: 'ses_native',
            error: { type: 'api', message: 'private-provider-body', status: 503 },
          },
        },
      },
    });
    expect(projected).toMatchObject({
      event: { id: 'evt_native', data: { error: { message: 'Assistant service is unavailable' } } },
    });
    expect(JSON.stringify(projected)).not.toContain('private-provider');
  });

  it.each([undefined, 200, 429])('projects a typed ChatGPT limit with status %s', status => {
    const projected = publicEventProperties({
      type: 'conversation.event',
      properties: {
        sessionID: 'ses_native',
        event: {
          id: 'evt_native',
          type: 'session.execution.failed',
          data: {
            error: { type: 'provider.chatgpt-limit', message: 'fixture provider error', status },
          },
        },
      },
    });

    expect(projected).toMatchObject({
      event: {
        data: {
          error: {
            type: 'provider.chatgpt-limit',
            message: 'The ChatGPT usage limit was reached; check usage in ChatGPT settings',
          },
        },
      },
    });
  });

  it.each([
    [
      'Failed to load the Kilo model catalog (HTTP 404). Check your connection and credentials.',
      'The Kilo model catalog could not be loaded (HTTP 404)',
    ],
    [
      'Failed to load the Kilo model catalog (network). Check your connection and credentials.',
      'The Kilo model catalog could not be loaded (network error)',
    ],
    [
      'Failed to load the Kilo model catalog (HTTP 503). Check your connection and credentials.',
      'Assistant service is unavailable',
    ],
    [
      'Model unavailable: kilo/nvidia/nemotron-3-ultra-550b-a55b:free',
      'Assistant request failed: model not found',
    ],
    [
      'Variant unavailable for kilo/nvidia/nemotron-3.5-super-vl:free: instant',
      'The selected model does not support the selected variant',
    ],
    [
      'SessionRunnerModel.ModelUnavailableError: Model unavailable: kilo/example',
      'Assistant request failed: model not found',
    ],
    [
      'SessionRunnerModel.VariantUnavailableError: Variant unavailable for kilo/example: instant',
      'The selected model does not support the selected variant',
    ],
    [
      'SessionRunnerModel.ModelUnavailableError: The selected Kilo team is no longer available. Select another team or clear the team selection.',
      'The organization for this session is not available to this account',
    ],
    [
      'Not signed in to Kilo Gateway. Sign in to load the team model catalog.',
      'The Kilo model catalog could not be loaded',
    ],
  ])(
    'sanitizes the native no-route error %s on the public execution failure event',
    (message, expected) => {
      const projected = publicEventProperties({
        type: 'conversation.event',
        properties: {
          sessionID: 'ses_native',
          event: {
            id: 'evt_native',
            type: 'session.execution.failed',
            data: {
              sessionID: 'ses_native',
              error: {
                type: 'provider.no-route',
                message,
              },
            },
          },
        },
      });
      expect(projected).toMatchObject({
        event: {
          data: {
            error: {
              type: 'provider.no-route',
              message: expected,
            },
          },
        },
      });
    }
  );

  describe.each(carriers)('$type', carrier => {
    it.each([
      {
        error: {
          name: 'APIError',
          data: {
            message: 'fixture failure',
            statusCode: 429,
            isRetryable: true,
            responseHeaders: { authorization: 'fixture-header' },
            responseBody: 'fixture-body',
            metadata: { request: 'fixture-request' },
          },
        },
        expected: 'Assistant request was rate limited',
        sdkError: {
          name: 'APIError',
          data: {
            message: 'Assistant request was rate limited',
            statusCode: 429,
            isRetryable: true,
          },
        },
      },
      {
        error: { name: 'APIError', data: { message: '[BYOK] fixture', statusCode: 400 } },
        expected:
          '[BYOK] Your provider rejected the request. Check your provider account and settings.',
        sdkError: {
          name: 'UnknownError',
          data: {
            message:
              '[BYOK] Your provider rejected the request. Check your provider account and settings.',
          },
        },
      },
      {
        error: { name: 'MessageAbortedError' },
        expected: 'The message was interrupted by the user',
        sdkError: {
          name: 'MessageAbortedError',
          data: { message: 'The message was interrupted by the user' },
        },
      },
      {
        error: { name: 'FixtureError', data: { message: 'fixture-detail' } },
        expected: 'Assistant request failed',
        sdkError: { name: 'UnknownError', data: { message: 'Assistant request failed' } },
      },
    ])('renders the shared public failure message %#', ({ error, expected, sdkError }) => {
      const payload = { type: carrier.type, properties: carrier.properties(error) };
      const original = structuredClone(payload);
      const { live, stored } = deliver(payload);
      const expectedEvent = {
        type: carrier.type,
        event: carrier.type,
        properties: carrier.properties(
          carrier.type === 'message.part.updated' ? sdkError : expected
        ),
      };
      expect(live).toEqual(expectedEvent);
      expect(stored).toEqual(expectedEvent);
      expect(payload).toEqual(original);
    });
  });

  it.each([
    [
      'no_progress',
      'Execution stopped because it made no progress. You can continue in this chat.',
    ],
    [
      'execution_limit',
      'Execution stopped because it reached its time limit. You can continue in this chat.',
    ],
    [
      'agent_restarted',
      'Execution stopped because the agent restarted. You can continue in this chat.',
    ],
    [
      'agent_unresponsive',
      'Execution stopped because Kilo was not responding and was restarted. You can continue in this chat.',
    ],
    [
      'no_progress',
      'Execution stopped while the model request kept retrying: Assistant request was rate limited. You can continue in this chat.',
    ],
  ])('preserves public execution guidance %#', (reason, error) => {
    const properties = { sessionID: 'kilo_fixture', reason, error };
    const { live, stored } = deliver({ type: 'session.error', properties });
    expect(live.properties).toEqual(properties);
    expect(stored.properties).toEqual(properties);
  });

  it('renders a bounded session notice', () => {
    const { live, stored } = deliver({
      type: 'session.error',
      properties: {
        sessionID: 'kilo_fixture',
        reason: 'no_progress',
        error:
          'Execution stopped because it made no progress. You can continue in this chat. fixture-detail',
      },
    });
    expect(live.properties.error).toBe('Assistant request failed');
    expect(stored.properties.error).toBe('Assistant request failed');
  });

  it.each([undefined, null])('preserves optional part errors: %s', error => {
    const properties = {
      part: { id: 'part_fixture', messageID: 'msg_fixture', type: 'text', text: 'hello', error },
    };
    const { live, stored } = deliver({ type: 'message.part.updated', properties });
    expect(live.properties.part).toEqual(JSON.parse(JSON.stringify(properties.part)));
    expect(stored.properties.part).toEqual(live.properties.part);
  });

  it('returns non-error conversation events by reference without constructing schemas', () => {
    const inputs: SandboxControlSessionEventInput[] = [
      {
        type: 'conversation.message.updated',
        properties: { message: { id: 'msg_plain', role: 'assistant' } },
      },
      {
        type: 'conversation.message.updated',
        properties: { message: { id: 'msg_plain', retry: 'not-a-record' } },
      },
      { type: 'conversation.message.updated', properties: { message: null } },
      { type: 'conversation.message.updated', properties: { message: [] } },
      {
        type: 'conversation.event',
        properties: { event: { id: 'evt_plain', data: { sessionID: 'ses_plain' } } },
      },
      { type: 'conversation.event', properties: { event: { id: 'evt_plain', data: null } } },
      { type: 'conversation.event', properties: { event: { id: 'evt_plain', data: [] } } },
      { type: 'conversation.event', properties: { event: [] } },
    ];
    for (const input of inputs) {
      const before = schemaConstructions.count;
      expect(publicEventProperties(input)).toBe(input.properties);
      expect(schemaConstructions.count).toBe(before);
    }
  });

  it('constructs no schemas for non-conversation event types', () => {
    const inputs: SandboxControlSessionEventInput[] = [
      { type: 'message.updated', properties: { info: { id: 'msg_plain', role: 'assistant' } } },
      { type: 'message.part.updated', properties: { part: { id: 'part_plain', type: 'text' } } },
      { type: 'session.turn.close', properties: { reason: 'done' } },
      { type: 'session.error', properties: { reason: 'no_progress', error: 'safe error' } },
    ];
    const before = schemaConstructions.count;
    for (const input of inputs) {
      publicEventProperties(input);
    }
    expect(schemaConstructions.count).toBe(before);
  });

  it('does not enumerate conversation records when no projection is needed', () => {
    let messageKeys = 0;
    const message = new Proxy(
      { id: 'msg_plain', role: 'assistant' },
      {
        ownKeys(target) {
          messageKeys += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    let eventKeys = 0;
    let dataKeys = 0;
    const data = new Proxy(
      { sessionID: 'ses_plain' },
      {
        ownKeys(target) {
          dataKeys += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    const event = new Proxy(
      { id: 'evt_plain', data },
      {
        ownKeys(target) {
          eventKeys += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    const before = schemaConstructions.count;
    const messageProperties = { message };
    const eventProperties = { event };
    expect(
      publicEventProperties({ type: 'conversation.message.updated', properties: messageProperties })
    ).toBe(messageProperties);
    expect(publicEventProperties({ type: 'conversation.event', properties: eventProperties })).toBe(
      eventProperties
    );
    expect(messageKeys).toBe(0);
    expect(eventKeys).toBe(0);
    expect(dataKeys).toBe(0);
    expect(schemaConstructions.count).toBe(before);
  });

  it('projects retry-only errors without mutating the source message', () => {
    const error = { type: 'api', message: 'private-retry-body', status: 429 };
    const retry = { attempt: 2, at: 3, error };
    const message = { id: 'msg_retry', role: 'assistant', retry };
    const properties = { sessionID: 'ses_plain', message };
    const before = schemaConstructions.count;
    const projected = publicEventProperties({
      type: 'conversation.message.updated',
      properties,
    });
    expect(schemaConstructions.count).toBe(before);
    expect(projected).not.toBe(properties);
    expect(projected.message).not.toBe(message);
    expect(projected.message).not.toHaveProperty('error');
    expect(projected.message).toMatchObject({
      id: 'msg_retry',
      role: 'assistant',
      retry: {
        attempt: 2,
        at: 3,
        error: { type: 'api', message: 'Assistant request was rate limited', status: 429 },
      },
    });
    expect(JSON.stringify(projected)).not.toContain('private-retry-body');
    expect(message).toEqual({ id: 'msg_retry', role: 'assistant', retry });
  });

  it('maps invalid conversation errors to undefined while retaining sibling fields', () => {
    const properties = {
      sessionID: 'ses_plain',
      message: {
        id: 'msg_invalid',
        role: 'assistant',
        error: { type: 'api' },
        retry: { attempt: 2 },
      },
    };
    const before = schemaConstructions.count;
    const projected = publicEventProperties({
      type: 'conversation.message.updated',
      properties,
    });
    const markedEvent = publicEventProperties({
      type: 'conversation.event',
      properties: {
        sessionID: 'ses_plain',
        event: { id: 'evt_invalid', data: { error: { type: 'api' } } },
      },
    });
    expect(schemaConstructions.count).toBe(before);
    expect(markedEvent).toMatchObject({
      event: { id: 'evt_invalid', data: { error: undefined } },
    });
    const message = projected.message as Record<string, unknown>;
    expect(message).toMatchObject({ id: 'msg_invalid', role: 'assistant' });
    expect(message).toHaveProperty('error', undefined);
    expect(message.retry).toEqual({ attempt: 2, error: undefined });
    expect(properties.message).toEqual({
      id: 'msg_invalid',
      role: 'assistant',
      error: { type: 'api' },
      retry: { attempt: 2 },
    });
  });

  it('preserves contract-owned tool state', () => {
    const properties = {
      part: {
        id: 'part_fixture',
        messageID: 'msg_fixture',
        type: 'tool',
        state: { status: 'error', error: 'tool result', metadata: { sessionId: 'child_session' } },
      },
    };
    const { live, stored } = deliver({ type: 'message.part.updated', properties });
    expect(live.properties).toEqual(properties);
    expect(stored.properties).toEqual(properties);
  });
});

describe('auto-commit completion storage', () => {
  function store(properties: Record<string, unknown>) {
    const eventQueries = {
      insert: vi.fn().mockReturnValue(1),
      upsert: vi.fn().mockReturnValue(1),
      insertUnique: vi.fn().mockReturnValue(1),
    };
    persistSandboxControlSessionEvent({
      sessionId: 'workspace_fixture',
      payload: { type: 'autocommit_completed', properties },
      eventQueries,
      broadcast: vi.fn(),
    });
    return eventQueries.upsert.mock.calls.map(([call]) => call.entityId);
  }

  it('keeps one completion for a message that names no repository', () => {
    expect(store({ messageId: 'a1', success: true, skipped: true })).toEqual(['autocommit/a1']);
  });

  it('keeps a completion for each repository of the same message', () => {
    const first = store({ messageId: 'a1', success: false, repository: 'acme/web' });
    const second = store({ messageId: 'a1', success: true, skipped: true, repository: 'acme/api' });
    expect(first).toEqual(['autocommit/a1/acme/web']);
    expect(second).toEqual(['autocommit/a1/acme/api']);
  });
});
