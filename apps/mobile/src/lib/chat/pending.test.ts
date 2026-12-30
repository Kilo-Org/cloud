/* eslint-disable max-lines -- the title-resolution suite keeps every fallback stage beside the pending-question lifecycle it reads */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  askedIn,
  forgetAsked,
  forgetQuestions,
  keptIn,
  migrateAsked,
  moveQuestions,
  newKeptId,
  recordAskedFailure,
  rememberAsked,
  rememberFirstQuestion,
  replaceKept,
  titledByAsked,
  titledChat,
} from './pending';
import { DERIVED_CHAT_TEXT_MAX_LENGTH } from './title';

const stored = vi.hoisted(() => new Map<string, string>());
const kvReads = vi.hoisted(() => ({
  getItem: 0,
  getItems: 0,
  chunkSizes: [] as number[],
  scopes: [] as string[],
}));
const kvWrites = vi.hoisted(() => ({
  imageSets: 0,
  imageRemoves: 0,
  keyPrefixes: [] as string[],
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: (scope: string, key: string) => {
    kvReads.getItem += 1;
    return Promise.resolve(stored.get(`${scope}:${key}`) ?? null);
  },
  getItems: (scope: string, keys: readonly string[]) => {
    kvReads.getItems += 1;
    kvReads.chunkSizes.push(keys.length);
    kvReads.scopes.push(scope);
    const found = new Map<string, string>();
    for (const key of new Set(keys)) {
      const value = stored.get(`${scope}:${key}`);
      if (value !== undefined) {
        found.set(key, value);
      }
    }
    return Promise.resolve(found);
  },
  setItem: async (scope: string, key: string, value: string) => {
    await Promise.resolve();
    if (scope === 'chat-kept-question-images') {
      kvWrites.imageSets += 1;
    }
    stored.set(`${scope}:${key}`, value);
  },
  removeItem: async (scope: string, key: string) => {
    await Promise.resolve();
    if (scope === 'chat-kept-question-images') {
      kvWrites.imageRemoves += 1;
    }
    stored.delete(`${scope}:${key}`);
  },
  removeKeyPrefix: async (scope: string, prefix: string) => {
    await Promise.resolve();
    kvWrites.keyPrefixes.push(`${scope}:${prefix}`);
    const fullPrefix = `${scope}:${prefix}`;
    for (const key of stored.keys()) {
      if (key.startsWith(fullPrefix)) {
        stored.delete(key);
      }
    }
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
  kvReads.getItem = 0;
  kvReads.getItems = 0;
  kvReads.chunkSizes.length = 0;
  kvReads.scopes.length = 0;
  kvWrites.imageSets = 0;
  kvWrites.imageRemoves = 0;
  kvWrites.keyPrefixes.length = 0;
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
  });

  it('drops a corrupt batched fallback once without logging its words', async () => {
    const words = 'the words nobody may log';
    stored.set('chat-asked-target:batched-corrupt', JSON.stringify({ text: words, model: 5 }));

    expect(await titledByAsked([row('batched-corrupt', '')])).toEqual([row('batched-corrupt', '')]);
    expect(stored.has('chat-asked-target:batched-corrupt')).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('could not be read');
    expect(reported[0]).not.toContain(words);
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
  it('reads no keys when every chat is already titled', async () => {
    const chats = [row('first', 'One'), row('second', 'Two')];

    expect(await titledByAsked(chats)).toEqual(chats);
    expect(kvReads.getItem).toBe(0);
    expect(kvReads.getItems).toBe(0);
  });

  it('batches title lookups in stages while preserving fallback precedence', async () => {
    await rememberFirstQuestion('named', 'the name');
    await rememberAsked('named', {
      text: 'asked later',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    await replaceKept('kept', [
      {
        id: 'k1',
        text: 'kept words',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('kept', {
      text: 'asked later',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    await rememberAsked('asked', {
      text: 'asked words',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    await rememberFirstQuestion('empty-name', '');
    await rememberAsked('empty-name', {
      text: 'asked but named empty',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    kvReads.getItem = 0;
    kvReads.getItems = 0;
    kvReads.chunkSizes.length = 0;

    const chats = [
      row('fresh', ''),
      row('kept', ''),
      row('named', ''),
      row('asked', ''),
      row('empty-name', ''),
      row('already', 'Existing'),
    ];

    expect(await titledByAsked(chats)).toEqual([
      row('fresh', ''),
      row('kept', 'kept words'),
      row('named', 'the name'),
      row('asked', 'asked words'),
      row('empty-name', ''),
      row('already', 'Existing'),
    ]);
    expect(kvReads.getItem).toBe(0);
    expect(kvReads.getItems).toBe(3);
    expect(kvReads.chunkSizes).toEqual([5, 3, 2]);
  });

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

describe('titledChat', () => {
  it('reads no keys for an already titled chat', async () => {
    expect(await titledChat({ sessionId: 'titled', title: 'Existing' })).toEqual({
      sessionId: 'titled',
      title: 'Existing',
    });
    expect(kvReads.getItems).toBe(0);
  });

  it('reads at most one key per fallback stage and stops at the first answer', async () => {
    await rememberFirstQuestion('named', 'the name');
    await replaceKept('named', [
      {
        id: 'k1',
        text: 'kept words',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('named', {
      text: 'asked words',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    kvReads.getItems = 0;
    kvReads.chunkSizes.length = 0;

    expect(await titledChat({ sessionId: 'named', title: '' })).toEqual({
      sessionId: 'named',
      title: 'the name',
    });
    expect(kvReads.getItems).toBe(1);
    expect(kvReads.chunkSizes).toEqual([1]);
  });

  it('reads only kept and pending fallbacks for one chat when the name is absent', async () => {
    await replaceKept('kept', [
      {
        id: 'k1',
        text: 'kept words',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
      },
    ]);
    await rememberAsked('asked', {
      text: 'asked words',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    kvReads.getItems = 0;
    kvReads.chunkSizes.length = 0;

    expect(await titledChat({ sessionId: 'kept', title: '' })).toEqual({
      sessionId: 'kept',
      title: 'kept words',
    });
    expect(kvReads.getItems).toBe(2);
    expect(kvReads.chunkSizes).toEqual([1, 1]);

    kvReads.getItems = 0;
    kvReads.chunkSizes.length = 0;
    expect(await titledChat({ sessionId: 'asked', title: '' })).toEqual({
      sessionId: 'asked',
      title: 'asked words',
    });
    expect(kvReads.getItems).toBe(3);
    expect(kvReads.chunkSizes).toEqual([1, 1, 1]);
  });

  it('preserves an empty remembered name over later fallbacks', async () => {
    await rememberFirstQuestion('empty', '');
    await rememberAsked('empty', {
      text: 'asked later',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    expect(await titledChat({ sessionId: 'empty', title: '' })).toEqual({
      sessionId: 'empty',
      title: '',
    });
  });

  it('drops an unreadable pending record instead of rejecting the title', async () => {
    stored.set('chat-asked-target:corrupt-chat', 'not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await titledChat({ sessionId: 'corrupt-chat', title: '' })).toEqual({
        sessionId: 'corrupt-chat',
        title: '',
      });
      expect(stored.has('chat-asked-target:corrupt-chat')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('kept question images', () => {
  const image = { media: 'image/png', data: 'QUJDREVG' };
  const entry = (id: string, images: readonly { media: string; data: string }[] = [image]) => ({
    id,
    text: 'what is in this picture',
    images,
    model: 'kilo/one',
    effort: null,
    afterTurns: 0,
    outcome: 'failed' as const,
  });
  const imageRowKeys = () =>
    [...stored.keys()].filter(key => key.startsWith('chat-kept-question-images:'));

  it('stores image payloads in their own encrypted rows and resolves them back', async () => {
    await replaceKept('kept-images', [entry('a')]);

    const metadata = stored.get('chat-kept-questions:kept-images');
    expect(metadata).not.toContain(image.data);
    expect(JSON.parse(metadata ?? '[]')).toEqual([
      expect.objectContaining({
        images: [{ ref: expect.any(String), media: image.media }],
      }),
    ]);
    expect(imageRowKeys()).toHaveLength(1);
    const kept = await keptIn('kept-images');
    expect(kept[0]?.images).toEqual([image]);
  });

  it('rewrites only the metadata when an unchanged image is kept again', async () => {
    await replaceKept('stable-images', [entry('a')]);
    kvWrites.imageSets = 0;

    await replaceKept('stable-images', [entry('a'), entry('b', [])]);

    expect(kvWrites.imageSets).toBe(0);
    const written = await keptIn('stable-images');
    expect(written.map(one => one.id)).toEqual(['a', 'b']);
    expect(written[0]?.images).toEqual([image]);
  });

  it('removes image rows when their kept entry is dropped or the chat is forgotten', async () => {
    await replaceKept('dropping-images', [entry('a'), entry('b', [])]);
    expect(imageRowKeys()).toHaveLength(1);

    await replaceKept('dropping-images', [entry('b', [])]);
    expect(imageRowKeys()).toEqual([]);

    await replaceKept('forgotten-images', [entry('a')]);
    await forgetQuestions('forgotten-images');
    expect(imageRowKeys()).toEqual([]);
  });

  it('removes orphaned image rows the metadata no longer names when the chat is forgotten', async () => {
    stored.set(
      'chat-kept-question-images:forgotten-orphans:orphan-ref',
      JSON.stringify({ media: image.media, data: image.data })
    );
    await replaceKept('forgotten-orphans', [entry('a')]);
    await replaceKept('other-chat', [entry('b')]);
    expect(imageRowKeys()).toHaveLength(3);

    await forgetQuestions('forgotten-orphans');

    expect(imageRowKeys()).toEqual([
      expect.stringContaining('chat-kept-question-images:other-chat:'),
    ]);
  });

  it('forgets image rows with one prefix delete and no per-key image work', async () => {
    stored.set(
      'chat-kept-question-images:forgotten-batch:orphan-ref',
      JSON.stringify({ media: image.media, data: image.data })
    );
    await replaceKept('forgotten-batch', [entry('a')]);
    await replaceKept('forgotten-batch-extra', [entry('b')]);
    kvReads.getItem = 0;
    kvWrites.imageRemoves = 0;
    kvWrites.keyPrefixes.length = 0;

    await forgetQuestions('forgotten-batch');

    expect(kvReads.getItem).toBe(0);
    expect(kvWrites.imageRemoves).toBe(0);
    expect(kvWrites.keyPrefixes).toEqual(['chat-kept-question-images:forgotten-batch:']);
    expect(imageRowKeys()).toEqual([
      expect.stringContaining('chat-kept-question-images:forgotten-batch-extra:'),
    ]);
  });

  it('removes image rows when the last kept entry is cleared', async () => {
    await replaceKept('cleared-images', [entry('a')]);
    expect(imageRowKeys()).toHaveLength(1);

    await replaceKept('cleared-images', []);

    expect(await keptIn('cleared-images')).toEqual([]);
    expect(imageRowKeys()).toEqual([]);
  });

  it('moves image rows to the destination session and removes the source rows', async () => {
    await replaceKept('moving-from', [entry('a')]);
    expect(imageRowKeys()).toEqual([
      expect.stringContaining('chat-kept-question-images:moving-from:'),
    ]);

    await moveQuestions('moving-from', 'moving-to');

    expect(imageRowKeys()).toEqual([
      expect.stringContaining('chat-kept-question-images:moving-to:'),
    ]);
    expect(stored.has('chat-kept-questions:moving-from')).toBe(false);
    const moved = await keptIn('moving-to');
    expect(moved.map(one => one.id)).toEqual(['a']);
    expect(moved[0]?.images).toEqual([image]);
  });

  it('reads legacy inline images and omits missing or unreadable referenced rows', async () => {
    stored.set(
      'chat-kept-questions:legacy-images',
      JSON.stringify([{ ...entry('a'), text: 'legacy' }])
    );
    const legacy = await keptIn('legacy-images');
    expect(legacy[0]?.images).toEqual([image]);

    await replaceKept('broken-images', [entry('a')]);
    const metadata = JSON.parse(stored.get('chat-kept-questions:broken-images') ?? '[]') as {
      images?: { ref?: string }[];
    }[];
    const ref = metadata[0]?.images?.[0]?.ref ?? '';
    expect(ref).not.toBe('');
    const rowKey = `chat-kept-question-images:broken-images:${ref}`;
    stored.delete(rowKey);
    const missing = await keptIn('broken-images');
    expect(missing[0]?.images).toEqual([]);

    stored.set(rowKey, '{not json');
    const corrupt = await keptIn('broken-images');
    expect(corrupt[0]?.images).toEqual([]);
  });

  it('names a chat from the kept metadata without reading image rows', async () => {
    await replaceKept('named-images', [entry('a')]);
    kvReads.scopes.length = 0;

    expect(await titledByAsked([row('named-images', '')])).toEqual([
      row('named-images', 'what is in this picture'),
    ]);
    expect(kvReads.scopes).not.toContain('chat-kept-question-images');
  });
});
