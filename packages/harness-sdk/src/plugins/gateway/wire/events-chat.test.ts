import { expect, it } from 'vitest';
import { remoteWireFor } from '../../remote-model/wires.js';
import { completionsWire } from './completions.js';
import { isChatFrame } from './events-chat.js';
import type { WireFrame } from './wire.js';

const emptyFrame = (): WireFrame => ({
  usage: undefined,
  stop: undefined,
  model: undefined,
  part: undefined,
});

const read = (event: unknown, frame: WireFrame = emptyFrame()): WireFrame => {
  completionsWire.readFrame?.(event, frame);
  return frame;
};

const counted = (value: unknown): { value: unknown; reads: () => number } => {
  let reads = 0;
  const proxies = new WeakMap<object, object>();
  const wrap = (target: unknown): unknown => {
    if (target === null || typeof target !== 'object') {
      return target;
    }
    const cached = proxies.get(target);
    if (cached !== undefined) {
      return cached;
    }
    const proxy = new Proxy(target, {
      get(object, key, receiver) {
        reads += 1;
        return wrap(Reflect.get(object, key, receiver));
      },
    });
    proxies.set(target, proxy);
    return proxy;
  };
  return { value: wrap(value), reads: () => reads };
};

const separateReads = (raw: unknown): number => {
  const separate = counted(raw);
  const frame = emptyFrame();
  frame.part = completionsWire.toDelta(separate.value);
  frame.usage = completionsWire.toUsage(separate.value);
  frame.stop = completionsWire.toStop(separate.value);
  frame.model = completionsWire.toModel?.(separate.value);
  return separate.reads();
};

it('validates and reads every field of an ordinary chat frame in one pass', () => {
  const event = {
    model: 'served',
    choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: 3 },
      cost: 0.000_4,
    },
  };

  expect(isChatFrame(event)).toBe(true);
  expect(read(event)).toEqual({
    part: { kind: 'delta', text: 'hi' },
    usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cost: 0.000_4 },
    stop: 'end',
    model: 'served',
  });
});

it('reads reasoning, tool calls, and empty content from the validated frame', () => {
  expect(
    read({
      choices: [{ delta: { content: '', reasoning_content: 'thinking' }, finish_reason: 'length' }],
    })
  ).toEqual({
    part: { kind: 'reasoning', text: 'thinking' },
    usage: undefined,
    stop: 'maxTokens',
    model: undefined,
  });

  expect(read({ choices: [{ delta: { content: '' } }] }).part).toBeUndefined();
  expect(
    read({
      choices: [
        {
          delta: {
            tool_calls: [{ id: 'call_1', function: { name: 'weather', arguments: '{"city":' } }],
          },
        },
      ],
    }).part
  ).toEqual({
    kind: 'callStart',
    id: 'call_1',
    name: 'weather',
    text: '{"city":',
  });
  expect(
    read({
      choices: [{ delta: { tool_calls: [{ function: { arguments: '{"city":"Oslo"}' } }] } }],
    }).part
  ).toEqual({ kind: 'callArguments', text: '{"city":"Oslo"}' });
});

it('falls back to the individual validators for malformed or unusual fields', () => {
  const malformedModel = {
    model: 42,
    choices: [{ delta: { content: 'kept' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.01 },
  };
  expect(isChatFrame(malformedModel)).toBeFalsy();
  expect(read(malformedModel)).toEqual({
    part: { kind: 'delta', text: 'kept' },
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cost: 0.01 },
    stop: undefined,
    model: undefined,
  });

  const malformedUsage = {
    choices: [{ delta: { content: 'kept' } }],
    usage: { prompt_tokens: -1, completion_tokens: 2 },
  };
  expect(isChatFrame(malformedUsage)).toBeFalsy();
  expect(read(malformedUsage)).toEqual({
    part: { kind: 'delta', text: 'kept' },
    usage: undefined,
    stop: undefined,
    model: undefined,
  });

  const mixed = { choices: [{ delta: { content: 42, reasoning: 'thought' } }] };
  expect(isChatFrame(mixed)).toBeFalsy();
  expect(read(mixed)).toEqual({
    part: { kind: 'reasoning', text: 'thought' },
    usage: undefined,
    stop: undefined,
    model: undefined,
  });
});

it('rejects a frame with a malformed optional delta field', () => {
  const malformedReasoning = { choices: [{ delta: { content: 'x', reasoning: 42 } }] };
  expect(isChatFrame(malformedReasoning)).toBeFalsy();
  expect(read(malformedReasoning)).toEqual({
    part: { kind: 'delta', text: 'x' },
    usage: undefined,
    stop: undefined,
    model: undefined,
  });
});

it('clears every output field between frames so stale values cannot leak', () => {
  const frame = read({
    model: 'served',
    choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  });
  expect(frame).toEqual({
    part: { kind: 'delta', text: 'hi' },
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 },
    stop: 'end',
    model: 'served',
  });

  read({ choices: [{ delta: {} }] }, frame);
  expect(frame).toEqual({
    part: undefined,
    usage: undefined,
    stop: undefined,
    model: undefined,
  });
});

it('reads an ordinary token frame with fewer property reads than separate validators', () => {
  const raw = {
    choices: [{ delta: { content: 'token' } }],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  };

  const fallbackReads = separateReads(raw);
  const single = counted(raw);
  expect(read(single.value).part).toEqual({ kind: 'delta', text: 'token' });
  expect(single.reads()).toBeLessThan(fallbackReads);
});

it('keeps ordinary null finish and usage fields on the single-pass path', () => {
  const raw: unknown = JSON.parse(
    '{"model":"served","choices":[{"delta":{"content":"token"},"finish_reason":null}],"usage":null}'
  );

  expect(isChatFrame(raw)).toBe(true);
  expect(read(raw)).toEqual({
    part: { kind: 'delta', text: 'token' },
    usage: undefined,
    stop: undefined,
    model: 'served',
  });

  const fallbackReads = separateReads(raw);
  const single = counted(raw);
  expect(read(single.value).part).toEqual({ kind: 'delta', text: 'token' });
  expect(single.reads()).toBeLessThan(fallbackReads);
});

it('keeps direct-provider chat keys and refusals without the single-pass reader', () => {
  const wire = remoteWireFor('chat_completions');
  expect(wire.readFrame).toBeUndefined();

  expect(
    wire.toParts?.({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 1, id: 'call_1', function: { name: 'weather', arguments: '{}' } },
            ],
          },
        },
      ],
    })
  ).toEqual([{ kind: 'callStart', key: '1', id: 'call_1', name: 'weather', text: '{}' }]);

  expect(wire.toStop?.({ choices: [{ delta: { refusal: 'cannot' } }] })).toBe('refusal');
  expect(wire.toStop?.({ choices: [{ delta: { content: 'plain' } }] })).toBe('refusal');
});
