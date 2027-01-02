import type { MessageInfo } from '../types';
import {
  createOrderedMessageIdsCache,
  messageOrderingChanged,
  orderMessageIds,
} from './message-order';

function message(id: string, created: number, extra: Partial<MessageInfo> = {}): MessageInfo {
  return {
    id,
    sessionID: 'ses-1',
    role: 'user',
    time: { created },
    ...extra,
  } as MessageInfo;
}

describe('messageOrderingChanged', () => {
  test('ignores metadata-only updates', () => {
    const previous = message('msg-1', 10, {
      role: 'assistant',
      parentID: 'msg-0',
      synthetic: true,
      queuedAt: 5,
    } as Partial<MessageInfo>);
    const next = {
      ...previous,
      agent: 'other-agent',
      model: { providerID: 'other', modelID: 'other' },
      cost: 99,
      error: { name: 'Error', message: 'failed' },
      time: { created: 10, completed: 42 },
    } as unknown as MessageInfo;

    expect(messageOrderingChanged(previous, next)).toBe(false);
  });

  test.each<[string, Partial<MessageInfo>]>([
    ['role', { role: 'assistant' }],
    ['creation time', { time: { created: 11 } }],
    ['parent', { parentID: 'msg-0' }],
    ['session', { sessionID: 'ses-2' }],
    ['synthetic flag', { synthetic: true }],
    ['queue time', { queuedAt: 7 }],
  ])('detects a changed %s', (_name, change) => {
    const previous = message('msg-1', 10);
    const next = { ...previous, ...change } as MessageInfo;

    expect(messageOrderingChanged(previous, next)).toBe(true);
  });
});

describe('createOrderedMessageIdsCache', () => {
  test('reuses the cached order until the revision or id list changes', () => {
    let now = 0;
    const cache = createOrderedMessageIdsCache({ now: () => now, ttlMs: 1_000 });
    const storage = {};
    const messages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
    ]);
    const ids = ['b', 'a'];

    const first = cache(storage, ids, messages, 0);
    expect(first).toEqual(['a', 'b']);

    messages.set('a', message('a', 5));
    now += 10;
    expect(cache(storage, ids, messages, 0)).toBe(first);

    const reordered = cache(storage, ids, messages, 1);
    expect(reordered).toEqual(['b', 'a']);
    expect(reordered).not.toBe(first);

    messages.set('c', message('c', 3));
    const expanded = cache(storage, ['b', 'a', 'c'], messages, 1);
    expect(expanded).toEqual(['b', 'c', 'a']);

    const partialIds = ['c', 'b', 'a'];
    const partialMessages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
      ['c', message('c', 3)],
    ]);
    expect(cache(storage, partialIds, partialMessages, 2)).toEqual(['a', 'b', 'c']);
    partialMessages.set('b', message('b', 4));
    expect(cache(storage, partialIds, partialMessages, 3)).toEqual(['a', 'c', 'b']);
  });

  test('treats the TTL boundary as expired', () => {
    let now = 0;
    const cache = createOrderedMessageIdsCache({ now: () => now, ttlMs: 100 });
    const storage = {};
    const ids = ['b', 'a'];
    const messages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
    ]);

    const first = cache(storage, ids, messages, 0);
    expect(first).toEqual(['a', 'b']);

    messages.set('a', message('a', 5));
    now = 100;
    expect(cache(storage, ids, messages, 0)).toBe(first);

    now = 101;
    expect(cache(storage, ids, messages, 0)).toEqual(['b', 'a']);
  });

  test('keeps a single entry and does not reuse another storage identity order', () => {
    const cache = createOrderedMessageIdsCache({ now: () => 0, ttlMs: 1_000 });
    const ids = ['b', 'a'];
    const firstStorage = {};
    const firstMessages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
    ]);
    const secondStorage = {};
    const secondMessages = new Map([
      ['a', message('a', 9)],
      ['b', message('b', 2)],
    ]);

    expect(cache(firstStorage, ids, firstMessages, 0)).toEqual(['a', 'b']);
    expect(cache(secondStorage, ids, secondMessages, 0)).toEqual(['b', 'a']);
    expect(cache(firstStorage, ids, firstMessages, 0)).toEqual(['a', 'b']);
    expect(cache(null, null, null, 0)).toEqual([]);
  });

  test('keeps the previous array identity when a recomputation yields the same order', () => {
    const cache = createOrderedMessageIdsCache({ now: () => 0, ttlMs: 1_000 });
    const storage = {};
    const ids = ['b', 'a'];
    const messages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
    ]);

    const first = cache(storage, ids, messages, 0);
    expect(first).toEqual(['a', 'b']);
    expect(first).not.toBe(ids);
    expect(cache(storage, ids, messages, 1)).toBe(first);
  });

  test('returns an empty order when any cache input is missing', () => {
    const createCache = () => createOrderedMessageIdsCache({ now: () => 0, ttlMs: 1_000 });
    const storage = {};
    const ids = ['a'];
    const messages = new Map([['a', message('a', 1)]]);

    expect(createCache()(null, ids, messages, 0)).toEqual([]);
    expect(createCache()(storage, null, messages, 0)).toEqual([]);
    expect(createCache()(storage, ids, null, 0)).toEqual([]);
    expect(createCache()(storage, ids, messages, 0)).toEqual(['a']);
  });

  test('bounds the default cache lifetime', () => {
    let now = 0;
    const cache = createOrderedMessageIdsCache({ now: () => now });
    const storage = {};
    const ids = ['b', 'a'];
    const messages = new Map([
      ['a', message('a', 1)],
      ['b', message('b', 2)],
    ]);

    const first = cache(storage, ids, messages, 0);
    expect(first).toEqual(['a', 'b']);

    messages.set('a', message('a', 5));
    now = 5 * 60_000;
    expect(cache(storage, ids, messages, 0)).toBe(first);

    now = 5 * 60_000 + 1;
    expect(cache(storage, ids, messages, 0)).toEqual(['b', 'a']);
  });

  test('returns the same order as orderMessageIds for stored rows', () => {
    const cache = createOrderedMessageIdsCache();
    const storage = {};
    const ids = ['reply', 'prompt', 'queued'];
    const messages = new Map([
      ['prompt', message('prompt', 100)],
      ['reply', message('reply', 90, { role: 'assistant', parentID: 'prompt' })],
      ['queued', message('queued', 150, { synthetic: true, queuedAt: 150 })],
    ]);

    expect(cache(storage, ids, messages, 0)).toEqual(orderMessageIds(ids, messages));
    expect(cache(storage, ids, messages, 0)).toEqual(['prompt', 'reply', 'queued']);
  });
});
