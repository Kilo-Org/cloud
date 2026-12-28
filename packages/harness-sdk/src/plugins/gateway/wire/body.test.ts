import { assert } from 'typia';
import { expect, it } from 'vitest';
import type { Prompt, PromptMessage, PromptPart } from '../../../core/prompt.js';
import { remoteCompletionsBody } from './completions-body.js';
import { completionsWire } from './completions.js';
import { messagesWire } from './messages.js';
import { responsesWire } from './responses.js';

/**
 * The same prompt through each shape, read back as text.
 *
 * Every shape spells the system prompt differently — a block list, a string, a
 * message with a role of its own — and until 2026-09-04 nothing here asserted
 * two of the three. A shape that dropped or replaced the system prompt passed
 * the whole suite and failed only against a live model, which is late and
 * expensive to read.
 */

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
