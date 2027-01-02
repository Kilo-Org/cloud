import { afterEach, expect, it, vi } from 'vitest';
import type { Prompt, PromptPart } from '../../../core/prompt.js';
import { completionsWire } from './completions.js';
import { resetDecodedCache } from './decoded-cache.js';
import { messagesWire } from './messages.js';
import { bodyOf, promptOf } from './render-fixture.js';
import { responsesWire } from './responses.js';

type Wire = Parameters<typeof bodyOf>[0];
const wireBody = (wire: Wire, parts: readonly PromptPart[]) => bodyOf(wire, promptOf(parts));

afterEach(() => {
  vi.restoreAllMocks();
  resetDecodedCache();
});

/**
 * How each shape puts a turn's thinking on the wire, and reads it back off.
 *
 * The three do not agree on where thinking lives, what seals it, or whether it
 * can be handed back at all, so each is checked on its own terms. What the
 * session does with the parts is `core/reasoning.test.ts`.
 */

it('renders the thinking block the way the provider issued it', () => {
  const body = wireBody(messagesWire, [
    { kind: 'reasoning', text: 'first second', signature: 'sig_abc' },
    { kind: 'text', text: 'the answer' },
  ]);

  expect(body).toMatchObject({
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'first second', signature: 'sig_abc' },
          { type: 'text', text: 'the answer' },
        ],
      },
    ],
  });
});

it('keeps an encrypted block between the thinking blocks around it', () => {
  /* The provider will not take the sequence rearranged. This is the whole
     point of holding the thinking as an ordered list rather than as words
     beside a list of encrypted blocks: the bytes on the wire come out in the
     order the model produced them. */
  const body = wireBody(messagesWire, [
    { kind: 'reasoning', text: 'before', signature: 'sig_one' },
    { kind: 'redacted', data: 'ENCRYPTED' },
    { kind: 'reasoning', text: 'after', signature: 'sig_two' },
    { kind: 'text', text: 'the answer' },
  ]);

  expect(body).toMatchObject({
    messages: [
      {
        content: [
          { type: 'thinking', thinking: 'before', signature: 'sig_one' },
          { type: 'redacted_thinking', data: 'ENCRYPTED' },
          { type: 'thinking', thinking: 'after', signature: 'sig_two' },
          { type: 'text', text: 'the answer' },
        ],
      },
    ],
  });
});

it('leaves out a thinking block that has no signature', () => {
  /* The provider refuses a block whose signature is missing, so a shape that
     cannot prove the thinking is the model's own says nothing rather than
     sending it and being refused. */
  const body = wireBody(messagesWire, [
    { kind: 'reasoning', text: 'unsigned' },
    { kind: 'text', text: 'the answer' },
  ]);

  expect(body).toMatchObject({
    messages: [{ content: [{ type: 'text', text: 'the answer' }] }],
  });
});

it('leaves the reasoning out of the chat shape, which cannot replay it', () => {
  /* Providers relayed through this shape report their thinking under two
     different field names and neither takes it back. This shape carries the
     system prompt as its first message. */
  expect(
    wireBody(completionsWire, [
      { kind: 'reasoning', text: 'first second', signature: 'sig_abc' },
      { kind: 'text', text: 'the answer' },
    ])
  ).toMatchObject({
    messages: [
      { role: 'system' },
      { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
    ],
  });
});

it('replays the thinking of the responses shape as its own item', () => {
  /* This shape does not carry thinking inside a message. It is an item beside
     the message, holding the provider's own encrypted copy, and it goes first
     because that is the order the model produced it in. */
  const seal = JSON.stringify({ id: 'rs_1', encrypted_content: 'ENCRYPTED' });
  const body = wireBody(responsesWire, [
    { kind: 'reasoning', text: 'first second', signature: seal },
    { kind: 'text', text: 'the answer' },
  ]);

  expect(body).toMatchObject({
    include: ['reasoning.encrypted_content'],
    input: [
      {
        type: 'reasoning',
        id: 'rs_1',
        encrypted_content: 'ENCRYPTED',
        /* The summary stays empty. The provider sealed the item as it issued
           it, and writing our own words into it would change what it sealed. */
        summary: [],
      },
      { role: 'assistant', content: [{ type: 'input_text', text: 'the answer' }] },
    ],
  });
});

it('leaves out a responses reasoning item the provider never sealed', () => {
  const body = wireBody(responsesWire, [
    { kind: 'reasoning', text: 'unsealed' },
    { kind: 'text', text: 'the answer' },
  ]);

  expect(body).toMatchObject({
    input: [{ role: 'assistant', content: [{ type: 'input_text', text: 'the answer' }] }],
  });
});

it('closes a responses reasoning block on the finished item', () => {
  expect(
    responsesWire.toDelta({
      type: 'response.output_item.done',
      item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENCRYPTED' },
    })
  ).toEqual({
    kind: 'reasoning',
    text: '',
    signature: JSON.stringify({ id: 'rs_1', encrypted_content: 'ENCRYPTED' }),
  });

  /* A finished message item is not a reasoning item. */
  expect(
    responsesWire.toDelta({
      type: 'response.output_item.done',
      item: { type: 'message', id: 'msg_1' },
    })
  ).toBeUndefined();
});

it('tells the thinking of each shape apart from its answer', () => {
  expect(messagesWire.toDelta({ delta: { thinking: 'hmm' } })).toEqual({
    kind: 'reasoning',
    text: 'hmm',
  });
  expect(messagesWire.toDelta({ delta: { text: 'said' } })).toEqual({
    kind: 'delta',
    text: 'said',
  });

  /* The signature closes the block and arrives with no thinking on it. */
  expect(messagesWire.toDelta({ delta: { signature: 'sig_abc' } })).toEqual({
    kind: 'reasoning',
    text: '',
    signature: 'sig_abc',
  });

  expect(
    responsesWire.toDelta({ type: 'response.reasoning_summary_text.delta', delta: 'hmm' })
  ).toEqual({ kind: 'reasoning', text: 'hmm' });

  /* Two providers relayed through the same shape name the field differently. */
  expect(completionsWire.toDelta({ choices: [{ delta: { reasoning: 'hmm' } }] })).toEqual({
    kind: 'reasoning',
    text: 'hmm',
  });
  expect(completionsWire.toDelta({ choices: [{ delta: { reasoning_content: 'hmm' } }] })).toEqual({
    kind: 'reasoning',
    text: 'hmm',
  });
  expect(completionsWire.toDelta({ choices: [{ delta: { content: 'said' } }] })).toEqual({
    kind: 'delta',
    text: 'said',
  });
});

it('reads the thinking off a frame whose content is present but empty', () => {
  /* A provider puts `content: ""` on the frames that carry the thinking: the
     empty string is a placeholder, not a word. Reading it as the answer would
     shadow the thinking on the same frame. */
  expect(
    completionsWire.toDelta({ choices: [{ delta: { content: '', reasoning: 'hmm' } }] })
  ).toEqual({ kind: 'reasoning', text: 'hmm' });
  expect(
    completionsWire.toDelta({ choices: [{ delta: { content: '', reasoning_content: 'hmm' } }] })
  ).toEqual({ kind: 'reasoning', text: 'hmm' });

  /* A frame whose content is empty and that carries nothing else says nothing. */
  expect(completionsWire.toDelta({ choices: [{ delta: { content: '' } }] })).toBeUndefined();
});

it('renders an encrypted block as the provider named it', () => {
  const body = wireBody(messagesWire, [
    { kind: 'redacted', data: 'ENCRYPTED' },
    { kind: 'text', text: 'said' },
  ]);

  expect(body).toMatchObject({
    messages: [
      {
        content: [
          { type: 'redacted_thinking', data: 'ENCRYPTED' },
          { type: 'text', text: 'said' },
        ],
      },
    ],
  });
});

it('reads an encrypted block off the stream', () => {
  /* It arrives whole, at the start of the block, so there is nothing to
     accumulate and nothing that could be split across two events. */
  expect(
    messagesWire.toDelta({
      type: 'content_block_start',
      content_block: { type: 'redacted_thinking', data: 'ENCRYPTED' },
    })
  ).toEqual({ kind: 'redacted', data: 'ENCRYPTED' });

  /* An ordinary block start must not be read as one. */
  expect(
    messagesWire.toDelta({
      type: 'content_block_start',
      content_block: { type: 'thinking', thinking: '', signature: '' },
    })
  ).toBeUndefined();
});

it('leaves an encrypted block out of the two shapes that cannot carry it', () => {
  const parts: readonly PromptPart[] = [
    { kind: 'redacted', data: 'ENCRYPTED' },
    { kind: 'text', text: 'said' },
  ];

  expect(bodyOf(responsesWire, promptOf(parts))).toMatchObject({
    input: [{ content: [{ type: 'input_text', text: 'said' }] }],
  });
  expect(bodyOf(completionsWire, promptOf(parts))).toMatchObject({
    messages: [
      { role: 'system' },
      { role: 'assistant', content: [{ type: 'text', text: 'said' }] },
    ],
  });
});

it('reuses valid reasoning seals while malformed signatures still fail', () => {
  const valid = promptOf([
    { kind: 'reasoning', text: 't', signature: '{"id":"rs_1","encrypted_content":"E"}' },
    { kind: 'text', text: 'a' },
  ]);
  const parse = vi.spyOn(JSON, 'parse');
  const request = { prompt: valid, model: 'm', maxTokens: 8, cacheKey: 'ses_seal' };
  responsesWire.toBody(request);
  expect(responsesWire.toBody(request)).toMatchObject({
    input: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'E' }, { role: 'assistant' }],
  });
  expect(parse.mock.calls.length).toBe(1);
  for (const signature of ['not json', '{"id":1}']) {
    const bad = promptOf([{ kind: 'reasoning', text: 't', signature }]);
    expect(() =>
      responsesWire.toBody({ prompt: bad, model: 'm', maxTokens: 8, cacheKey: 'ses_seal' })
    ).toThrow();
  }
});

it('drops cached arguments and seals a session no longer renders', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const withContent = promptOf([
    { kind: 'reasoning', text: 't', signature: '{"id":"rs_1","encrypted_content":"E"}' },
    { kind: 'toolCall', callId: 'c', name: 'n', arguments: '{"v":"k"}' },
  ]);
  const render = (prompt: Prompt): void => {
    messagesWire.toBody({ prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_compact' });
    responsesWire.toBody({ prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_compact' });
  };
  render(withContent);
  render(withContent);
  expect(parse).toHaveBeenCalledTimes(2);
  render(promptOf([{ kind: 'text', text: 'summary' }]));
  render(withContent);
  expect(parse).toHaveBeenCalledTimes(4);
});
