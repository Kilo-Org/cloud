import { type ModelClientService, type ModelEvent, type ModelRequest } from '@kilocode/harness-sdk';
import { Effect, Result, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { backendFailureKey } from './backend-target';
import {
  type NativeAvailability,
  type NativeModelBridge,
  nativeModelClient,
} from './native-model-client';
import {
  answered,
  answerWith,
  AVAILABLE,
  call,
  collect,
  fakeBridge,
  request,
  type Script,
} from './native-model-client.test-helpers';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

describe('native on-device model client with tools', () => {
  const TOOLS: NativeAvailability = { ...AVAILABLE, tools: true };

  async function said(client: ModelClientService, asked = request): Promise<ModelEvent[]> {
    const result = await Effect.runPromise(Effect.result(Stream.runCollect(client.stream(asked))));
    if (Result.isFailure(result)) {
      throw new Error('Expected the answer to finish');
    }
    return [...result.success];
  }

  function toolBridge(script: Script) {
    const fake = fakeBridge(script);
    fake.bridge.availability.mockResolvedValue(TOOLS);
    return fake;
  }

  it('sends paired tool calls and outputs, and the tools Foundation Models can take', async () => {
    const { bridge } = toolBridge(answerWith({}));
    const asked: ModelRequest = {
      ...request,
      tools: [
        ...(request.tools ?? []),
        {
          name: 'lookup',
          description: 'Looks something up',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'What to find' } },
            required: ['query'],
          },
        },
        {
          name: 'merge',
          description: 'Needs a union',
          parameters: {
            type: 'object',
            properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
            required: ['value'],
          },
        },
      ],
      prompt: {
        ...request.prompt,
        messages: [
          {
            role: 'assistant',
            cache: false,
            parts: [{ kind: 'toolCall', callId: 'never-answered', name: 'time', arguments: '{}' }],
          },
          ...request.prompt.messages,
        ],
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await said(nativeModelClient(bridge), asked);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[native-model] tool left out: merge: value: anyOf'
    );
    warn.mockRestore();
    expect(bridge.generate).toHaveBeenCalledExactlyOnceWith({
      id: expect.any(String),
      system: 'Be brief.\n\nAnswer in English.',
      messages: [
        { role: 'user', text: 'What is Kilo?' },
        { role: 'assistant', text: 'A coding agent.' },
        { role: 'toolCalls', calls: [{ id: 'call', name: 'time', arguments: '{}' }] },
        { role: 'toolOutput', callId: 'call', name: 'time', text: 'noon' },
        { role: 'user', text: 'Thanks' },
      ],
      maxTokens: 1000,
      tools: [
        {
          name: 'time',
          description: 'Current time',
          parameters: JSON.stringify({ type: 'object', properties: [] }),
        },
        {
          name: 'lookup',
          description: 'Looks something up',
          parameters: JSON.stringify({
            type: 'object',
            properties: [
              {
                name: 'query',
                description: 'What to find',
                optional: false,
                schema: { type: 'string', description: 'What to find' },
              },
            ],
          }),
        },
      ],
    });
  });

  it('ends the round on the calls, then resumes the same generation with their results', async () => {
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    expect(await said(client)).toEqual([
      { kind: 'toolCall', call },
      {
        kind: 'done',
        stop: 'tools',
        usage: expect.objectContaining({ cacheReadTokens: 0, cacheWriteTokens: 0 }),
      },
    ]);
    // The generation waits for the results; nothing stops it.
    expect(bridge.cancel).not.toHaveBeenCalled();
    const id = bridge.generate.mock.calls[0]?.[0].id ?? '';

    bridge.resume.mockImplementation(async resumed => {
      // The native module sends its events after it receives the results.
      await Promise.resolve();
      emit({ id: resumed, kind: 'delta', text: 'It is noon.' });
      emit({
        id: resumed,
        kind: 'done',
        stop: 'end',
        usageSource: 'counted',
        inputTokens: 90,
        outputTokens: 4,
      });
    });
    const second = await said(client, answered([{ callId: call.id, body: '12:00' }]));
    expect(bridge.resume).toHaveBeenCalledExactlyOnceWith(id, [{ callId: call.id, body: '12:00' }]);
    expect(bridge.generate).toHaveBeenCalledOnce();
    expect(second).toEqual([
      { kind: 'delta', text: 'It is noon.' },
      {
        kind: 'done',
        stop: 'end',
        usage: { inputTokens: 90, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('answers a resumed call itself when the round offers no tools, so the model answers', async () => {
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    const again = { id: 'fm-call-2', name: 'time', arguments: '{}' };
    bridge.resume.mockImplementation(async (resumed, results) => {
      await Promise.resolve();
      if (results[0]?.callId === call.id) {
        emit({ id: resumed, kind: 'toolCalls', calls: [again] });
        return;
      }
      emit({ id: resumed, kind: 'delta', text: 'It is noon.' });
      emit({ id: resumed, kind: 'done', stop: 'end', usageSource: 'unavailable' });
    });
    const last = await said(client, {
      ...answered([{ callId: call.id, body: '12:00' }]),
      tools: undefined,
    });
    expect(last.map(event => event.kind)).toEqual(['delta', 'done']);
    expect(last.at(-1)).toMatchObject({ stop: 'end' });
    expect(bridge.resume).toHaveBeenLastCalledWith(expect.any(String), [
      { callId: again.id, body: expect.stringContaining('No tool can run') },
    ]);
    expect(bridge.resume).toHaveBeenCalledTimes(2);
  });

  it('fails and stops the generation when the model calls again after the refusal', async () => {
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    const waiting = bridge.generate.mock.calls[0]?.[0].id;
    let calls = 0;
    bridge.resume.mockImplementation(async resumed => {
      await Promise.resolve();
      calls += 1;
      emit({ id: resumed, kind: 'toolCalls', calls: [{ ...call, id: `fm-call-${calls + 1}` }] });
    });
    const result = await collect(
      bridge,
      client.stream({ ...answered([{ callId: call.id, body: '12:00' }]), tools: undefined })
    );
    expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
      'modelChat.localModels.failed'
    );
    expect(bridge.resume).toHaveBeenCalledTimes(2);
    expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith(waiting);
  });

  it('a second answer does not cancel a generation that is waiting for its tool results', async () => {
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    const waiting = bridge.generate.mock.calls[0]?.[0].id;

    // Another chat asks the same on-device model while this one waits between
    // rounds. It must not cancel the round that owns the generation, and it
    // must not take its slot.
    const refused = await collect(bridge, client.stream({ ...request, cacheKey: 'chat-b' }));
    expect(Result.isFailure(refused) && backendFailureKey(refused.failure)).toBe(
      'modelChat.localModels.busy'
    );
    expect(bridge.cancel).not.toHaveBeenCalled();
    expect(bridge.generate).toHaveBeenCalledOnce();

    // The waiting round still answers its own results and finishes.
    bridge.resume.mockImplementation(async resumed => {
      await Promise.resolve();
      emit({ id: resumed, kind: 'delta', text: 'It is noon.' });
      emit({ id: resumed, kind: 'done', stop: 'end', usageSource: 'unavailable' });
    });
    const second = await said(client, answered([{ callId: call.id, body: '12:00' }]));
    expect(bridge.resume).toHaveBeenCalledExactlyOnceWith(waiting, [
      { callId: call.id, body: '12:00' },
    ]);
    expect(second.map(event => event.kind)).toEqual(['delta', 'done']);
    expect(bridge.generate).toHaveBeenCalledOnce();
  });

  it('cancels the round that chat abandoned, and starts a fresh generation', async () => {
    // Stop, a closed chat, or a sign-out interrupts a turn while its tools run:
    // the round can never be answered, and holding it would leave the shared
    // on-device model busy for every later ask.
    let round = 0;
    const { bridge } = toolBridge((native, send) => {
      round += 1;
      if (round === 1) {
        send({ id: native.id, kind: 'toolCalls', calls: [call] });
        return;
      }
      send({ id: native.id, kind: 'delta', text: 'Fresh answer.' });
      send({ id: native.id, kind: 'done', stop: 'end', usageSource: 'unavailable' });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    const waiting = bridge.generate.mock.calls[0]?.[0].id;

    // The same chat asks again, with no results: it is a new exchange.
    const next = await said(client);

    expect(next.map(event => event.kind)).toEqual(['delta', 'done']);
    expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith(waiting);
    expect(bridge.generate).toHaveBeenCalledTimes(2);
    expect(bridge.generate.mock.calls[1]?.[0].id).not.toBe(waiting);
  });

  it('refuses results that answer no waiting generation, and leaves that round alone', async () => {
    const { bridge } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    const result = await collect(bridge, client.stream(answered([{ callId: 'other', body: 'x' }])));
    expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
      'modelChat.localModels.busy'
    );
    expect(bridge.cancel).not.toHaveBeenCalled();
    expect(bridge.resume).not.toHaveBeenCalled();
    expect(bridge.generate).toHaveBeenCalledOnce();
  });

  it('does not start again when a token generation fails after the tool calls ran', async () => {
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
    });
    const client = nativeModelClient(bridge);
    await said(client);
    bridge.resume.mockImplementation(async resumed => {
      await Promise.resolve();
      emit({ id: resumed, kind: 'error', reason: 'token_generation_failed' });
    });
    const result = await collect(
      bridge,
      client.stream(answered([{ callId: call.id, body: '12:00' }]))
    );
    expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
      'modelChat.localModels.failed'
    );
    expect(bridge.resume).toHaveBeenCalledOnce();
    expect(bridge.generate).toHaveBeenCalledOnce();
  });

  it('ends the round on the tool calls, so a later failure of that attempt starts nothing', async () => {
    const failsTokenGeneration = Object.assign(new Error('token_generation_failed'), {
      code: 'token_generation_failed',
    });
    const { bridge } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call] });
      send({ id: native.id, kind: 'error', reason: 'token_generation_failed' });
      throw failsTokenGeneration;
    });
    expect(await said(nativeModelClient(bridge))).toEqual([
      { kind: 'toolCall', call },
      expect.objectContaining({ kind: 'done', stop: 'tools' }),
    ]);
    expect(bridge.generate).toHaveBeenCalledOnce();
  });
  it('keeps a provider without the tool loop text-only', async () => {
    const { bridge } = toolBridge(answerWith({}));
    await said(nativeModelClient({ ...bridge, resume: undefined }));
    const sent = bridge.generate.mock.calls[0]?.[0];
    expect(sent).not.toHaveProperty('tools');
    expect(sent?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('uses a provider-counted tool-round input instead of calling countTokens again', async () => {
    const countTokens = vi
      .fn<NonNullable<NativeModelBridge['countTokens']>>()
      .mockResolvedValue(999);
    const { bridge } = toolBridge((native, emit) => {
      emit({ id: native.id, kind: 'toolCalls', calls: [call], inputTokens: 42 });
    });
    const fake = { ...bridge, countTokens };
    const events = await said(nativeModelClient(fake));
    expect(events).toEqual([
      { kind: 'toolCall', call },
      {
        kind: 'done',
        stop: 'tools',
        usage: {
          inputTokens: 42,
          outputTokens: expect.any(Number),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ]);
    expect(countTokens).not.toHaveBeenCalled();
  });

  it('carries request accounting with resumed results and reuses a matching resumed count', async () => {
    const countTokens = vi
      .fn<NonNullable<NativeModelBridge['countTokens']>>()
      .mockResolvedValue(999);
    const secondCall = { id: 'fm-call-2', name: 'time', arguments: '{}' };
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call], inputTokens: 40 });
    });
    bridge.availability.mockResolvedValue({ ...TOOLS, accounting: true });
    const fake = { ...bridge, countTokens };
    const client = nativeModelClient(fake);
    await said(client);
    bridge.resume.mockImplementation(async (resumed, results) => {
      await Promise.resolve();
      const key = results[0]?.accounting;
      expect(typeof key).toBe('string');
      emit({ id: resumed, kind: 'toolCalls', calls: [secondCall], inputTokens: 77, inputKey: key });
    });
    const resumed = await said(client, answered([{ callId: call.id, body: '12:00' }]));
    expect(resumed).toEqual([
      { kind: 'toolCall', call: secondCall },
      {
        kind: 'done',
        stop: 'tools',
        usage: {
          inputTokens: 77,
          outputTokens: expect.any(Number),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ]);
    expect(bridge.resume).toHaveBeenCalledExactlyOnceWith(expect.any(String), [
      { callId: call.id, body: '12:00', accounting: expect.any(String) },
    ]);
    expect(countTokens).not.toHaveBeenCalled();
  });

  it('does not trust a resumed tool-round count without an input identity', async () => {
    const countTokens = vi
      .fn<NonNullable<NativeModelBridge['countTokens']>>()
      .mockResolvedValue(55);
    const secondCall = { id: 'fm-call-2', name: 'time', arguments: '{}' };
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call], inputTokens: 40 });
    });
    bridge.availability.mockResolvedValue({ ...TOOLS, accounting: true });
    const fake = { ...bridge, countTokens };
    const client = nativeModelClient(fake);
    await said(client);
    bridge.resume.mockImplementation(async (resumed, results) => {
      await Promise.resolve();
      expect(results[0]).toHaveProperty('accounting');
      emit({ id: resumed, kind: 'toolCalls', calls: [secondCall], inputTokens: 77 });
    });
    const resumed = await said(client, answered([{ callId: call.id, body: '12:00' }]));
    expect(resumed).toEqual([
      { kind: 'toolCall', call: secondCall },
      {
        kind: 'done',
        stop: 'tools',
        usage: {
          inputTokens: 55,
          outputTokens: expect.any(Number),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ]);
    expect(countTokens).toHaveBeenCalledOnce();
  });

  it('falls back to countTokens for mismatched or legacy resumed tool-round counts', async () => {
    const countTokens = vi
      .fn<NonNullable<NativeModelBridge['countTokens']>>()
      .mockResolvedValue(55);
    const secondCall = { id: 'fm-call-2', name: 'time', arguments: '{}' };
    const { bridge, emit } = toolBridge((native, send) => {
      send({ id: native.id, kind: 'toolCalls', calls: [call], inputTokens: 40 });
    });
    const fake = { ...bridge, countTokens };
    const client = nativeModelClient(fake);
    await said(client);
    bridge.resume.mockImplementation(async (resumed, results) => {
      await Promise.resolve();
      // The legacy path carries no accounting context; a mismatched key must
      // also fall back rather than trusting an unrelated count.
      expect(results[0]).not.toHaveProperty('accounting');
      emit({
        id: resumed,
        kind: 'toolCalls',
        calls: [secondCall],
        inputTokens: 77,
        inputKey: 'another-request',
      });
    });
    const resumed = await said(client, answered([{ callId: call.id, body: '12:00' }]));
    expect(resumed).toEqual([
      { kind: 'toolCall', call: secondCall },
      {
        kind: 'done',
        stop: 'tools',
        usage: {
          inputTokens: 55,
          outputTokens: expect.any(Number),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ]);
    expect(countTokens).toHaveBeenCalledOnce();
  });
});
