import { assert } from 'typia';
import { afterEach, expect, it, vi } from 'vitest';
import { assemble } from '../../prompt/default.js';
import type { Prompt, PromptMessage, PromptPart } from '../../../core/prompt.js';
import type { Turn } from '../../../core/turn.js';
import { remoteCompletionsBody } from './completions-body.js';
import { completionsWire } from './completions.js';
import { cacheLimits, resetDecodedCache } from './decoded-cache.js';
import { messagesWire } from './messages.js';
import { promptOf } from './render-fixture.js';
import { responsesWire } from './responses.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetDecodedCache();
});

/** The same prompt through each shape, read back as text. */
const prompt: Prompt = {
  system: [{ text: 'the system prompt', cache: true }],
  messages: [
    { role: 'user', parts: [{ kind: 'text', text: 'the question' }], cache: false },
    { role: 'assistant', parts: [{ kind: 'text', text: 'the answer' }], cache: true },
  ],
};

it('sends the system prompt and both turns on the messages shape', () => {
  const body = assert<{
    system: { text: string }[];
    messages: { role: string; content: { text?: string }[] }[];
  }>(messagesWire.toBody({ prompt, model: 'm', maxTokens: 8 }));

  expect(body.system.map(part => part.text)).toEqual(['the system prompt']);
  expect(body.messages.map(message => [message.role, message.content[0]?.text])).toEqual([
    ['user', 'the question'],
    ['assistant', 'the answer'],
  ]);
});

it('sends the system prompt as instructions on the responses shape', () => {
  const body = assert<{
    instructions: string;
    input: { role: string; content: { text?: string }[] }[];
  }>(responsesWire.toBody({ prompt, model: 'm', maxTokens: 8 }));

  expect(body.instructions).toBe('the system prompt');
  expect(body.input.map(item => [item.role, item.content[0]?.text])).toEqual([
    ['user', 'the question'],
    ['assistant', 'the answer'],
  ]);
});

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAE';

const mixed: Prompt = {
  system: [{ text: 'sys', cache: true }],
  messages: [
    {
      role: 'assistant',
      cache: false,
      parts: [
        { kind: 'reasoning', text: 'think ' },
        { kind: 'text', text: 'Checking ' },
        { kind: 'redacted', data: 'ENCRYPTED' },
        { kind: 'reasoning', text: 'more' },
        { kind: 'image', media: 'image/png', data: pixel },
        { kind: 'text', text: 'now' },
        { kind: 'toolCall', callId: 'c1', name: 'weather', arguments: '{}' },
        { kind: 'toolResult', callId: 'c1', body: 'Sunny', failed: false },
      ],
    },
  ],
};

const expectedContent = [
  { type: 'text', text: 'Checking ' },
  { type: 'image_url', image_url: { url: `data:image/png;base64,${pixel}` } },
  { type: 'text', text: 'now' },
];
const expectedCall = {
  id: 'c1',
  type: 'function',
  function: { name: 'weather', arguments: '{}' },
};
const expectedResult = { role: 'tool', tool_call_id: 'c1', content: 'Sunny' };

it('serializes every part kind in order for direct completions', () => {
  const body = assert<{ messages: unknown[] }>(
    completionsWire.toBody({ prompt: mixed, model: 'm', maxTokens: 8 })
  );
  expect(body.messages).toEqual([
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    {
      role: 'assistant',
      content: expectedContent,
      tool_calls: [expectedCall],
    },
    expectedResult,
  ]);
});

it('replays assistant reasoning and tool results on remote completions', () => {
  const body = assert<{ messages: unknown[] }>(
    remoteCompletionsBody({ prompt: mixed, model: 'm', maxTokens: 8 })
  );
  expect(body.messages).toEqual([
    { role: 'system', content: 'sys' },
    {
      role: 'assistant',
      content: expectedContent,
      tool_calls: [expectedCall],
      reasoning_content: 'think more',
    },
    expectedResult,
  ]);
});

it('keeps plain-text collapsing, role-scoped reasoning, and result-only turns', () => {
  const edgePrompt: Prompt = {
    system: [{ text: 'sys', cache: true }],
    messages: [
      {
        role: 'assistant',
        cache: false,
        parts: [
          { kind: 'reasoning', text: 'Look ' },
          { kind: 'text', text: 'A' },
          { kind: 'reasoning', text: 'up' },
          { kind: 'text', text: 'B' },
        ],
      },
      {
        role: 'user',
        cache: false,
        parts: [
          { kind: 'reasoning', text: 'hidden' },
          { kind: 'text', text: 'Question' },
        ],
      },
      {
        role: 'user',
        cache: false,
        parts: [{ kind: 'toolResult', callId: 'c2', body: 'failed', failed: true }],
      },
    ],
  };

  const body = assert<{ messages: unknown[] }>(
    remoteCompletionsBody({ prompt: edgePrompt, model: 'm', maxTokens: 8 })
  );
  expect(body.messages).toEqual([
    { role: 'system', content: 'sys' },
    { role: 'assistant', content: 'AB', reasoning_content: 'Look up' },
    { role: 'user', content: 'Question' },
    { role: 'tool', tool_call_id: 'c2', content: 'The tool call failed. failed' },
  ]);
});

const countedPrompt = (): {
  prompt: Prompt;
  reads: { parts: number; kinds: number };
} => {
  const reads = { parts: 0, kinds: 0 };
  const countedPart = (part: PromptPart): PromptPart =>
    new Proxy(part, {
      get(target, property, receiver): unknown {
        if (property === 'kind') {
          reads.kinds += 1;
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return value;
      },
    });
  const message: PromptMessage = {
    role: 'assistant',
    cache: false,
    get parts() {
      reads.parts += 1;
      return [
        countedPart({ kind: 'reasoning', text: 'think' }),
        countedPart({ kind: 'text', text: 'Check ' }),
        countedPart({ kind: 'image', media: 'image/png', data: pixel }),
        countedPart({ kind: 'toolCall', callId: 'c1', name: 'weather', arguments: '{}' }),
        countedPart({ kind: 'toolResult', callId: 'c1', body: 'Sunny', failed: false }),
      ];
    },
  };
  return { prompt: { system: [], messages: [message] }, reads };
};

it('walks each completions message part once in direct and remote modes', () => {
  const direct = countedPrompt();
  completionsWire.toBody({ prompt: direct.prompt, model: 'm', maxTokens: 8 });
  expect(direct.reads).toEqual({ parts: 1, kinds: 5 });

  const remote = countedPrompt();
  remoteCompletionsBody({ prompt: remote.prompt, model: 'm', maxTokens: 8 });
  expect(remote.reads).toEqual({ parts: 1, kinds: 5 });
});

it('sends the system prompt as a system message on the completions shape', () => {
  const body = assert<{ messages: { role: string; content: { text?: string }[] }[] }>(
    completionsWire.toBody({ prompt, model: 'm', maxTokens: 8 })
  );

  expect(body.messages.map(message => [message.role, message.content[0]?.text])).toEqual([
    ['system', 'the system prompt'],
    ['user', 'the question'],
    ['assistant', 'the answer'],
  ]);
});

const sealText = (i: number) => `{"id":"rs_${i}","encrypted_content":"enc_${i}"}`;
const argText = (i: number) => `{"index":${i},"nested":{"value":"v_${i}"}}`;
const growingTurn = (i: number): Turn => ({
  id: `trn_${i}`,
  sessionId: 'ses_grow',
  role: 'assistant',
  parts: [
    { id: `r${i}`, kind: 'reasoning', body: 't', signature: sealText(i) },
    { id: `c${i}`, kind: 'toolCall', callId: `c${i}`, name: 'w', body: argText(i) },
  ],
});
const messagesOf = (cacheKey: string | undefined, argumentsText: string) =>
  assert<{ messages: { content: { input: Record<string, unknown> }[] }[] }>(
    messagesWire.toBody({
      prompt: promptOf([{ kind: 'toolCall', callId: 'c', name: 'n', arguments: argumentsText }]),
      model: 'm',
      maxTokens: 8,
      ...(cacheKey === undefined ? {} : { cacheKey }),
    })
  );
const inputOf = (cacheKey: string | undefined, text: string) =>
  messagesOf(cacheKey, text).messages[0]?.content[0]?.input;
interface ToolUseBody {
  messages: { content: { type?: string; input?: unknown }[] }[];
}

it('parses each distinctive argument and seal once across growing histories', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const turns = Array.from({ length: 12 }, (_, i) => growingTurn(i));
  const bodies = Array.from({ length: 12 }, (_, index) => {
    const history = assemble({ system: 'sys', turns: turns.slice(0, index + 1) });
    return [
      messagesWire.toBody({ prompt: history, model: 'm', maxTokens: 8, cacheKey: 'gm' }),
      responsesWire.toBody({ prompt: history, model: 'm', maxTokens: 8, cacheKey: 'gr' }),
    ];
  });
  const message = assert<ToolUseBody>(bodies.at(-1)?.[0]);
  const response = assert<{ input: { type?: string }[] }>(bodies.at(-1)?.[1]);
  expect(message.messages[0]?.content.find(block => block.type === 'tool_use')?.input).toEqual({
    index: 0,
    nested: { value: 'v_0' },
  });
  expect(response.input.filter(item => item.type === 'reasoning')).toHaveLength(12);
  expect(parse).toHaveBeenCalledTimes(24);
});

it('isolates sessions, purges compacted entries, and copies cached arguments', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const hit = inputOf('ses_a', '{"v":"one"}');
  expect(hit).toEqual({ v: 'one' });
  Object.assign(hit ?? {}, { v: 'mutated' });
  expect([
    inputOf('ses_a', '{"v":"one"}'),
    inputOf('ses_a', '{"v":"two"}'),
    inputOf('ses_a', '{"v":"one"}'),
    inputOf('ses_b', '{"v":"one"}'),
    inputOf(undefined, '{"v":"one"}'),
    inputOf(undefined, '{"v":"one"}'),
  ]).toEqual([{ v: 'one' }, { v: 'two' }, { v: 'one' }, { v: 'one' }, { v: 'one' }, { v: 'one' }]);
  for (const source of ['not json', '[1]', 'null']) {
    expect([inputOf('ses_bad', source), inputOf('ses_bad', source)]).toEqual([{}, {}]);
  }
  expect(parse).toHaveBeenCalledTimes(10);
});

it('expires entries after the ttl', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  [0, 1].forEach(() => inputOf('ses_ttl', '{"v":1}'));
  expect(parse.mock.calls.length).toBe(1);
  clock.mockReturnValue(1_000_000 + cacheLimits.ttlMs + 1);
  inputOf('ses_ttl', '{"v":1}');
  expect(parse).toHaveBeenCalledTimes(2);
});

it('evicts the least recently used when full and skips oversized values', () => {
  const parse = vi.spyOn(JSON, 'parse');
  for (let index = 0; index <= cacheLimits.maxEntries; index += 1) {
    inputOf(`ses_evict_${String(index)}`, `{"index":${String(index)}}`);
  }
  const filled = parse.mock.calls.length;
  inputOf('ses_evict_0', '{"index":0}');
  const evicted = parse.mock.calls.length;
  const big = `{"v":"${'x'.repeat(cacheLimits.maxBytes / 4)}"}`;
  [big, big].forEach(source => inputOf('ses_big', source));
  const max = cacheLimits.maxEntries;
  expect([filled, evicted, parse.mock.calls.length]).toEqual([max + 1, max + 2, max + 4]);
});
