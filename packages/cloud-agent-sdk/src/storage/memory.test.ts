import { createMemoryStorage } from './memory';
import type { SessionStorage } from './types';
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

describe('createMemoryStorage', () => {
  let s: SessionStorage;

  beforeEach(() => {
    s = createMemoryStorage();
  });

  describe('batch', () => {
    test('defers notifications and still serves in-batch reads', () => {
      const idsCb = jest.fn();
      const messageCb = jest.fn();
      s.subscribe('messageIds', idsCb);
      s.subscribe('message:msg-1', messageCb);

      s.batch!(() => {
        s.upsertMessage(makeMsg('msg-1'));
        s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hi'));

        expect(s.getMessageIds()).toEqual(['msg-1']);
        expect(s.getParts('msg-1')).toHaveLength(1);
        expect(idsCb).not.toHaveBeenCalled();
        expect(messageCb).not.toHaveBeenCalled();
      });

      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).toHaveBeenCalledTimes(1);
    });

    test('re-entrant batches flush partial writes on throw and reset depth', () => {
      const idsCb = jest.fn();
      const messageCb = jest.fn();
      s.subscribe('messageIds', idsCb);
      s.subscribe('message:msg-b', messageCb);
      expect(() =>
        s.batch!(() => {
          s.batch!(() => {
            s.upsertMessage(makeMsg('msg-a'));
          });
          expect(idsCb).not.toHaveBeenCalled();
          s.upsertMessage(makeMsg('msg-b'));
          throw new Error('boom');
        })
      ).toThrow('boom');

      expect(s.getMessageIds()).toEqual(['msg-a', 'msg-b']);
      expect(idsCb).toHaveBeenCalledTimes(1);
      expect(messageCb).toHaveBeenCalledTimes(1);
      s.batch!(() => {
        s.upsertMessage(makeMsg('msg-c'));
      });
      expect(s.getMessageIds()).toEqual(['msg-a', 'msg-b', 'msg-c']);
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
          s.batch!(() => {
            s.upsertMessage(makeMsg('msg-1'));
            s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hi'));
            throw new Error('batch failed');
          })
        ).toThrow('batch failed');

        expect(calls).toEqual(['throwing', 'survivor']);
        expect(partsCb).toHaveBeenCalledTimes(1);
        expect(idsCb).toHaveBeenCalledTimes(1);
        expect(s.getMessageIds()).toEqual(['msg-1']);
        expect(s.getParts('msg-1')).toHaveLength(1);
      } finally {
        errorSpy.mockRestore();
      }
    });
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
      const messageCb = jest.fn();
      const idsCb = jest.fn();
      s.subscribe('message:msg-1', messageCb);
      s.subscribe('messageIds', idsCb);

      s.upsertMessage(makeMsg('msg-1'));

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
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);

      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);
    });

    test('keeps a running tool part live when a stale terminal replays through the backend', () => {
      // The accepted update's ordering evidence lives in the backend's own
      // store, keyed by the part id: a running update ingested at t=200, a
      // no-event-time re-delivery of the same run, then an out-of-order
      // terminal (event time 150) must not settle the part.
      s.upsertPart('msg-1', makeToolPart('p-1', 'running', { start: 1 }), 200);
      s.upsertPart('msg-1', makeToolPart('p-1', 'running', { start: 1 }));
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1, end: 150 }), 150);

      const parts = s.getParts('msg-1');
      const part = parts.find(p => p.id === 'p-1');
      expect(part?.type).toBe('tool');
      expect(part?.type === 'tool' ? part.state.status : undefined).toBe('running');
    });

    test('drops a deleted part’s ordering evidence with the part', () => {
      s.upsertPart('msg-1', makeToolPart('p-1', 'running', { start: 1 }), 200);
      s.deletePart('msg-1', 'p-1');
      // The removal took the part's evidence with it, so a re-delivered update
      // is ordered by the part's own state times, not the deleted part's event
      // time (150 postdates this run's start of 1).
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1, end: 150 }), 150);

      const parts = s.getParts('msg-1');
      const part = parts.find(p => p.id === 'p-1');
      expect(part?.type === 'tool' ? part.state.status : undefined).toBe('completed');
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

    test('a rejected stale lifecycle update publishes nothing', () => {
      s.upsertPart('msg-1', makeToolPart('p-1', 'running', { start: 2000 }), 200);
      const before = s.getParts('msg-1');
      const cb = jest.fn();
      s.subscribe('parts:msg-1', cb);

      // A terminal whose event time predates the stored running update is
      // dropped, so the parts channel and the cached snapshot must stay
      // untouched.
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1000, end: 1500 }), 150);

      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);

      // Control: an accepted update still notifies once and rebuilds.
      s.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 300 }), 300);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(s.getParts('msg-1')).not.toBe(before);
    });

    test('a bounded preview of a stored tool publishes nothing', () => {
      s.upsertPart('msg-1', makeToolPart('p-1', 'completed', { start: 1, end: 2 }), 200);
      const before = s.getParts('msg-1');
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

      expect(cb).not.toHaveBeenCalled();
      expect(s.getParts('msg-1')).toBe(before);
      expect(Reflect.get(s.getPart('msg-1', 'p-1') ?? {}, 'cloudDetail')).toBeUndefined();

      // Control: an accepted update still notifies once and rebuilds.
      s.upsertPart('msg-1', makeToolPart('p-2', 'running', { start: 300 }), 300);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(s.getParts('msg-1')).not.toBe(before);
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
      s.applyPartDelta('msg-1', 'p-1', 'text', 'hello');
      const partsCb = jest.fn();
      const messageCb = jest.fn();
      const idsCb = jest.fn();
      s.subscribe('parts:msg-1', partsCb);
      s.subscribe('message:msg-1', messageCb);
      s.subscribe('messageIds', idsCb);

      s.deleteMessage('msg-1');

      expect(s.getParts('msg-1')).toEqual([]);
      expect(s.getMessageIds()).toEqual([]);
      expect(partsCb).toHaveBeenCalledTimes(1);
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
      s.applyPartDelta('msg-1', 'p-1', 'text', 'hello');
      s.applyPartDelta('msg-2', 'p-2', 'text', 'kept');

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

  describe('part lookups', () => {
    test('hasPart reports stored parts only', () => {
      s.upsertPart('msg-1', makePart('p-1', 'msg-1', 'hello'));

      expect(s.hasPart?.('msg-1', 'p-1')).toBe(true);
      expect(s.hasPart?.('msg-1', 'missing')).toBe(false);
      expect(s.hasPart?.('other', 'p-1')).toBe(false);
    });

    test('getPart and getPartIds reflect accepted deltas', () => {
      s.upsertPart('msg-1', makePart('p-2', 'msg-1', 'two'));
      s.applyPartDelta('msg-1', 'p-1', 'text', 'one');
      s.applyPartDelta('msg-1', 'p-2', 'text', '!');

      expect(s.getPartIds('msg-1')).toEqual(['p-1', 'p-2']);
      const part = s.getPart('msg-1', 'p-2');
      expect((part as (Part & { text: string }) | undefined)?.text).toBe('two!');
      expect(s.getPart('msg-1', 'missing')).toBeUndefined();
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
});
