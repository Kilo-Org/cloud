/* eslint-disable max-lines -- the suite pins output equivalence, structural work counts, referential stability, cache bounds, TTL, and invalidation together. */
import { type Part, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { type Turn } from '@kilocode/harness-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LocalImage } from '@/lib/agent-attachments/local-image';

import { answerParts } from './answer-parts';
import { type Displaced, type Question } from './state';
import { asMessages, invalidateTranscriptCache } from './turns';

type TranscriptInput = Parameters<typeof asMessages>[0];

const turn = (id: string, role: Turn['role'], parts: Turn['parts']): Turn => ({
  id,
  sessionId: 's1',
  role,
  parts,
});

const text = (id: string, body: string) => ({ id, kind: 'text' as const, body });

const image = (data: string): LocalImage => ({ media: 'image/jpeg', data });

const keptQuestion = (id: string, overrides: Partial<Displaced> = {}): Displaced => ({
  id,
  text: `question ${id}`,
  images: [],
  model: 'kilo/one',
  effort: null,
  afterTurns: 0,
  outcome: 'failed',
  ...overrides,
});

const inputFor = (overrides: Partial<TranscriptInput> = {}): TranscriptInput => ({
  sessionId: 's1',
  turns: [],
  answering: [],
  asked: null,
  askedImages: [],
  askedFrom: null,
  askedAnswer: null,
  displaced: [],
  waiting: [],
  ...overrides,
});

const messageWithId = (messages: readonly StoredMessage[], id: string): StoredMessage => {
  const message = messages.find(candidate => candidate.info.id === id);
  if (message === undefined) {
    throw new Error(`no message ${id}`);
  }
  return message;
};

const trackedTurn = (id: string, role: Turn['role'], onParts: () => void): Turn => {
  const parts = [text(`${id}:p`, `body ${id}`)];
  const tracked: Turn = { id, sessionId: 's1', role, parts };
  Object.defineProperty(tracked, 'parts', {
    enumerable: true,
    get() {
      onParts();
      return parts;
    },
  });
  return tracked;
};

describe('asMessages transcript cache', () => {
  beforeEach(() => {
    invalidateTranscriptCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    invalidateTranscriptCache();
  });

  it('matches an uncached build for a complex transcript', () => {
    const input = inputFor({
      sessionId: 's-complex',
      turns: [
        turn('t1', 'assistant', [
          text('p1', 'Checking.'),
          { id: 'p2', kind: 'toolCall', callId: 'c1', name: 'time', body: '{"query":"today"}' },
        ]),
        turn('t2', 'user', [
          { id: 'p3', kind: 'toolResult', callId: 'c1', body: 'noon', failed: false },
        ]),
        turn('t3', 'assistant', [
          text('p4', 'Again.'),
          { id: 'p5', kind: 'toolCall', callId: 'c1', name: 'time', body: '{"query":"tomorrow"}' },
        ]),
        turn('t4', 'user', [
          { id: 'p6', kind: 'toolResult', callId: 'c1', body: 'tomorrow noon', failed: false },
        ]),
        turn('t5', 'assistant', [{ id: 'p7', kind: 'reasoning', body: 'only thinking' }]),
        turn('t6', 'user', [text('p8', 'thanks')]),
      ],
      displaced: [
        keptQuestion('k1', { afterTurns: 1, answer: 'stopped words' }),
        keptQuestion('k2', { afterTurns: 99, outcome: 'stopped' }),
      ],
      asked: 'current question',
      askedImages: [image('AAAA')],
      askedAnswer: 'partial current answer',
      answering: answerParts({
        sessionId: 's-complex',
        parts: [],
        event: { kind: 'delta', text: 'streaming' },
        now: 0,
      }),
      waiting: [
        { text: 'question k1', images: [], from: 'k1' },
        { text: 'plain queued', images: [] },
      ],
    });

    asMessages(input);
    const cached = asMessages(input);
    invalidateTranscriptCache('s-complex');
    const uncached = asMessages(input);

    expect(cached).toEqual(uncached);
    expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
  });

  it('does not rescan turns or rebuild historical messages as the answer streams', () => {
    let scans = 0;
    const turns = [
      trackedTurn('t1', 'user', () => {
        scans += 1;
      }),
      trackedTurn('t2', 'assistant', () => {
        scans += 1;
      }),
    ];
    const input = inputFor({ turns, asked: 'what is a monad' });
    const first = asMessages(input);
    const compiledScans = scans;
    const firstHistorical = messageWithId(first, 't1');
    const firstAnswer = messageWithId(first, 't2');
    expect(compiledScans).toBeGreaterThan(0);

    let answering: readonly Part[] = [];
    let expected = '';
    for (const chunk of ['a', 'n', 's', 'w', 'e', 'r']) {
      expected += chunk;
      answering = answerParts({
        sessionId: 's1',
        parts: answering,
        event: { kind: 'delta', text: chunk },
        now: 0,
      });
      const messages = asMessages({ ...input, answering });
      expect(scans).toBe(compiledScans);
      expect(messageWithId(messages, 't1')).toBe(firstHistorical);
      expect(messageWithId(messages, 't2')).toBe(firstAnswer);
      const streaming = messages.at(-1);
      expect(streaming?.info.id).toBe('s1:answering');
      expect(streaming?.parts.map(part => (part.type === 'text' ? part.text : ''))).toEqual([
        expected,
      ]);
    }
  });

  it('reuses compiled turns when pending, kept, or waiting fields change', () => {
    let scans = 0;
    const turns = [
      trackedTurn('t1', 'user', () => {
        scans += 1;
      }),
      trackedTurn('t2', 'assistant', () => {
        scans += 1;
      }),
    ];
    const kept = keptQuestion('k1', { answer: 'old words' });
    const waiting: Question[] = [{ text: 'queued', images: [] }];
    const input = inputFor({
      turns,
      asked: 'pending',
      askedImages: [image('AAAA')],
      askedFrom: null,
      askedAnswer: 'partial',
      displaced: [kept],
      waiting,
    });
    const base = asMessages(input);
    const compiledScans = scans;
    const firstHistorical = messageWithId(base, 't1');
    const secondHistorical = messageWithId(base, 't2');
    const textsById = (messages: readonly StoredMessage[], id: string) =>
      messageWithId(messages, id)
        .parts.map(part => (part.type === 'text' ? part.text : ''))
        .join('');

    const variants: {
      readonly change: Partial<TranscriptInput>;
      readonly check: (messages: readonly StoredMessage[]) => void;
    }[] = [
      {
        change: { asked: 'other pending' },
        check: messages => {
          expect(textsById(messages, 's1:asked')).toBe('other pending');
        },
      },
      {
        change: { askedImages: [image('BBBB')] },
        check: messages => {
          expect(messageWithId(messages, 's1:asked').parts[0]).toMatchObject({
            type: 'file',
            url: 'data:image/jpeg;base64,BBBB',
          });
        },
      },
      {
        change: { askedFrom: 'k1' },
        check: messages => {
          expect(messages.map(message => message.info.id)).toEqual([
            's1:displaced:k1',
            's1:displaced:k1:partial',
            't1',
            't2',
            's1:waiting:0',
          ]);
          expect(textsById(messages, 's1:displaced:k1:partial')).toBe('partial');
        },
      },
      {
        change: { askedAnswer: 'different partial' },
        check: messages => {
          expect(textsById(messages, 's1:asked:partial')).toBe('different partial');
        },
      },
      {
        change: { displaced: [{ ...kept, answer: 'new words' }] },
        check: messages => {
          expect(textsById(messages, 's1:displaced:k1:partial')).toBe('new words');
        },
      },
      {
        change: { waiting: [...waiting, { text: 'second queued', images: [] }] },
        check: messages => {
          expect(textsById(messages, 's1:waiting:1')).toBe('second queued');
        },
      },
    ];

    for (const { change, check } of variants) {
      const messages = asMessages({ ...input, ...change });
      expect(scans).toBe(compiledScans);
      expect(messageWithId(messages, 't1')).toBe(firstHistorical);
      expect(messageWithId(messages, 't2')).toBe(secondHistorical);
      check(messages);
    }
  });

  it('matches cached empty arrays against fresh empty literals', () => {
    const first = asMessages(
      inputFor({
        sessionId: 's-empty-arrays',
        turns: [],
        asked: 'question',
        askedImages: [],
        displaced: [],
        waiting: [],
      })
    );
    const second = asMessages(
      inputFor({
        sessionId: 's-empty-arrays',
        turns: [],
        asked: 'question',
        askedImages: [],
        displaced: [],
        waiting: [],
      })
    );
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
  });

  it('keeps cached entries safe when the caller mutates the returned array', () => {
    const input = inputFor({
      sessionId: 's-mutate-result',
      turns: [
        turn('t1', 'user', [text('p1', 'one')]),
        turn('t2', 'assistant', [text('p2', 'two')]),
      ],
    });
    const first = asMessages(input);
    const expectedIds = first.map(message => message.info.id);
    const firstMessage = messageWithId(first, 't1');

    first.length = 0;
    first.push(firstMessage);

    const second = asMessages(input);
    expect(second.map(message => message.info.id)).toEqual(expectedIds);
    expect(second[0]).toBe(firstMessage);
  });

  it('invalidates stale entries after in-place length and boundary changes', () => {
    const turns: Turn[] = [
      turn('t1', 'user', [text('p1', 'one')]),
      turn('t2', 'assistant', [text('p2', 'two')]),
    ];
    const input = inputFor({ sessionId: 's-mutate-inputs', turns });
    expect(asMessages(input).map(message => message.info.id)).toEqual(['t1', 't2']);

    const replacement = turn('t2b', 'assistant', [text('p2b', 'two changed')]);
    turns[1] = replacement;
    expect(asMessages(input).map(message => message.info.id)).toEqual(['t1', 't2b']);

    turns.pop();
    expect(asMessages(input).map(message => message.info.id)).toEqual(['t1']);

    turns.push(turn('t3', 'assistant', [text('p3', 'three')]));
    expect(asMessages(input).map(message => message.info.id)).toEqual(['t1', 't3']);

    const firstReplacement = turn('t1b', 'user', [text('p1b', 'one changed')]);
    turns[0] = firstReplacement;
    expect(asMessages(input).map(message => message.info.id)).toEqual(['t1b', 't3']);

    const displaced: Displaced[] = [];
    const displacedInput = inputFor({
      sessionId: 's-mutate-displaced',
      turns: [turn('t1', 'user', [text('p1', 'one')])],
      displaced,
    });
    expect(asMessages(displacedInput).map(message => message.info.id)).toEqual(['t1']);
    displaced.push(keptQuestion('k1'));
    expect(asMessages(displacedInput).map(message => message.info.id)).toEqual([
      's-mutate-displaced:displaced:k1',
      't1',
    ]);
    displaced.push(keptQuestion('k2', { afterTurns: 1 }));
    expect(asMessages(displacedInput).map(message => message.info.id)).toEqual([
      's-mutate-displaced:displaced:k1',
      't1',
      's-mutate-displaced:displaced:k2',
    ]);
    displaced[1] = keptQuestion('k2b', { afterTurns: 1 });
    expect(asMessages(displacedInput).map(message => message.info.id)).toEqual([
      's-mutate-displaced:displaced:k1',
      't1',
      's-mutate-displaced:displaced:k2b',
    ]);
    displaced.length = 0;
    expect(asMessages(displacedInput).map(message => message.info.id)).toEqual(['t1']);

    const askedImages: LocalImage[] = [];
    const imagesInput = inputFor({ sessionId: 's-mutate-images', asked: 'look', askedImages });
    expect(asMessages(imagesInput)[0]?.parts.map(part => part.type)).toEqual(['text']);
    askedImages.push(image('AAAA'));
    expect(asMessages(imagesInput)[0]?.parts.map(part => part.type)).toEqual(['file', 'text']);
    askedImages[0] = image('BBBB');
    expect(asMessages(imagesInput)[0]?.parts[0]).toMatchObject({
      type: 'file',
      url: 'data:image/jpeg;base64,BBBB',
    });
    askedImages.length = 0;
    expect(asMessages(imagesInput)[0]?.parts.map(part => part.type)).toEqual(['text']);

    const waiting: Question[] = [];
    const waitingInput = inputFor({ sessionId: 's-mutate-waiting', waiting });
    expect(asMessages(waitingInput).map(message => message.info.id)).toEqual([]);
    waiting.push({ text: 'later', images: [] });
    expect(asMessages(waitingInput).map(message => message.info.id)).toEqual([
      's-mutate-waiting:waiting:0',
    ]);
    waiting[0] = { text: 'different later', images: [] };
    const changedWaiting = asMessages(waitingInput);
    expect(changedWaiting[0]?.parts[0]).toMatchObject({ type: 'text', text: 'different later' });
    waiting.length = 0;
    expect(asMessages(waitingInput).map(message => message.info.id)).toEqual([]);
  });

  it('evicts the least recently used session past 32 entries', () => {
    const inputs = new Map<string, TranscriptInput>();
    const inputForSession = (sessionId: string): TranscriptInput => {
      const existing = inputs.get(sessionId);
      if (existing !== undefined) {
        return existing;
      }
      const base = turn(`t-${sessionId}`, 'assistant', [text('p', `answer ${sessionId}`)]);
      const input = inputFor({
        sessionId,
        turns: [{ ...base, sessionId }],
      });
      inputs.set(sessionId, input);
      return input;
    };

    const initial = new Map<string, StoredMessage>();
    for (let index = 0; index < 32; index += 1) {
      const id = `session-${index}`;
      initial.set(id, messageWithId(asMessages(inputForSession(id)), `t-${id}`));
    }

    // Touch session-0 so session-1 becomes the least recently used entry.
    expect(messageWithId(asMessages(inputForSession('session-0')), 't-session-0')).toBe(
      initial.get('session-0')
    );
    asMessages(inputForSession('session-32'));

    expect(messageWithId(asMessages(inputForSession('session-0')), 't-session-0')).toBe(
      initial.get('session-0')
    );
    expect(messageWithId(asMessages(inputForSession('session-1')), 't-session-1')).not.toBe(
      initial.get('session-1')
    );
  });

  it('expires entries after five minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const input = inputFor({
      sessionId: 's-ttl',
      turns: [turn('t1', 'assistant', [text('p1', 'hello')])],
    });
    const first = asMessages(input);
    const firstMessage = messageWithId(first, 't1');

    vi.setSystemTime(1_000_000 + 4 * 60_000);
    const stillCached = asMessages(input);
    expect(messageWithId(stillCached, 't1')).toBe(firstMessage);

    vi.setSystemTime(1_000_000 + 5 * 60_000);
    const expired = asMessages(input);
    expect(messageWithId(expired, 't1')).not.toBe(firstMessage);
    expect(JSON.stringify(expired)).toBe(JSON.stringify(stillCached));
  });

  it('supports explicit invalidation for one session or all sessions', () => {
    const inputOne = inputFor({
      sessionId: 's-inv-one',
      turns: [turn('t1', 'assistant', [text('p1', 'one')])],
    });
    const inputTwo = inputFor({
      sessionId: 's-inv-two',
      turns: [turn('t1', 'assistant', [text('p1', 'two')])],
    });
    const one = messageWithId(asMessages(inputOne), 't1');
    const two = messageWithId(asMessages(inputTwo), 't1');

    invalidateTranscriptCache('s-inv-one');
    expect(messageWithId(asMessages(inputOne), 't1')).not.toBe(one);
    expect(messageWithId(asMessages(inputTwo), 't1')).toBe(two);

    invalidateTranscriptCache();
    expect(messageWithId(asMessages(inputTwo), 't1')).not.toBe(two);
  });
});
