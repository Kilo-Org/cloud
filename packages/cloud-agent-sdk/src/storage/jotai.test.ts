import { atom, createStore } from 'jotai';
import { createJotaiStorage } from './jotai';
import type { Part } from '@kilocode/app-shared/opencode';
import type { MessageInfo } from '../types';

function makeMsg(id: string, role: 'user' | 'assistant' = 'user'): MessageInfo {
  return {
    id,
    sessionID: 'ses-1',
    role,
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'a', modelID: 'b' },
  } as MessageInfo;
}

function makePart(id: string, messageId: string, text = ''): Part {
  return { id, sessionID: 'ses-1', messageID: messageId, type: 'text', text } as Part;
}

function makeToolPart(
  id: string,
  status: 'running' | 'completed',
  time: { start: number; end?: number },
  messageID = 'msg-1'
): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID,
    type: 'tool',
    callID: `call-${id}`,
    tool: 'task',
    state:
      status === 'running'
        ? { status, input: {}, raw: '', time }
        : { status, input: {}, raw: '', output: 'done', title: 'task', metadata: {}, time },
  } as unknown as Part;
}

describe('createJotaiStorage', () => {
  let store: ReturnType<typeof createStore>;
  let s: ReturnType<typeof createJotaiStorage>;

  beforeEach(() => {
    store = createStore();
    s = createJotaiStorage(store);
  });

  describe('upsertMessage', () => {
    test('new message is added to messageIds', () => {
      s.upsertMessage(makeMsg('msg-1'));
      expect(s.getMessageIds()).toEqual(['msg-1']);
    });

    test('existing message updates without changing messageIds', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertMessage(makeMsg('msg-1', 'assistant'));
      expect(s.getMessageIds()).toEqual(['msg-1']);
      expect(s.getMessageInfo('msg-1')?.role).toBe('assistant');
    });

    test('structurally identical message update publishes nothing', () => {
      s.upsertMessage(makeMsg('msg-1'));
      const messages = store.get(s.atoms.messages);
      const revision = store.get(s.atoms.messagesRevision);
      const messageCb = jest.fn();
      const idsCb = jest.fn();
      s.subscribe('message:msg-1', messageCb);
      s.subscribe('messageIds', idsCb);

      s.upsertMessage(makeMsg('msg-1'));

      expect(store.get(s.atoms.messages)).toBe(messages);
      expect(store.get(s.atoms.messagesRevision)).toBe(revision);
      expect(messageCb).not.toHaveBeenCalled();
      expect(idsCb).not.toHaveBeenCalled();
    });

    test('messages are sorted by ID', () => {
      s.upsertMessage(makeMsg('c'));
      s.upsertMessage(makeMsg('a'));
      s.upsertMessage(makeMsg('b'));
      expect(s.getMessageIds()).toEqual(['a', 'b', 'c']);
    });

    test('getMessageIds does not expose mutable internal state', () => {
      s.upsertMessage(makeMsg('a'));
      s.upsertMessage(makeMsg('b'));

      const ids = s.getMessageIds();
      ids.push('z');

      expect(s.getMessageIds()).toEqual(['a', 'b']);
    });
  });

  describe('getMessageInfo', () => {
    test('returns info for existing message', () => {
      const msg = makeMsg('msg-1');
      s.upsertMessage(msg);
      expect(s.getMessageInfo('msg-1')).toBe(msg);
    });

    test('returns undefined for non-existent message', () => {
      expect(s.getMessageInfo('nope')).toBeUndefined();
    });
  });

  describe('upsertPart', () => {
    test('new part is added', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));
      expect(s.getParts('msg-1')).toHaveLength(1);
      expect(s.getParts('msg-1')[0].id).toBe('p-1');
    });

    test('existing part is replaced', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'old'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'new'));
      const parts = s.getParts('msg-1');
      expect(parts).toHaveLength(1);
      expect((parts[0] as Part & { text: string }).text).toBe('new');
    });

    test('parts are sorted by ID', () => {
      s.upsertPart('msg-1', makePart('c', 'msg-1'));
      s.upsertPart('msg-1', makePart('a', 'msg-1'));
      s.upsertPart('msg-1', makePart('b', 'msg-1'));
      const ids = s.getParts('msg-1').map(p => p.id);
      expect(ids).toEqual(['a', 'b', 'c']);
    });

    test('drops stale synthetic optimistic text part when real text part arrives', () => {
      const syntheticPart = { ...makePart('msg-1-text', 'msg-1', 'hello'), synthetic: true };
      s.upsertPart('msg-1', syntheticPart);
      s.upsertPart('msg-1', makePart('prt-real', 'msg-1', 'hello'));

      const parts = s.getParts('msg-1');
      expect(parts).toHaveLength(1);
      expect(parts[0]).toEqual(expect.objectContaining({ id: 'prt-real', text: 'hello' }));
    });

    test('structurally identical part update publishes nothing', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));
      const before = s.getParts('msg-1');
      const revision = store.get(s.atoms.partsRevision);
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);

      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      expect(store.get(s.atoms.partsRevision)).toBe(revision);
      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);
    });

    test('forgets ordering evidence under the message bucket when the part is deleted', () => {
      // The bucket and the part's own label disagree. The backend records the
      // ordering evidence under the bucket, so deleting the part from that
      // bucket takes the evidence with it. Keyed by the label instead, the
      // delete would miss it and the orphan would hold back this terminal.
      s.upsertPart('msg-A', makeToolPart('p-1', 'running', { start: 1 }, 'msg-B'), 200);
      s.deletePart('msg-A', 'p-1');
      // A replay re-delivers the run with no event time, which records no new
      // evidence.
      s.upsertPart('msg-A', makeToolPart('p-1', 'running', { start: 1 }, 'msg-B'));
      // The terminal postdates the run's start, so it applies: the deleted
      // part's event time of 200 must no longer make it look stale.
      s.upsertPart('msg-A', makeToolPart('p-1', 'completed', { start: 1, end: 150 }, 'msg-B'), 150);

      const parts = s.getParts('msg-A');
      const part = parts.find(p => p.id === 'p-1');
      expect(part?.type === 'tool' ? part.state.status : undefined).toBe('completed');
    });

    test('a rejected stale lifecycle update writes and publishes nothing', () => {
      s.upsertPart('msg-1', makeToolPart('p-1', 'running', { start: 2000 }), 200);
      const before = s.getParts('msg-1');
      const rev = store.get(s.atoms.partsRevision);
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);

      // A terminal whose event time predates the stored running update is
      // dropped, so the revision, the parts channel and the cached snapshot
      // must all stay untouched.
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1000, end: 1500 }), 150);

      expect(store.get(s.atoms.partsRevision)).toBe(rev);
      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);

      // Control: an accepted update still publishes exactly once.
      s.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 300 }), 300);
      expect(store.get(s.atoms.partsRevision)).toBe(rev + 1);
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('a bounded preview of a stored tool publishes nothing', () => {
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1, end: 2 }), 200);
      const before = s.getParts('msg-1');
      const rev = store.get(s.atoms.partsRevision);
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);

      // The same settled call, carrying only a bounded preview marker. Its
      // event time postdates the stored one, so only the preview guard can
      // reject it, and a rejection must stay invisible to readers.
      const preview = {
        ...makeToolPart('p-1', 'completed', { start: 1, end: 2 }),
        cloudDetail: {
          version: 1,
          revision: 1,
          omitted: ['state.output'],
          omittedCount: 1,
          omittedBytes: 64,
        },
      } as unknown as Part;
      s.upsertPart('msg-1', preview, 300);

      expect(store.get(s.atoms.partsRevision)).toBe(rev);
      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);
      expect(Reflect.get(s.getPart('msg-1', 'p-1') ?? {}, 'cloudDetail')).toBeUndefined();

      // Control: an accepted update still publishes exactly once.
      s.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 300 }), 300);
      expect(store.get(s.atoms.partsRevision)).toBe(rev + 1);
      expect(cb).toHaveBeenCalledTimes(1);
    });
  });

  describe('applyPartDelta', () => {
    test('appends delta to text', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hel'));
      s.applyPartDelta('msg-1', 'p-1', 'text', 'lo');
      const parts = s.getParts('msg-1');
      expect(parts[0]).toEqual(expect.objectContaining({ text: 'hello' }));
    });

    test('creates part if part does not exist for message', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      s.applyPartDelta('msg-1', 'new-part', 'text', 'delta');
      expect(s.getParts('msg-1')).toHaveLength(2);
      expect(s.getParts('msg-1').find(p => p.id === 'new-part')).toEqual(
        expect.objectContaining({ text: 'delta' })
      );
    });

    test('creates part if message has no parts yet', () => {
      s.applyPartDelta('no-msg', 'p-1', 'text', 'delta');
      expect(s.getParts('no-msg')).toHaveLength(1);
      expect(s.getParts('no-msg')[0]).toEqual(
        expect.objectContaining({ id: 'p-1', text: 'delta' })
      );
    });

    test('ignores unsupported delta fields', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      s.applyPartDelta('msg-1', 'p-1', 'unsupportedField', 'x');

      expect(s.getParts('msg-1')[0]).toEqual(expect.objectContaining({ id: 'p-1', text: 'hello' }));
      expect(s.getParts('msg-1')[0]).not.toHaveProperty('unsupportedField');
    });

    test('does not allow applyPartDelta to mutate structural identifiers', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      s.applyPartDelta('msg-1', 'p-1', 'id', '-mutated');

      expect(s.getParts('msg-1')[0]).toEqual(
        expect.objectContaining({ id: 'p-1', messageID: 'msg-1' })
      );
    });
  });

  describe('deletePart', () => {
    test('removes the part', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      s.upsertPart('msg-1', makePart('p-2', 'msg-1'));
      s.deletePart('msg-1', 'p-1');
      const ids = s.getParts('msg-1').map(p => p.id);
      expect(ids).toEqual(['p-2']);
    });

    test('no-op if part does not exist', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      s.deletePart('msg-1', 'missing');
      expect(s.getParts('msg-1')).toHaveLength(1);
    });
  });

  describe('deleteMessage', () => {
    test('removes parts a delta created before the message row', () => {
      const partsCb = jest.fn();
      const messageCb = jest.fn();
      const idsCb = jest.fn();
      s.subscribe('parts:msg-1', partsCb);
      s.subscribe('message:msg-1', messageCb);
      s.subscribe('messageIds', idsCb);

      s.applyPartDelta('msg-1', 'p-1', 'text', 'hello');

      s.deleteMessage('msg-1');

      expect(s.getParts('msg-1')).toEqual([]);
      expect(s.getMessageIds()).toEqual([]);
      expect(partsCb).toHaveBeenCalled();
      expect(messageCb).not.toHaveBeenCalled();
      expect(idsCb).not.toHaveBeenCalled();
    });

    test('removes parts that arrived before a later message row', () => {
      s.applyPartDelta('msg-1', 'p-1', 'text', 'hello');
      s.upsertMessage(makeMsg('msg-1'));

      s.deleteMessage('msg-1');

      expect(s.getParts('msg-1')).toEqual([]);
      expect(s.getMessageIds()).toEqual([]);
      expect(s.getMessageInfo('msg-1')).toBeUndefined();
    });

    test('keeps the parts of another id', () => {
      s.upsertPart('msg-2', makePart('p-2', 'msg-2', 'kept'));
      s.applyPartDelta('msg-1', 'p-1', 'text', 'hello');

      s.deleteMessage('msg-1');

      expect(s.getParts('msg-2').map(p => p.id)).toEqual(['p-2']);
    });
  });

  describe('getParts', () => {
    test('returns empty array for unknown messageId', () => {
      expect(s.getParts('unknown')).toEqual([]);
    });

    test('returns stable reference for unchanged parts', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const first = s.getParts('msg-1');
      const second = s.getParts('msg-1');
      expect(first).toBe(second);
    });

    test('returns new reference after mutation', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const first = s.getParts('msg-1');
      s.upsertPart('msg-1', makePart('p-2', 'msg-1'));
      const second = s.getParts('msg-1');
      expect(first).not.toBe(second);
    });

    test('mutating returned part objects does not mutate storage state', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      const returnedParts = s.getParts('msg-1');
      (returnedParts[0] as Part & { text: string }).text = 'mutated';

      expect(s.getParts('msg-1')[0]).toEqual(expect.objectContaining({ text: 'hello' }));
    });

    test('rebuild after a delta reuses the views of unchanged parts', () => {
      s.upsertPart('msg-1', makePart('a', 'msg-1', 'one'));
      s.upsertPart('msg-1', makePart('b', 'msg-1', 'two'));
      s.upsertPart('msg-1', makePart('c', 'msg-1', 'three'));

      const before = s.getParts('msg-1');
      s.applyPartDelta('msg-1', 'b', 'text', '!');
      const after = s.getParts('msg-1');

      expect(after[0]).toBe(before[0]);
      expect(after[2]).toBe(before[2]);
      expect(after[1]).not.toBe(before[1]);
      expect(after[1]).toEqual(expect.objectContaining({ id: 'b', text: 'two!' }));
    });

    test('caches views per message', () => {
      s.upsertPart('msg-1', makePart('a', 'msg-1', 'one'));
      s.upsertPart('msg-1', makePart('b', 'msg-1', 'two'));
      s.upsertPart('msg-2', makePart('a', 'msg-2', 'other'));

      const oneBefore = s.getParts('msg-1');
      const twoBefore = s.getParts('msg-2');

      s.applyPartDelta('msg-1', 'a', 'text', '!');

      const oneAfter = s.getParts('msg-1');
      const twoAfter = s.getParts('msg-2');

      expect(oneAfter[0]).not.toBe(oneBefore[0]);
      expect(oneAfter[1]).toBe(oneBefore[1]);
      expect(twoAfter[0]).toBe(twoBefore[0]);
      expect(twoAfter[0]).toEqual(expect.objectContaining({ id: 'a', text: 'other' }));
    });
  });

  describe('subscribe', () => {
    test('messageIds subscription fires on new message insert', () => {
      const cb = jest.fn();
      s.subscribe('messageIds', cb);
      s.upsertMessage(makeMsg('msg-1'));
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('message:{id} subscription fires on new message insert', () => {
      const cb = jest.fn();
      s.subscribe('message:msg-1', cb);
      s.upsertMessage(makeMsg('msg-1'));
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('messageIds subscription does NOT fire on message update', () => {
      s.upsertMessage(makeMsg('msg-1'));
      const cb = jest.fn();
      s.subscribe('messageIds', cb);
      s.upsertMessage(makeMsg('msg-1', 'assistant'));
      expect(cb).not.toHaveBeenCalled();
    });

    test('message:{id} subscription fires on message update', () => {
      s.upsertMessage(makeMsg('msg-1'));
      const cb = jest.fn();
      s.subscribe('message:msg-1', cb);
      s.upsertMessage(makeMsg('msg-1', 'assistant'));
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('parts:{messageId} subscription fires on part upsert', () => {
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('parts:{messageId} subscription fires on applyPartDelta', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hi'));
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);
      s.applyPartDelta('msg-1', 'p-1', 'text', '!');
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('parts:{messageId} subscription fires on deletePart', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);
      s.deletePart('msg-1', 'p-1');
      expect(cb).toHaveBeenCalledTimes(1);
    });

    test('unsubscribe stops notifications', () => {
      const cb = jest.fn();
      const unsub = s.subscribe('messageIds', cb);
      unsub();
      s.upsertMessage(makeMsg('msg-1'));
      expect(cb).not.toHaveBeenCalled();
    });

    test('subscription for one message does not fire for another', () => {
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);
      s.upsertPart('msg-2', makePart('p-1', 'msg-2'));
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('delta coalescing', () => {
    test('three deltas produce one publication after one flush', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });

      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));

      const revCb = jest.fn();
      store.sub(coalesced.atoms.partsRevision, revCb);
      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'b');
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'c');

      // State write is immediate; publication is deferred.
      expect((coalesced.getParts('msg-1')[0] as Part & { text: string }).text).toBe('abc');
      expect(revCb).not.toHaveBeenCalled();
      expect(partsCb).not.toHaveBeenCalled();
      expect(flush).not.toBeNull();

      flush!();

      expect(revCb).toHaveBeenCalledTimes(1);
      expect(partsCb).toHaveBeenCalledTimes(1);
    });

    test('applyPartDelta then upsertPart coalesces into one publication', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Defer the flush so the pending delta is still unflushed when
          // `upsertPart` runs.
        },
      });

      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));

      const snapshots: string[] = [];
      coalesced.subscribe('parts:msg-1', () => {
        snapshots.push(
          coalesced
            .getParts('msg-1')
            .map(p => (p as Part & { text?: string }).text ?? '')
            .join(',')
        );
      });
      const revCb = jest.fn();
      store.sub(coalesced.atoms.partsRevision, revCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.upsertPart('msg-1', makePart('p-2', 'msg-1', 'second'));

      // One publication carries both the drained delta and the structural
      // change: p-1 = 'a', p-2 = 'second'.
      expect(snapshots).toEqual(['a,second']);
      expect(revCb).toHaveBeenCalledTimes(1);
    });

    test('getParts returns new parts after a delta write even with a pending flush', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Defer the flush so the delta stays unflushed.
        },
      });

      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hel'));
      // Cache a snapshot for msg-1.
      expect((coalesced.getParts('msg-1')[0] as Part & { text: string }).text).toBe('hel');

      // Delta write with a pending (deferred) flush.
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'lo');

      // getParts must rebuild from the freshly written parts, not the stale
      // cached snapshot, even though the flush has not run yet.
      expect((coalesced.getParts('msg-1')[0] as Part & { text: string }).text).toBe('hello');
    });

    test('getParts draining a delta before a no-op delta still publishes on flush', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });

      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      coalesced.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 1 }));

      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      // Direct reader drains the buffered text delta before the scheduled flush.
      expect((coalesced.getParts('msg-1')[0] as Part & { text: string }).text).toBe('a');
      // A no-op delta (targeting a non-text tool part) arrives before the flush.
      coalesced.applyPartDelta('msg-1', 'p-2', 'text', 'ignored');

      const revisionBefore = store.get(coalesced.atoms.partsRevision);
      flush!();

      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revisionBefore + 1);
    });

    test('no-op deltas do not bump the parts revision or notify subscribers', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });

      coalesced.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 1 }));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);

      coalesced.applyPartDelta('msg-1', 'p-2', 'text', 'ignored');
      flush!();

      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision);
      expect(partsCb).not.toHaveBeenCalled();
    });

    test('no-op delta leaves the cached parts snapshot reference stable', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Keep the delta buffered until an explicit flush.
        },
      });

      coalesced.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 1 }));
      const before = coalesced.getParts('msg-1');

      coalesced.applyPartDelta('msg-1', 'p-2', 'text', 'ignored');

      expect(coalesced.getParts('msg-1')).toBe(before);
    });

    test('buffers a burst of deltas without touching the stored part until the flush', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'start:'));

      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);
      const readStoredText = () =>
        (
          (store.get(coalesced.atoms.parts).get('msg-1') ?? [])[0] as
            | (Part & { text: string })
            | undefined
        )?.text ?? '';

      const tokens = Array.from({ length: 2000 }, (_, i) => `${i % 10}`);
      for (const token of tokens) {
        coalesced.applyPartDelta('msg-1', 'p-1', 'text', token);
      }

      // Every token is a buffered push: the stored part is untouched (no
      // O(n) concatenation per token) and the whole burst is published once.
      expect(readStoredText()).toBe('start:');
      expect(partsCb).not.toHaveBeenCalled();
      expect(flush).not.toBeNull();

      flush!();

      expect(readStoredText()).toBe(`start:${tokens.join('')}`);
      expect(partsCb).toHaveBeenCalledTimes(1);
    });

    test('seeds a new part from buffered deltas at flush, not per token', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });

      coalesced.applyPartDelta('msg-2', 'new-part', 'text', 'he');
      coalesced.applyPartDelta('msg-2', 'new-part', 'text', 'llo');

      expect(store.get(coalesced.atoms.parts).has('msg-2')).toBe(false);

      flush!();

      const parts = coalesced.getParts('msg-2');
      expect(parts).toHaveLength(1);
      expect((parts[0] as Part & { text: string }).text).toBe('hello');
    });

    test('getPart and presence checks do not drain or mutate stored parts before flush', () => {
      let flush: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          flush = cb;
        },
      });
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'start:'));

      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);
      const revisionBefore = store.get(coalesced.atoms.partsRevision);
      const storedText = () =>
        (
          (store.get(coalesced.atoms.parts).get('msg-1') ?? [])[0] as
            | (Part & { text: string })
            | undefined
        )?.text ?? '';

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      const firstView = coalesced.getPart('msg-1', 'p-1');
      const pendingView = coalesced.getPart('msg-1', 'p-1');
      const viewText = (view: ReturnType<typeof coalesced.getPart>) =>
        (view as (Part & { text: string }) | undefined)?.text;
      expect(viewText(firstView)).toBe('start:a');
      expect(coalesced.hasPart('msg-1', 'p-1')).toBe(true);
      expect(coalesced.getPartIds('msg-1')).toEqual(['p-1']);

      // The read observed the buffered delta without materializing it.
      expect(storedText()).toBe('start:');
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revisionBefore);
      expect(partsCb).not.toHaveBeenCalled();

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'b');
      // A view sees the deltas accepted up to the call that created it,
      // even when its text was not read until after a later delta.
      expect(viewText(firstView)).toBe('start:a');
      expect(viewText(pendingView)).toBe('start:a');
      const secondView = coalesced.getPart('msg-1', 'p-1');
      expect(viewText(secondView)).toBe('start:ab');
      expect(storedText()).toBe('start:');

      flush!();
      expect(storedText()).toBe('start:ab');
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revisionBefore + 1);
      expect(partsCb).toHaveBeenCalledTimes(1);
    });

    test('hasPart, getPart, and getPartIds see pending-only parts without draining', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Keep the deltas buffered until an explicit structural flush.
        },
      });
      coalesced.upsertPart('msg-1', makePart('p-2', 'msg-1', 'two'));
      coalesced.applyPartDelta('msg-1', 'p-3', 'text', 'three');
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'one');

      expect(coalesced.hasPart('msg-1', 'p-1')).toBe(true);
      expect(coalesced.hasPart('msg-1', 'p-2')).toBe(true);
      expect(coalesced.hasPart('msg-1', 'missing')).toBe(false);
      expect(coalesced.getPartIds('msg-1')).toEqual(['p-1', 'p-2', 'p-3']);

      const seeded = coalesced.getPart('msg-1', 'p-1');
      const pendingOnlyView = coalesced.getPart('msg-1', 'p-3');
      coalesced.applyPartDelta('msg-1', 'p-3', 'text', '!');
      expect(seeded?.id).toBe('p-1');
      expect((seeded as (Part & { text: string }) | undefined)?.text).toBe('one');
      expect((pendingOnlyView as (Part & { text: string }) | undefined)?.text).toBe('three');
      expect(
        (coalesced.getPart('msg-1', 'p-3') as (Part & { text: string }) | undefined)?.text
      ).toBe('three!');
      expect(coalesced.getPart('msg-1', 'missing')).toBeUndefined();

      // None of those reads created a stored entry for the pending-only parts.
      expect(
        store
          .get(coalesced.atoms.parts)
          .get('msg-1')
          ?.map(p => p.id)
      ).toEqual(['p-2']);
    });

    test('getPart does not concatenate buffered deltas until text is read', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Keep the deltas buffered until an explicit structural flush.
        },
      });
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'start:'));

      const existingToString = jest.fn(() => 'a');
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', {
        toString: existingToString,
      } as unknown as string);
      const existingView = coalesced.getPart('msg-1', 'p-1');
      expect(existingView?.id).toBe('p-1');
      expect(existingToString).not.toHaveBeenCalled();
      expect((existingView as (Part & { text: string }) | undefined)?.text).toBe('start:a');
      expect(existingToString).toHaveBeenCalledTimes(1);
      expect((existingView as (Part & { text: string }) | undefined)?.text).toBe('start:a');
      expect(existingToString).toHaveBeenCalledTimes(1);

      const newPartToString = jest.fn(() => 'b');
      coalesced.applyPartDelta('msg-1', 'p-2', 'text', {
        toString: newPartToString,
      } as unknown as string);
      const pendingView = coalesced.getPart('msg-1', 'p-2');
      expect(pendingView?.id).toBe('p-2');
      expect(newPartToString).not.toHaveBeenCalled();
      expect((pendingView as (Part & { text: string }) | undefined)?.text).toBe('b');
      expect(newPartToString).toHaveBeenCalledTimes(1);
    });

    test('getPart returns stored parts without chunks and ignores deltas on non-text parts', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Keep deltas buffered until an explicit structural flush.
        },
      });
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'stored'));
      coalesced.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 1 }));

      const storedView = coalesced.getPart('msg-1', 'p-1');
      expect(storedView?.id).toBe('p-1');
      expect((storedView as (Part & { text: string }) | undefined)?.text).toBe('stored');

      coalesced.applyPartDelta('msg-1', 'p-2', 'text', 'ignored');
      const toolView = coalesced.getPart('msg-1', 'p-2');
      expect(toolView?.id).toBe('p-2');
      expect((toolView as (Part & { text?: string }) | undefined)?.text).toBeUndefined();
    });

    test('getPart materializes buffered deltas on frozen parts and through property descriptors', () => {
      const coalesced = createJotaiStorage(store, {
        schedule: () => {
          // Keep deltas buffered until an explicit structural flush.
        },
      });
      const frozen = Object.freeze(makePart('p-1', 'msg-1', 'start:'));
      coalesced.upsertPart('msg-1', frozen);
      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.applyPartDelta('msg-1', 'p-2', 'text', 'pending');

      const frozenView = coalesced.getPart('msg-1', 'p-1');
      expect((frozenView as (Part & { text: string }) | undefined)?.text).toBe('start:a');
      expect(Object.getOwnPropertyDescriptor(frozenView ?? {}, 'text')?.value).toBe('start:a');
      expect((frozen as Part & { text: string }).text).toBe('start:');

      const pendingView = coalesced.getPart('msg-1', 'p-2');
      expect(Object.getOwnPropertyDescriptor(pendingView ?? {}, 'text')?.value).toBe('pending');
      expect((pendingView as (Part & { text: string }) | undefined)?.text).toBe('pending');
    });
  });

  describe('clear', () => {
    test('resets all state', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));

      s.clear();

      expect(s.getMessageIds()).toEqual([]);
      expect(s.getMessageInfo('msg-1')).toBeUndefined();
      expect(s.getParts('msg-1')).toEqual([]);
    });

    test('fires messageIds subscriber', () => {
      const msgCb = jest.fn();
      s.subscribe('messageIds', msgCb);

      s.clear();

      expect(msgCb).toHaveBeenCalledTimes(1);
    });

    test('notifies granular subscribers for existing message and parts keys', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));

      const messageCb = jest.fn();
      const partsCb = jest.fn();
      s.subscribe('message:msg-1', messageCb);
      s.subscribe('parts:msg-1', partsCb);

      s.clear();

      expect(messageCb).toHaveBeenCalledTimes(1);
      expect(partsCb).toHaveBeenCalledTimes(1);
    });
  });

  describe('atom reactivity', () => {
    test('messageIds atom updates on new message', () => {
      expect(store.get(s.atoms.messageIds)).toEqual([]);
      s.upsertMessage(makeMsg('msg-1'));
      expect(store.get(s.atoms.messageIds)).toEqual(['msg-1']);
    });

    test('messages atom updates on upsert', () => {
      s.upsertMessage(makeMsg('msg-1'));
      const messages = store.get(s.atoms.messages);
      expect(messages.get('msg-1')).toBeDefined();
      expect(messages.get('msg-1')?.role).toBe('user');
    });

    test('parts atom updates on upsertPart', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));
      const parts = store.get(s.atoms.parts);
      expect(parts.get('msg-1')).toHaveLength(1);
    });

    test('store.sub fires on atom change', () => {
      const cb = jest.fn();
      store.sub(s.atoms.messageIds, cb);
      s.upsertMessage(makeMsg('msg-1'));
      expect(cb).toHaveBeenCalled();
    });

    test('messagesRevision notifies and the messages map shows the upserted row', () => {
      const cb = jest.fn();
      store.sub(s.atoms.messagesRevision, cb);
      s.upsertMessage(makeMsg('msg-1'));
      expect(cb).toHaveBeenCalled();
      expect(store.get(s.atoms.messages).get('msg-1')?.role).toBe('user');
    });

    test('messages atom keeps one Map reference and bumps messagesRevision', () => {
      s.upsertMessage(makeMsg('msg-1'));
      const first = store.get(s.atoms.messages);
      const firstRev = store.get(s.atoms.messagesRevision);
      s.upsertMessage(makeMsg('msg-2'));
      const second = store.get(s.atoms.messages);
      const secondRev = store.get(s.atoms.messagesRevision);
      expect(first).toBe(second);
      expect(secondRev).toBe(firstRev + 1);
    });

    test('a subscriber sees an existing row replaced in place', () => {
      s.upsertMessage(makeMsg('msg-1', 'user'));
      const seen: Array<'user' | 'assistant'> = [];
      const unsub = store.sub(s.atoms.messagesRevision, () => {
        const info = store.get(s.atoms.messages).get('msg-1');
        if (info) seen.push(info.role);
      });
      s.upsertMessage(makeMsg('msg-1', 'assistant'));
      unsub();
      expect(seen).toContain('assistant');
      expect(store.get(s.atoms.messages).get('msg-1')?.role).toBe('assistant');
      expect(store.get(s.atoms.messageIds)).toEqual(['msg-1']);
    });

    test('parts atom keeps one Map reference and bumps partsRevision', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const first = store.get(s.atoms.parts);
      const firstRev = store.get(s.atoms.partsRevision);
      s.upsertPart('msg-1', makePart('p-2', 'msg-1'));
      const second = store.get(s.atoms.parts);
      const secondRev = store.get(s.atoms.partsRevision);
      expect(first).toBe(second);
      expect(secondRev).toBe(firstRev + 1);
    });

    test('clear resets all atoms', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));

      s.clear();

      expect(store.get(s.atoms.messageIds)).toEqual([]);
      expect(store.get(s.atoms.messages).size).toBe(0);
      expect(store.get(s.atoms.parts).size).toBe(0);
    });
  });

  describe('atomic commits and batching', () => {
    function countDerivedRecomputations(instance: ReturnType<typeof createJotaiStorage>) {
      let recomputations = 0;
      const derived = atom(get => {
        recomputations += 1;
        return {
          ids: get(instance.atoms.messageIds),
          messagesRevision: get(instance.atoms.messagesRevision),
          partsRevision: get(instance.atoms.partsRevision),
        };
      });
      const unsubscribe = store.sub(derived, () => {});
      store.get(derived);
      return {
        reset() {
          recomputations = 0;
        },
        read() {
          store.get(derived);
        },
        count() {
          return recomputations;
        },
        unsubscribe,
      };
    }

    test('a new message commits ids and revision in one derived recomputation', () => {
      const counter = countDerivedRecomputations(s);
      counter.reset();

      s.upsertMessage(makeMsg('msg-1'));

      counter.read();
      expect(counter.count()).toBe(1);
      expect(store.get(s.atoms.messageIds)).toEqual(['msg-1']);
      counter.unsubscribe();
    });

    test('deleteMessage commits row, ids and parts in one derived recomputation', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const counter = countDerivedRecomputations(s);
      counter.reset();

      s.deleteMessage('msg-1');

      counter.read();
      expect(counter.count()).toBe(1);
      expect(s.getMessageIds()).toEqual([]);
      expect(s.getParts('msg-1')).toEqual([]);
      counter.unsubscribe();
    });

    test('clear commits every touched atom in one derived recomputation', () => {
      s.upsertMessage(makeMsg('msg-1'));
      s.upsertPart('msg-1', makePart('p-1', 'msg-1'));
      const counter = countDerivedRecomputations(s);
      counter.reset();

      s.clear();

      counter.read();
      expect(counter.count()).toBe(1);
      counter.unsubscribe();
    });

    test('batch defers commits and notifications, rebuilds ids once, and stays readable', () => {
      const counter = countDerivedRecomputations(s);
      const idsCb = jest.fn();
      const messageCb = jest.fn();
      const partsCb = jest.fn();
      s.subscribe('messageIds', idsCb);
      s.subscribe('message:msg-00', messageCb);
      s.subscribe('parts:msg-00', partsCb);
      counter.reset();

      const result = s.batch(() => {
        for (let i = 0; i < 20; i++) {
          s.upsertMessage(makeMsg(`msg-${String(i).padStart(2, '0')}`));
        }
        s.upsertPart('msg-00', makePart('p-1', 'msg-00', 'x'));

        expect(s.getMessageIds()).toHaveLength(20);
        expect(s.getMessageIds()[0]).toBe('msg-00');
        expect(s.getParts('msg-00')).toHaveLength(1);
        expect(counter.count()).toBe(0);
        expect(idsCb).not.toHaveBeenCalled();
        expect(messageCb).not.toHaveBeenCalled();
        expect(partsCb).not.toHaveBeenCalled();
        return 'done';
      });

      expect(result).toBe('done');
      counter.read();
      expect(counter.count()).toBe(1);
      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).toHaveBeenCalledTimes(1);
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(s.getMessageIds()).toHaveLength(20);
      counter.unsubscribe();
    });

    test('nested batches defer until the outermost exit and a throw commits partial writes', () => {
      const counter = countDerivedRecomputations(s);
      counter.reset();

      s.batch(() => {
        s.batch(() => {
          s.upsertMessage(makeMsg('msg-a'));
        });
        expect(counter.count()).toBe(0);
      });
      counter.read();
      expect(counter.count()).toBe(1);

      const idsCb = jest.fn();
      const messageCb = jest.fn();
      s.subscribe('messageIds', idsCb);
      s.subscribe('message:msg-b', messageCb);
      const revisionBefore = store.get(s.atoms.messagesRevision);

      expect(() =>
        s.batch(() => {
          s.upsertMessage(makeMsg('msg-b'));
          throw new Error('boom');
        })
      ).toThrow('boom');

      expect(s.getMessageIds()).toEqual(['msg-a', 'msg-b']);
      expect(store.get(s.atoms.messageIds)).toEqual(['msg-a', 'msg-b']);
      expect(store.get(s.atoms.messagesRevision)).toBe(revisionBefore + 1);
      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).toHaveBeenCalledTimes(1);
      // The failed batch reset its depth, so the next batch still defers.
      counter.reset();
      s.batch(() => {
        s.upsertMessage(makeMsg('msg-c'));
        expect(counter.count()).toBe(0);
      });
      counter.read();
      expect(counter.count()).toBe(1);
      expect(s.getMessageIds()).toEqual(['msg-a', 'msg-b', 'msg-c']);
      counter.unsubscribe();
    });

    test('a same-batch insert then delete leaves ids unchanged', () => {
      s.upsertMessage(makeMsg('keep'));
      s.batch(() => {
        s.upsertMessage(makeMsg('tmp'));
        s.deleteMessage('tmp');
      });
      expect(s.getMessageIds()).toEqual(['keep']);
    });

    test('a throwing subscriber does not drop queued notifications or mask the batch error', () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const calls: string[] = [];
        const idsCb = jest.fn();
        const partsCb = jest.fn();
        s.subscribe('message:msg-1', () => {
          calls.push('throwing');
          throw new Error('subscriber failed');
        });
        s.subscribe('message:msg-1', () => {
          calls.push('survivor');
        });
        s.subscribe('parts:msg-1', partsCb);
        s.subscribe('messageIds', idsCb);

        expect(() =>
          s.batch(() => {
            s.upsertMessage(makeMsg('msg-1'));
            s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hi'));
            throw new Error('batch failed');
          })
        ).toThrow('batch failed');

        expect(calls).toEqual(['throwing', 'survivor']);
        expect(partsCb).toHaveBeenCalledTimes(1);
        expect(idsCb).toHaveBeenCalledTimes(1);
        expect(store.get(s.atoms.messageIds)).toEqual(['msg-1']);
        expect(store.get(s.atoms.messagesRevision)).toBe(1);
        expect(store.get(s.atoms.partsRevision)).toBe(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    function deferredJotaiStorage() {
      let scheduled: (() => void) | null = null;
      const coalesced = createJotaiStorage(store, {
        schedule: cb => {
          scheduled = cb;
        },
      });
      return {
        coalesced,
        runScheduled() {
          scheduled?.();
        },
      };
    }

    function readText(
      coalesced: ReturnType<typeof createJotaiStorage>,
      messageId: string,
      partId: string
    ): string | undefined {
      return (
        coalesced.getParts(messageId).find(p => p.id === partId) as
          | (Part & { text?: string })
          | undefined
      )?.text;
    }

    test('applyPartDelta then no-op upsertMessage still publishes the drained delta once', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertMessage(makeMsg('msg-1'));
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      const messageCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);
      coalesced.subscribe('message:msg-1', messageCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.upsertMessage(makeMsg('msg-1'));

      expect(readText(coalesced, 'msg-1', 'p-1')).toBe('a');
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).not.toHaveBeenCalled();
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('applyPartDelta then no-op upsertPart still publishes the drained delta once', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'a'));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'b');
      // Draining turns the stored part into 'ab', so this update is a no-op.
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', 'ab'));

      expect(readText(coalesced, 'msg-1', 'p-1')).toBe('ab');
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('applyPartDelta then deletePart publishes one final notification', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      coalesced.upsertPart('msg-1', makePart('p-2', 'msg-1', 'keep'));
      const revision = store.get(coalesced.atoms.partsRevision);
      const snapshots: string[][] = [];
      coalesced.subscribe('parts:msg-1', () => {
        snapshots.push(coalesced.getParts('msg-1').map(p => p.id));
      });

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.deletePart('msg-1', 'p-1');

      expect(snapshots).toEqual([['p-2']]);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('applyPartDelta then deleteMessage publishes one final notification', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertMessage(makeMsg('msg-1'));
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      const messageCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);
      coalesced.subscribe('message:msg-1', messageCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.deleteMessage('msg-1');

      expect(coalesced.getParts('msg-1')).toEqual([]);
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('applyPartDelta then clear publishes one final notification', () => {
      const { coalesced, runScheduled } = deferredJotaiStorage();
      coalesced.upsertMessage(makeMsg('msg-1'));
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      const idsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);
      coalesced.subscribe('messageIds', idsCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
      coalesced.clear();

      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);

      // The already-queued frame callback is now a no-op.
      runScheduled();
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('a structural op publishes drained deltas for every message in one commit', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      coalesced.upsertPart('msg-2', makePart('p-2', 'msg-2', 'two'));
      const revision = store.get(coalesced.atoms.partsRevision);
      const firstCb = jest.fn();
      const secondCb = jest.fn();
      coalesced.subscribe('parts:msg-1', firstCb);
      coalesced.subscribe('parts:msg-2', secondCb);

      coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'one');
      coalesced.applyPartDelta('msg-2', 'p-2', 'text', '!');
      coalesced.upsertPart('msg-1', makePart('p-3', 'msg-1', 'extra'));

      expect(readText(coalesced, 'msg-1', 'p-1')).toBe('one');
      expect(readText(coalesced, 'msg-2', 'p-2')).toBe('two!');
      expect(firstCb).toHaveBeenCalledTimes(1);
      expect(secondCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });

    test('a delta and structural op inside a batch still commit once and stay readable', () => {
      const { coalesced } = deferredJotaiStorage();
      coalesced.upsertPart('msg-1', makePart('p-1', 'msg-1', ''));
      const revision = store.get(coalesced.atoms.partsRevision);
      const partsCb = jest.fn();
      coalesced.subscribe('parts:msg-1', partsCb);

      coalesced.batch(() => {
        coalesced.applyPartDelta('msg-1', 'p-1', 'text', 'a');
        coalesced.upsertPart('msg-1', makePart('p-2', 'msg-1', 'second'));
        expect(readText(coalesced, 'msg-1', 'p-1')).toBe('a');
        expect(partsCb).not.toHaveBeenCalled();
        expect(store.get(coalesced.atoms.partsRevision)).toBe(revision);
      });

      expect(readText(coalesced, 'msg-1', 'p-1')).toBe('a');
      expect(readText(coalesced, 'msg-1', 'p-2')).toBe('second');
      expect(partsCb).toHaveBeenCalledTimes(1);
      expect(store.get(coalesced.atoms.partsRevision)).toBe(revision + 1);
    });
  });
});
