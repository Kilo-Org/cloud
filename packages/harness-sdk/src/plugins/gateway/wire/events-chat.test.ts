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

const asUnknown = (value: unknown): unknown => value;

const expectBothParts = (event: unknown, expected: WireFrame['part']): void => {
  expect(read(event).part).toEqual(expected);
  expect(completionsWire.toDelta(event)).toEqual(expected);
};

const countChoicesReads = (
  raw: unknown
): { value: unknown; reads: () => number; probes: () => number } => {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('expected a frame object');
  }
  let reads = 0;
  let probes = 0;
  const value = new Proxy(raw, {
    get(target, key, receiver) {
      if (key === 'choices') {
        reads += 1;
      }
      return asUnknown(Reflect.get(target, key, receiver));
    },
    has(target, key) {
      probes += 1;
      return Reflect.has(target, key);
    },
  });
  return { value, reads: () => reads, probes: () => probes };
};

const readIndividually = (
  raw: unknown
): { frame: WireFrame; reads: () => number; probes: () => number } => {
  const separate = countChoicesReads(raw);
  const frame = emptyFrame();
  frame.part = completionsWire.toDelta(separate.value);
  frame.usage = completionsWire.toUsage(separate.value);
  frame.stop = completionsWire.toStop(separate.value);
  frame.model = completionsWire.toModel?.(separate.value);
  return { frame, reads: separate.reads, probes: separate.probes };
};

const readSingle = (
  raw: unknown
): { frame: WireFrame; reads: () => number; probes: () => number } => {
  const single = countChoicesReads(raw);
  return { frame: read(single.value), reads: single.reads, probes: single.probes };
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

it('reads empty reasoning and nameless call starts on both chat paths', () => {
  const emptyReasoning = { choices: [{ delta: { content: '', reasoning: '' } }] };
  expect(isChatFrame(emptyReasoning)).toBe(true);
  expectBothParts(emptyReasoning, { kind: 'reasoning', text: '' });
  const nullReasoning: unknown = JSON.parse(
    '{"choices":[{"delta":{"reasoning":null,"reasoning_content":"second"}}]}'
  );
  expectBothParts(nullReasoning, { kind: 'reasoning', text: 'second' });
  const namelessCall: unknown = JSON.parse(
    '{"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"arguments":"{}"}}]}}]}'
  );
  expectBothParts(namelessCall, { kind: 'callStart', id: 'call_1', name: '', text: '{}' });
  const noArgs: unknown = JSON.parse(
    '{"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"weather","arguments":""}}]}}]}'
  );
  expectBothParts(noArgs, { kind: 'callStart', id: 'call_1', name: 'weather' });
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

it('rejects malformed optional fields on an otherwise readable frame', () => {
  const malformed: unknown[] = [
    { model: 42, choices: [{ delta: { content: 'x' } }] },
    { choices: [{ delta: { content: 'x', reasoning: 42 } }] },
    { choices: [{ delta: { content: 'x', reasoning_content: 42 } }] },
    { choices: [{ delta: { content: 'x', refusal: 42 } }] },
    { choices: [{ delta: { content: 'x', tool_calls: {} } }] },
    { choices: [{ delta: { content: 'x', tool_calls: [{ function: { name: 42 } }] } }] },
    { choices: [{ delta: { content: 'x' }, finish_reason: 42 }] },
    {
      choices: [{ delta: { content: 'x' } }],
      usage: {
        prompt_tokens: 1,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: -1 },
      },
    },
  ];

  for (const event of malformed) {
    expect(isChatFrame(event)).toBeFalsy();
    expect(read(event)).toEqual({
      part: { kind: 'delta', text: 'x' },
      usage: undefined,
      stop: undefined,
      model: undefined,
    });
  }
});

it('validates a chat frame once instead of through every field validator', () => {
  const raw = {
    choices: [{ delta: { content: 'token' } }],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  };

  const fallback = readIndividually(raw);
  const single = readSingle(raw);
  expect(single.frame.part).toEqual({ kind: 'delta', text: 'token' });
  expect(single.reads()).toBeLessThan(fallback.reads());
  expect(single.probes()).toBe(0);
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

  const fallback = readIndividually(raw);
  const single = readSingle(raw);
  expect(single.frame.part).toEqual({ kind: 'delta', text: 'token' });
  expect(single.reads()).toBeLessThan(fallback.reads());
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
