/* eslint-disable max-lines -- the transcript behavior and caching checks share this suite. */
import { type Turn } from '@kilocode/harness-sdk';
import { describe, expect, it } from 'vitest';

import { getMessageDetailsContent } from '@/components/agents/message-details-content';
import { type LocalImage } from '@/lib/agent-attachments/local-image';

import {
  askedMessageId,
  asMessages,
  asTranscript,
  displacedMessageId,
  liveAnswerMessage,
  partialAnswerMessageId,
} from './turns';
import { answerParts } from './answer-parts';

const turn = (id: string, role: Turn['role'], parts: Turn['parts']): Turn => ({
  id,
  sessionId: 's1',
  role,
  parts,
});

const text = (id: string, body: string) => ({ id, kind: 'text' as const, body });

const trackedParts = (parts: Turn['parts']) => {
  let reads = 0;
  const tracked = new Proxy(parts, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        reads += 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    parts: tracked,
    reads: () => reads,
    reset: () => {
      reads = 0;
    },
  };
};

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

  it('reuses settled turns when the turns array is replaced', () => {
    const first = turn('t1', 'user', [text('p1', 'first')]);
    const second = turn('t2', 'assistant', [text('p2', 'second')]);
    const base = { sessionId: 's1', answering: [], asked: null, askedImages: [], waiting: [] };
    const initial = asMessages({ ...base, turns: [first, second] });
    const replaced = asMessages({
      ...base,
      turns: [first, second, turn('t3', 'assistant', [text('p3', 'third')])],
    });

    expect(replaced[0]).toBe(initial[0]);
    expect(replaced[1]).toBe(initial[1]);
    expect(replaced[2]?.info.id).toBe('t3');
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

  it('rebuilds a tool call turn when its matched result is replaced or removed', () => {
    const call = turn('t1', 'assistant', [
      { id: 'p1', kind: 'toolCall', callId: 'c1', name: 'time', body: '{}' },
    ]);
    const result = (body: string) =>
      turn('t2', 'user', [{ id: 'p2', kind: 'toolResult', callId: 'c1', body, failed: false }]);
    const base = { sessionId: 's1', answering: [], asked: null, askedImages: [], waiting: [] };
    const resolved = asMessages({ ...base, turns: [call, result('first')] });
    expect(resolved[0]?.parts[0]).toMatchObject({
      state: { status: 'completed', output: 'first' },
    });

    const replaced = asMessages({ ...base, turns: [call, result('second')] });
    expect(replaced[0]).not.toBe(resolved[0]);
    expect(replaced[0]?.parts[0]).toMatchObject({
      state: { status: 'completed', output: 'second' },
    });

    const removed = asMessages({ ...base, turns: [call] });
    expect(removed[0]).not.toBe(replaced[0]);
    expect(removed[0]?.parts[0]).toMatchObject({ state: { status: 'pending' } });
  });

  it('rebuilds a multi-tool turn when only one of its results changes', () => {
    const call = turn('t1', 'assistant', [
      { id: 'p1', kind: 'toolCall', callId: 'c1', name: 'time', body: '{}' },
      { id: 'p2', kind: 'toolCall', callId: 'c2', name: 'date', body: '{}' },
    ]);
    const result = (id: string, callId: string, body: string) => ({
      id,
      kind: 'toolResult' as const,
      callId,
      body,
      failed: false,
    });
    const firstResult = result('p3', 'c1', 'one');
    const base = { sessionId: 's1', answering: [], asked: null, askedImages: [], waiting: [] };
    const first = asMessages({
      ...base,
      turns: [call, turn('t2', 'user', [firstResult, result('p4', 'c2', 'two')])],
    });
    const changed = asMessages({
      ...base,
      turns: [call, turn('t2', 'user', [firstResult, result('p4', 'c2', 'TWO')])],
    });

    expect(changed[0]).not.toBe(first[0]);
    expect(changed[0]?.parts[0]).toMatchObject({
      state: { status: 'completed', output: 'one' },
    });
    expect(changed[0]?.parts[1]).toMatchObject({
      state: { status: 'completed', output: 'TWO' },
    });
  });

  it('invalidates cached asked messages when the reused images key, session, text, or answer changes', () => {
    const askedImages: LocalImage[] = [];
    const askedInput = (
      overrides: Partial<Parameters<typeof asMessages>[0]> = {}
    ): Parameters<typeof asMessages>[0] => ({
      sessionId: 's1',
      turns: [],
      answering: [],
      asked: 'the question',
      askedImages,
      askedAnswer: 'the answer',
      waiting: [],
      ...overrides,
    });

    const first = asMessages(askedInput());
    expect(first.map(message => message.info.id)).toEqual([
      askedMessageId('s1'),
      partialAnswerMessageId(askedMessageId('s1')),
    ]);
    const repeated = asMessages(askedInput());
    expect(repeated[0]).toBe(first[0]);
    expect(repeated[1]).toBe(first[1]);

    const answered = asMessages(askedInput({ askedAnswer: 'a later answer' }));
    expect(answered[0]).toBe(first[0]);
    expect(answered[1]).not.toBe(first[1]);
    expect(answered[1]?.parts).toMatchObject([{ type: 'text', text: 'a later answer' }]);

    const retexted = asMessages(
      askedInput({ asked: 'another question', askedAnswer: 'a later answer' })
    );
    expect(retexted[0]).not.toBe(first[0]);
    expect(retexted[0]?.parts).toMatchObject([{ type: 'text', text: 'another question' }]);
    expect(retexted[1]).toBe(answered[1]);

    const moved = asMessages(
      askedInput({
        sessionId: 's2',
        asked: 'another question',
        askedAnswer: 'a later answer',
      })
    );
    expect(moved[0]?.info.id).toBe(askedMessageId('s2'));
    expect(moved[0]?.info.sessionID).toBe('s2');
    expect(moved[1]?.info.id).toBe(partialAnswerMessageId(askedMessageId('s2')));
    expect(moved[1]?.info.sessionID).toBe('s2');
    expect(moved[0]).not.toBe(retexted[0]);
    expect(moved[1]).not.toBe(retexted[1]);
  });

  it('invalidates a kept question message when its answer or session changes', () => {
    const kept = {
      id: 'k1',
      text: 'the kept question',
      images: [],
      model: 'kilo/one',
      effort: null,
      afterTurns: 0,
      outcome: 'failed' as const,
      answer: 'first words',
    };
    const base = {
      turns: [],
      answering: [],
      asked: null,
      askedImages: [],
      waiting: [],
      displaced: [kept],
    };
    const first = asMessages({ ...base, sessionId: 's1' });
    expect(first[0]?.info.id).toBe(displacedMessageId('s1', 'k1'));
    expect(first[1]?.parts).toMatchObject([{ type: 'text', text: 'first words' }]);
    const repeated = asMessages({ ...base, sessionId: 's1' });
    expect(repeated[0]).toBe(first[0]);
    expect(repeated[1]).toBe(first[1]);

    const retried = asMessages({
      ...base,
      sessionId: 's1',
      askedFrom: 'k1',
      askedAnswer: 'second words',
    });
    expect(retried[0]).toBe(first[0]);
    expect(retried[1]).not.toBe(first[1]);
    expect(retried[1]?.parts).toMatchObject([{ type: 'text', text: 'second words' }]);

    const moved = asMessages({
      ...base,
      sessionId: 's2',
      askedFrom: 'k1',
      askedAnswer: 'second words',
    });
    expect(moved[0]?.info.id).toBe(displacedMessageId('s2', 'k1'));
    expect(moved[0]?.info.sessionID).toBe('s2');
    expect(moved[1]?.info.id).toBe(partialAnswerMessageId(displacedMessageId('s2', 'k1')));
    expect(moved[1]?.info.sessionID).toBe('s2');
    expect(moved[0]).not.toBe(retried[0]);
    expect(moved[1]).not.toBe(retried[1]);
  });

  it('rebuilds a waiting question message when its waiting index changes', () => {
    const question = { text: 'the waiting question', images: [] };
    const secondQuestion = { text: 'another waiting question', images: [] };
    const base = { sessionId: 's1', turns: [], answering: [], asked: null, askedImages: [] };
    const first = asMessages({ ...base, waiting: [question] });
    const shifted = asMessages({ ...base, waiting: [secondQuestion, question] });
    const repeated = asMessages({ ...base, waiting: [question] });

    expect(first[0]?.info.id).toBe('s1:waiting:0');
    expect(shifted[0]?.info.id).toBe('s1:waiting:0');
    expect(shifted[1]?.info.id).toBe('s1:waiting:1');
    expect(shifted[1]).not.toBe(first[0]);
    expect(repeated[0]?.info.id).toBe('s1:waiting:0');
    expect(repeated[0]).not.toBe(shifted[1]);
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

  it('reuses the settled transcript prefix across streamed chunks without re-walking kept questions', () => {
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
    let reads = 0;
    const displaced = new Proxy([kept], {
      get(target, property, receiver) {
        if (
          property === Symbol.iterator ||
          (typeof property === 'string' && /^\d+$/.test(property))
        ) {
          reads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const turns = [turn('t1', 'user', [text('p1', 'first')])];
    const base = {
      sessionId: 's1',
      turns,
      asked: 'the pending question',
      askedImages: [],
      displaced,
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
    expect(reads).toBeGreaterThan(0);

    reads = 0;
    const second = asMessages({
      ...base,
      answering: answerParts({
        sessionId: 's1',
        parts: [],
        event: { kind: 'delta', text: 'ab' },
        now: 0,
      }),
    });
    expect(reads).toBe(0);
    expect(second.slice(0, -1)).toEqual(first.slice(0, -1));
    for (let index = 0; index < first.length - 1; index += 1) {
      expect(second[index]).toBe(first[index]);
    }
  });

  it('scans only appended turn parts and rebuilds only the tool turn a new result resolves', () => {
    const callParts = trackedParts([
      { id: 'p1', kind: 'toolCall', callId: 'c1', name: 'time', body: '{}' },
    ]);
    const settledParts = trackedParts([text('p2', 'settled answer')]);
    const call = turn('t1', 'assistant', callParts.parts);
    const settled = turn('t2', 'assistant', settledParts.parts);
    const base = { sessionId: 's1', answering: [], asked: null, askedImages: [], waiting: [] };

    const initial = asMessages({ ...base, turns: [call, settled] });
    callParts.reset();
    settledParts.reset();

    const appendedParts = trackedParts([text('p3', 'later answer')]);
    const appended = turn('t3', 'assistant', appendedParts.parts);
    const grown = asMessages({ ...base, turns: [call, settled, appended] });
    expect(callParts.reads()).toBe(0);
    expect(settledParts.reads()).toBe(0);
    expect(grown[0]).toBe(initial[0]);
    expect(grown[1]).toBe(initial[1]);
    expect(grown[2]?.info.id).toBe('t3');

    callParts.reset();
    settledParts.reset();
    appendedParts.reset();
    const resultParts = trackedParts([
      { id: 'p4', kind: 'toolResult', callId: 'c1', body: 'done', failed: false },
    ]);
    const result = turn('t4', 'user', resultParts.parts);
    const resolved = asMessages({ ...base, turns: [call, settled, appended, result] });
    expect(settledParts.reads()).toBe(0);
    expect(appendedParts.reads()).toBe(0);
    expect(callParts.reads()).toBeGreaterThan(0);
    expect(resolved[0]).not.toBe(initial[0]);
    expect(resolved[0]?.parts[0]).toMatchObject({
      state: { status: 'completed', output: 'done' },
    });
    expect(resolved[1]).toBe(initial[1]);
    expect(resolved[2]).toBe(grown[2]);
  });
});

describe('asTranscript and the live answer', () => {
  const base = {
    sessionId: 's1',
    turns: [turn('t1', 'user', [text('p1', 'first')])],
    asked: 'second',
    askedImages: [],
    waiting: [{ text: 'queued', images: [] }],
  };

  it('splits the live answer out before queued questions while keeping asMessages order', () => {
    const answering = answerParts({
      sessionId: 's1',
      parts: [],
      event: { kind: 'delta', text: 'streaming' },
      now: 0,
    });
    const transcript = asTranscript({ ...base, answering });
    expect(transcript.base.map(message => message.info.id)).toEqual(['t1', 's1:asked']);
    expect(transcript.answering?.info.id).toBe('s1:answering');
    expect(transcript.answering?.parts).toMatchObject([{ type: 'text', text: 'streaming' }]);
    expect(transcript.waiting.map(message => message.info.id)).toEqual(['s1:waiting:0']);
    expect(asMessages({ ...base, answering }).map(message => message.info.id)).toEqual([
      't1',
      's1:asked',
      's1:answering',
      's1:waiting:0',
    ]);
  });

  it('draws no live bubble for reasoning alone but includes it with visible content', () => {
    const reasoning = answerParts({
      sessionId: 's1',
      parts: [],
      event: { kind: 'reasoning', text: 'thinking' },
      now: 0,
    });
    expect(liveAnswerMessage('s1', reasoning)).toBeNull();
    expect(asTranscript({ ...base, answering: reasoning }).answering).toBeNull();

    const withText = answerParts({
      sessionId: 's1',
      parts: reasoning,
      event: { kind: 'delta', text: 'answer' },
      now: 1,
    });
    expect(liveAnswerMessage('s1', withText)?.parts).toMatchObject([
      { type: 'reasoning', text: 'thinking' },
      { type: 'text', text: 'answer' },
    ]);
  });

  it('keeps a live tool-only answer before queued questions', () => {
    const answering = answerParts({
      sessionId: 's1',
      parts: [],
      event: { kind: 'toolCall', call: { id: 'c1', name: 'time', arguments: '{}' } },
      now: 1,
    });
    const transcript = asTranscript({ ...base, answering });
    expect(transcript.answering?.parts).toMatchObject([{ type: 'tool' }]);
    expect(asMessages({ ...base, answering }).map(message => message.info.id)).toEqual([
      't1',
      's1:asked',
      's1:answering',
      's1:waiting:0',
    ]);
  });
});
