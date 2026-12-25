/* eslint-disable max-lines -- the batching and per-chat title contracts share the pending-question store mock. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  askedIn,
  forgetAsked,
  keptIn,
  migrateAsked,
  newKeptId,
  recordAskedFailure,
  rememberAsked,
  rememberFirstQuestion,
  replaceKept,
  titledByAsked,
} from './pending';
import { DERIVED_CHAT_TEXT_MAX_LENGTH } from './title';

const stored = vi.hoisted(() => new Map<string, string>());
const kvCalls = vi.hoisted(() => ({ getItem: 0, getItems: 0 }));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: (scope: string, key: string) => {
    kvCalls.getItem += 1;
    return Promise.resolve(stored.get(`${scope}:${key}`) ?? null);
  },
  getItems: (scopes: readonly string[], keys: readonly string[]) => {
    kvCalls.getItems += 1;
    const values: { scope: string; k: string; v: string }[] = [];
    for (const scope of scopes) {
      for (const key of keys) {
        const value = stored.get(`${scope}:${key}`);
        if (value !== undefined) {
          values.push({ scope, k: key, v: value });
        }
      }
    }
    return Promise.resolve(values);
  },
  setItem: async (scope: string, key: string, value: string) => {
    await Promise.resolve();
    stored.set(`${scope}:${key}`, value);
  },
  removeItem: async (scope: string, key: string) => {
    await Promise.resolve();
    stored.delete(`${scope}:${key}`);
  },
  // Only the record this reader saw: a newer question in the gap survives.
  removeItemIfValue: (scope: string, key: string, value: string) =>
    Promise.resolve(stored.get(`${scope}:${key}`) === value && stored.delete(`${scope}:${key}`)),
}));

const row = (sessionId: string, title: string) => ({
  sessionId,
  model: 'kilo/one',
  title,
  preview: '',
  updatedAt: 1,
});

beforeEach(() => {
  stored.clear();
  kvCalls.getItem = 0;
  kvCalls.getItems = 0;
});

describe('the reason a question failed', () => {
  const question = { text: 'what is a monad', model: 'kilo/one', effort: null, images: [] };

  it('is kept with the question that waits', async () => {
    await rememberAsked('failed', question);
    await recordAskedFailure('failed', 'modelChat.creditsRequired');

    expect(await askedIn('failed')).toMatchObject({
      text: 'what is a monad',
      failureKey: 'modelChat.creditsRequired',
    });
  });

  it('is cleared when the question is asked again', async () => {
    await rememberAsked('asked-again', question);
    await recordAskedFailure('asked-again', 'modelChat.creditsRequired');

    await rememberAsked('asked-again', question);

    expect(await askedIn('asked-again')).toMatchObject({ failureKey: null });
  });

  it('is dropped with the question', async () => {
    await rememberAsked('answered', question);
    await recordAskedFailure('answered', 'modelChat.creditsRequired');

    await forgetAsked('answered');

    expect(await askedIn('answered')).toBeNull();
  });

  it('has nowhere to stay without a remembered question', async () => {
    await recordAskedFailure('unknown', 'modelChat.creditsRequired');

    expect(await askedIn('unknown')).toBeNull();
  });

  it('reads a question remembered before failures were kept as one with none', async () => {
    stored.set(
      'chat-asked-target:older',
      JSON.stringify({ text: 'older question', model: 'kilo/one', effort: null, images: [] })
    );

    expect(await askedIn('older')).toMatchObject({ text: 'older question', failureKey: null });
  });
});

describe('a stored question nothing can read', () => {
  const question = { text: 'a second try', model: 'kilo/one', effort: null, images: [] };
  const reported: string[] = [];

  beforeEach(() => {
    // The unreadable read reports itself; the test that cares asserts the report.
    reported.length = 0;
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      reported.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is answered as no question and dropped from the store', async () => {
    stored.set('chat-asked-target:broken', 'not json');
    expect(await askedIn('broken')).toBeNull();
    // Kept, it would fail every later open of the chat on the same value.
    expect(stored.has('chat-asked-target:broken')).toBe(false);
  });

  it('is answered the same when it is json of the wrong shape', async () => {
    stored.set('chat-asked-target:shapeless', JSON.stringify({ text: 5 }));
    expect(await askedIn('shapeless')).toBeNull();
    expect(stored.has('chat-asked-target:shapeless')).toBe(false);
  });

  it('is replaced by the next question the chat asks', async () => {
    stored.set('chat-asked-target:recovering', 'not json');
    // Read first, so the recovery is about the record that nothing could read.
    expect(await askedIn('recovering')).toBeNull();

    await rememberAsked('recovering', question);

    expect(await askedIn('recovering')).toMatchObject(question);
  });

  it('leaves a row it cannot name untitled instead of rejecting the listing', async () => {
    stored.set('chat-asked-target:unnamed', 'not json');
    expect(await titledByAsked([row('unnamed', '')])).toEqual([row('unnamed', '')]);
    expect(stored.has('chat-asked-target:unnamed')).toBe(false);
    expect(reported).toHaveLength(1);
  });

  it('is dropped without the legacy text that still upgrades the chat', async () => {
    stored.set('chat-asked:legacy', 'a question from before targets');
    stored.set('chat-asked-target:legacy', 'not json');
    expect(await askedIn('legacy')).toBeNull();

    await migrateAsked('legacy', 'kilo/one');

    expect(await askedIn('legacy')).toMatchObject({
      text: 'a question from before targets',
      model: 'kilo/one',
    });
    expect(stored.has('chat-asked:legacy')).toBe(false);
  });

  it('says once that it could not be read, without the words it held', async () => {
    const words = 'the words nobody may log';
    stored.set('chat-asked-target:quiet', JSON.stringify({ text: words, model: 5 }));

    expect(await askedIn('quiet')).toBeNull();

    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('could not be read');
    // What the person asked is in the store, not in the log.
    expect(reported[0]).not.toContain(words);
  });
});

describe('titledByAsked', () => {
  it('names a chat whose only question failed with that question', async () => {
    await rememberAsked('failed', {
      text: 'what is a monad',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    expect(await titledByAsked([row('failed', '')])).toEqual([row('failed', 'what is a monad')]);
  });

  it('keeps the name or the first stored question over the one that waits', async () => {
    await rememberAsked('renamed', {
      text: 'later question',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    await rememberAsked('answered', {
      text: 'later question',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    expect(
      await titledByAsked([row('renamed', 'Greetings'), row('answered', 'first question')])
    ).toEqual([row('renamed', 'Greetings'), row('answered', 'first question')]);
  });

  it('names the chat for the first question a later send kept, not the one that replaced it', async () => {
    await rememberFirstQuestion('kept', 'the question it was opened for');
    await replaceKept('kept', [
      {
        id: 'k1',
        text: 'the question it was opened for',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('kept', {
      text: 'the question asked after it',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    expect(await titledByAsked([row('kept', '')])).toEqual([
      row('kept', 'the question it was opened for'),
    ]);
  });

  it('keeps naming the chat for the first question after that one is asked again', async () => {
    await rememberFirstQuestion('retried', 'the question it was opened for');
    // The first question was asked again, so the only kept question is the later one.
    await replaceKept('retried', [
      {
        id: 'k1',
        text: 'the question asked after it',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('retried', {
      text: 'the question it was opened for',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    expect(await titledByAsked([row('retried', '')])).toEqual([
      row('retried', 'the question it was opened for'),
    ]);
  });

  it('carries the failure a kept question ended with, and reads one written without it', async () => {
    await replaceKept('causes', [
      {
        id: 'c1',
        text: 'a question the balance refused',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
        failureKey: 'modelChat.creditsRequired',
      },
      {
        id: 'c2',
        text: 'a question kept before the cause was written down',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);

    const written = await keptIn('causes');
    // The cause travels with the bubble; a record from before it existed says
    // nothing about one rather than dropping the entry.
    expect(written.map(one => one.failureKey)).toEqual(['modelChat.creditsRequired', null]);
  });

  it('names each question with an identifier no other question has', () => {
    // An identifier is made, not read from the list, which may not hold a queued
    // retry's copy yet: taking the next free number would land on that copy.
    expect(newKeptId()).not.toBe(newKeptId());
  });

  it('writes the whole list, so two questions that say the same words stay two attempts', async () => {
    const words = {
      text: 'the same words',
      images: [],
      model: 'kilo/one',
      effort: null,
      afterTurns: 0,
      outcome: 'failed' as const,
    };
    await replaceKept('twice', [
      { id: 'a', ...words },
      { id: 'b', ...words },
    ]);

    const written = await keptIn('twice');
    expect(written.map(one => one.id)).toEqual(['a', 'b']);
    // A later write replaces the list rather than adding to it.
    await replaceKept('twice', [{ id: 'b', ...words }]);
    const replaced = await keptIn('twice');
    expect(replaced.map(one => one.id)).toEqual(['b']);
  });

  it('reads an entry written with a numbered identifier as the name it is', async () => {
    stored.set(
      'chat-kept-questions:numbered',
      JSON.stringify([
        {
          id: 4,
          text: 'a numbered entry',
          model: 'kilo/one',
          effort: null,
          images: [],
          afterTurns: 0,
          outcome: 'failed',
        },
      ])
    );

    const written = await keptIn('numbered');
    expect(written.map(one => one.id)).toEqual(['4']);
  });

  it('answers the readable entries when one of them cannot be read', async () => {
    const entry = (id: string, text: string) => ({
      id,
      text,
      model: 'kilo/one',
      effort: null,
      images: [],
      afterTurns: 0,
      outcome: 'failed',
    });
    stored.set(
      'chat-kept-questions:partial',
      JSON.stringify([entry('a', 'the readable one'), { nope: true }, entry('b', 'the other one')])
    );
    stored.set('chat-kept-questions:garbled', 'not json');
    stored.set('chat-kept-questions:shapeless', JSON.stringify({ nope: true }));

    const written = await keptIn('partial');
    expect(written.map(one => one.text)).toEqual(['the readable one', 'the other one']);
    // A record nothing can read is answered empty rather than thrown out of the open.
    expect(await keptIn('garbled')).toEqual([]);
    expect(await keptIn('shapeless')).toEqual([]);
  });

  it('leaves a chat with no question untitled', async () => {
    expect(await titledByAsked([row('fresh', '')])).toEqual([row('fresh', '')]);
  });

  it('batches every untitled chat lookup into one store call', async () => {
    await rememberFirstQuestion('named', 'the opening question');
    await replaceKept('kept', [
      {
        id: 'k1',
        text: 'the kept question',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('asked', {
      text: 'the waiting question',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    const chats = [
      row('named', ''),
      row('kept', ''),
      row('asked', ''),
      row('fresh', ''),
      row('already', 'Already titled'),
    ];
    kvCalls.getItem = 0;
    kvCalls.getItems = 0;

    expect(await titledByAsked(chats)).toEqual([
      row('named', 'the opening question'),
      row('kept', 'the kept question'),
      row('asked', 'the waiting question'),
      row('fresh', ''),
      row('already', 'Already titled'),
    ]);
    // One batched read replaces three per-chat queries for every untitled row.
    expect(kvCalls.getItems).toBe(1);
    expect(kvCalls.getItem).toBe(0);
  });

  it('reads nothing when every chat already has a title', async () => {
    const chats = [row('one', 'One'), row('two', 'Two')];

    expect(await titledByAsked(chats)).toEqual(chats);
    expect(kvCalls.getItems).toBe(0);
    expect(kvCalls.getItem).toBe(0);
  });

  it('reduces the waiting question to one short line instead of the whole message', async () => {
    const long = 'a question about the composer '.repeat(200);
    await rememberAsked('long', {
      text: long,
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    const [titled] = await titledByAsked([row('long', '')]);

    expect(titled?.title).toHaveLength(DERIVED_CHAT_TEXT_MAX_LENGTH);
    expect(titled?.title.endsWith('…')).toBe(true);
  });
});
