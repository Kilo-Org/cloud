/* eslint-disable max-lines -- the transcript behavior and caching checks share this suite. */
import { type Turn } from '@kilocode/harness-sdk';
import { describe, expect, it } from 'vitest';

import { getMessageDetailsContent } from '@/components/agents/message-details-content';
import { type LocalImage } from '@/lib/agent-attachments/local-image';

import { askedMessageId, asMessages, displacedMessageId } from './turns';
import { answerParts } from './answer-parts';

const turn = (id: string, role: Turn['role'], parts: Turn['parts']): Turn => ({
  id,
  sessionId: 's1',
  role,
  parts,
});

const text = (id: string, body: string) => ({ id, kind: 'text' as const, body });

const drawn = (input: Parameters<typeof asMessages>[0]) =>
  asMessages(input).map(message => ({
    role: message.info.role,
    said: message.parts.map(part => (part.type === 'text' ? part.text : '')).join(''),
  }));

describe('asMessages', () => {
  it('draws the words of each turn, oldest first', () => {
    expect(
      drawn({
        sessionId: 's1',
        turns: [
          turn('t1', 'user', [text('p1', 'what is a monad')]),
          turn('t2', 'assistant', [text('p2', 'a burrito')]),
        ],
        answering: [],
        asked: null,
        askedImages: [],
        waiting: [],
      })
    ).toEqual([
      { role: 'user', said: 'what is a monad' },
      { role: 'assistant', said: 'a burrito' },
    ]);
  });

  it('draws the thinking folded ahead of its answer, and never as a bubble of its own', () => {
    const input = {
      sessionId: 's1',
      turns: [
        turn('t1', 'assistant', [
          { id: 'p1', kind: 'reasoning', body: 'working it out' },
          text('p2', 'a burrito'),
        ]),
        turn('t2', 'assistant', [{ id: 'p3', kind: 'reasoning', body: 'more working' }]),
      ],
      answering: [],
      asked: null,
      askedImages: [],
      waiting: [],
    } satisfies Parameters<typeof asMessages>[0];

    expect(drawn(input)).toEqual([{ role: 'assistant', said: 'a burrito' }]);
    expect(asMessages(input)[0]?.parts.map(part => part.type)).toEqual(['reasoning', 'text']);
  });

  it('puts the unanswered question last, ahead of the answer arriving now', () => {
    expect(
      drawn({
        sessionId: 's1',
        turns: [turn('t1', 'user', [text('p1', 'first')])],
        answering: answerParts({
          sessionId: 's1',
          parts: [],
          event: { kind: 'delta', text: 'well' },
          now: 0,
        }),
        asked: 'second',
        askedImages: [],
        waiting: [],
      })
    ).toEqual([
      { role: 'user', said: 'first' },
      { role: 'user', said: 'second' },
      { role: 'assistant', said: 'well' },
    ]);
  });

  it('draws a question waiting to be asked again once, on its kept bubble', () => {
    const kept = {
      id: 'k1',
      text: 'the question it asks again',
      images: [],
      model: 'kilo/one',
      effort: null,
      afterTurns: 0,
      outcome: 'failed' as const,
    };
    const input = {
      sessionId: 's1',
      turns: [],
      answering: [],
      asked: 'third',
      askedImages: [],
      displaced: [kept],
      waiting: [{ text: kept.text, images: [], from: 'k1' }],
    } satisfies Parameters<typeof asMessages>[0];

    // One bubble for the question, at the place it was said, and one for the
    // question in the slot: the queued copy is the attempt on that bubble.
    expect(asMessages(input).map(message => message.info.id)).toEqual([
      displacedMessageId('s1', 'k1'),
      askedMessageId('s1'),
    ]);
  });

  it('gives every message its own identifier, so a list can key on it', () => {
    const messages = asMessages({
      sessionId: 's1',
      turns: [turn('t1', 'user', [text('p1', 'first')])],
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'well' },
        now: 0,
      }),
      asked: 'second',
      askedImages: [],
      waiting: [],
    });

    expect(new Set(messages.map(message => message.info.id)).size).toBe(messages.length);
  });

  it('shows the question while its answer is still arriving', () => {
    expect(
      drawn({
        sessionId: 's1',
        turns: [],
        answering: answerParts({
          sessionId: 's1',
          parts: [],
          event: { kind: 'delta', text: 'a bur' },
          now: 0,
        }),
        asked: 'what is a monad',
        askedImages: [],
        waiting: [],
      })
    ).toEqual([
      { role: 'user', said: 'what is a monad' },
      { role: 'assistant', said: 'a bur' },
    ]);
  });

  it('draws what was typed while the answer arrived, in the order it will be asked', () => {
    expect(
      drawn({
        sessionId: 's1',
        turns: [],
        answering: answerParts({
          sessionId: 's1',
          parts: [],
          event: { kind: 'delta', text: 'a bur' },
          now: 0,
        }),
        asked: 'what is a monad',
        askedImages: [],
        waiting: [
          { text: 'and a functor', images: [] },
          { text: 'and a natural transformation', images: [] },
        ],
      })
    ).toEqual([
      { role: 'user', said: 'what is a monad' },
      { role: 'assistant', said: 'a bur' },
      { role: 'user', said: 'and a functor' },
      { role: 'user', said: 'and a natural transformation' },
    ]);
  });

  it('marks the unanswered question with the identifier its Retry hangs off', () => {
    const messages = asMessages({
      sessionId: 's1',
      turns: [],
      answering: [],
      asked: 'what is a monad',
      askedImages: [],
      waiting: [{ text: 'and a functor', images: [] }],
    });

    expect(messages.map(message => message.info.id)).toEqual([
      askedMessageId('s1'),
      's1:waiting:0',
    ]);
  });

  it('draws a kept question among the turns it was said between, and one past the end last', () => {
    const question = (id: string, afterTurns: number) => ({
      id,
      text: `question ${id}`,
      images: [],
      model: 'kilo/one',
      effort: null,
      afterTurns,
      outcome: 'failed' as const,
    });
    const messages = asMessages({
      sessionId: 's1',
      turns: [
        turn('t1', 'user', [text('p1', 'first')]),
        turn('t2', 'assistant', [text('p2', 'an answer')]),
      ],
      answering: [],
      asked: null,
      askedImages: [],
      // The second was displaced after more turns than the store now holds.
      displaced: [question('a', 0), question('b', 7)],
      waiting: [],
    });

    expect(messages.map(message => message.info.id)).toEqual([
      displacedMessageId('s1', 'a'),
      't1',
      't2',
      displacedMessageId('s1', 'b'),
    ]);
  });

  it('names no model and no time, so the details sheet leaves those rows out', () => {
    const messages = asMessages({
      sessionId: 's1',
      turns: [
        turn('t1', 'user', [text('p1', 'what is a monad')]),
        turn('t2', 'assistant', [text('p2', 'a burrito')]),
      ],
      answering: [],
      asked: null,
      askedImages: [],
      waiting: [],
    });

    for (const message of messages) {
      expect(getMessageDetailsContent(message, [])).toMatchObject({
        sentTimeLabel: null,
        modelLabel: null,
        costLabel: null,
        tokenRows: null,
        copyText: message.info.role === 'user' ? 'what is a monad' : 'a burrito',
      });
    }
  });

  it('draws a stored image as a file part the bubble shows', () => {
    const [message] = asMessages({
      sessionId: 's1',
      turns: [
        turn('t1', 'user', [
          { id: 'p1', kind: 'image', media: 'image/jpeg', body: 'AAAA' },
          text('p2', 'what is this'),
        ]),
      ],
      answering: [],
      asked: null,
      askedImages: [],
      waiting: [],
    });

    expect(message?.parts).toEqual([
      {
        id: 'p1',
        sessionID: 's1',
        messageID: 't1',
        type: 'file',
        mime: 'image/jpeg',
        url: 'data:image/jpeg;base64,AAAA',
      },
      expect.objectContaining({ type: 'text', text: 'what is this' }),
    ]);
  });

  it('draws a turn that is only an image', () => {
    expect(
      asMessages({
        sessionId: 's1',
        turns: [turn('t1', 'user', [{ id: 'p1', kind: 'image', media: 'image/png', body: 'AA' }])],
        answering: [],
        asked: null,
        askedImages: [],
        waiting: [],
      })
    ).toHaveLength(1);
  });

  it('keeps unchanged turn messages referentially identical across streamed answer chunks', () => {
    const turns = [
      turn('t1', 'user', [text('p1', 'first')]),
      turn('t2', 'assistant', [text('p2', 'second')]),
    ];
    const base = { sessionId: 's1', turns, asked: null, askedImages: [], waiting: [] };
    const first = asMessages({
      ...base,
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'a' },
        now: 0,
      }),
    });
    const second = asMessages({
      ...base,
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'ab' },
        now: 0,
      }),
    });

    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });

  it('reuses unchanged turns when turns are appended and still resolves new tool results', () => {
    const call = turn('t1', 'assistant', [
      { id: 'p1', kind: 'toolCall', callId: 'c1', name: 'time', body: '{}' },
    ]);
    const result = turn('t2', 'user', [
      { id: 'p2', kind: 'toolResult', callId: 'c1', body: 'done', failed: false },
    ]);
    const base = { sessionId: 's1', answering: [], asked: null, askedImages: [], waiting: [] };
    const first = asMessages({ ...base, turns: [call] });
    const resolved = asMessages({ ...base, turns: [call, result] });
    const appended = asMessages({
      ...base,
      turns: [call, result, turn('t3', 'assistant', [text('p3', 'after')])],
    });

    expect(first[0]?.parts[0]).toMatchObject({ state: { status: 'pending' } });
    expect(resolved[0]?.parts[0]).toMatchObject({
      state: { status: 'completed', output: 'done' },
    });
    expect(resolved[0]).not.toBe(first[0]);
    expect(appended[0]).toBe(resolved[0]);
    expect(appended[1]?.info.id).toBe('t3');
  });

  it('keeps unchanged asked and kept question messages identical across chunks', () => {
    const askedImages: LocalImage[] = [];
    const kept = {
      id: 'k1',
      text: 'the kept question',
      images: [],
      model: 'kilo/one',
      effort: null,
      afterTurns: 0,
      outcome: 'failed' as const,
      answer: 'kept words',
    };
    const base = {
      sessionId: 's1',
      turns: [],
      asked: 'the pending question',
      askedImages,
      askedAnswer: 'slot words',
      displaced: [kept],
      waiting: [],
    };
    const first = asMessages({
      ...base,
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'a' },
        now: 0,
      }),
    });
    const second = asMessages({
      ...base,
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'ab' },
        now: 0,
      }),
    });

    expect(second.slice(0, 4)).toEqual(first.slice(0, 4));
    for (let index = 0; index < 4; index += 1) {
      expect(second[index]).toBe(first[index]);
    }

    const appended = asMessages({
      ...base,
      turns: [turn('t1', 'user', [text('p1', 'an answer')])],
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'ab' },
        now: 0,
      }),
    });
    const prior = new Map(second.map(message => [message.info.id, message]));
    for (const message of appended) {
      if (message.info.id !== 's1:answering') {
        const before = prior.get(message.info.id);
        if (before !== undefined) {
          expect(message).toBe(before);
        }
      }
    }
  });

  it('shows the images of the unanswered and waiting questions ahead of their words', () => {
    const image = { media: 'image/jpeg', data: 'BBBB' };
    const messages = asMessages({
      sessionId: 's1',
      turns: [],
      answering: [],
      asked: 'look',
      askedImages: [image],
      waiting: [{ text: '', images: [image] }],
    });

    expect(messages.map(message => message.parts.map(part => part.type))).toEqual([
      ['file', 'text'],
      ['file'],
    ]);
    expect(messages[0]?.parts[0]).toMatchObject({ url: 'data:image/jpeg;base64,BBBB' });
  });
});
