import type { Part } from '@kilocode/app-shared/opencode';
import { toolDetailMarkerSchema } from '../tool-detail-marker';
import type { MessageInfo, ReadonlyPart } from '../types';
import {
  EMPTY_PARTS,
  appendPartTextChunks,
  applyTextDeltas,
  clonePart,
  createLazyTextPartView,
  createPartViewCache,
  createReadonlyPartView,
  createSeedTextPart,
  createSubscriberRegistry,
  forgetPartUpdateTime,
  insertSortedBy,
  isSupportedDeltaField,
  mergePendingPartIds,
  messageIdsKey,
  messageKey,
  messageIdKey,
  orderMessageIds,
  partsKey,
  publishPartsChanged,
  readPartsSnapshot,
  upsertPartDroppingStaleSyntheticParts,
} from './helpers';

describe('orderMessageIds', () => {
  function message(id: string, parentID?: string, sessionID = 'root'): MessageInfo {
    return {
      id,
      sessionID,
      role: parentID === undefined ? 'user' : 'assistant',
      ...(parentID === undefined ? {} : { parentID }),
    } as MessageInfo;
  }

  function timed(id: string, created: number, parentID?: string): MessageInfo {
    return {
      ...message(id, parentID),
      time: { created },
    } as MessageInfo;
  }

  test('orders rows by their creation time when the ids do not follow it', () => {
    // An imported session: the ids say newest-first, the clock says otherwise.
    const ids = ['b', 'a', 'd', 'c'];
    const messages = new Map(
      [timed('a', 10), timed('b', 20), timed('c', 30), timed('d', 40)].map(info => [info.id, info])
    );
    expect(orderMessageIds(ids, messages)).toEqual(['a', 'b', 'c', 'd']);
  });

  test('keeps the id order for rows created in the same instant', () => {
    const ids = ['b', 'a', 'c'];
    const messages = new Map(
      [timed('a', 5), timed('b', 5), timed('c', 9)].map(info => [info.id, info])
    );
    expect(orderMessageIds(ids, messages)).toEqual(['a', 'b', 'c']);
  });

  test('keeps a reply after its prompt when the clock and the ids disagree', () => {
    // The prompt's stored time can trail its reply: causality still wins.
    const ids = ['reply', 'prompt', 'next'];
    const messages = new Map(
      [timed('prompt', 100), timed('reply', 90, 'prompt'), timed('next', 200)].map(info => [
        info.id,
        info,
      ])
    );
    expect(orderMessageIds(ids, messages)).toEqual(['prompt', 'reply', 'next']);
  });

  test('returns the same array when the clock and the ids already agree', () => {
    const ids = ['a', 'b', 'c'];
    const messages = new Map(
      [timed('a', 1), timed('b', 2), timed('c', 3)].map(info => [info.id, info])
    );
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('keeps the id order while a row has no readable creation time', () => {
    const ids = ['b', 'a'];
    const messages = new Map([timed('a', 1), message('b')].map(info => [info.id, info]));
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('keeps an unconfirmed send below stored rows when the device clock trails them', () => {
    // The optimistic row carries the device clock and the stored rows carry the
    // writer's, so the two cannot be ranked until the server echoes the send.
    const optimistic: MessageInfo = { ...timed('b-optimistic', 5), synthetic: true } as MessageInfo;
    const ids = ['b-optimistic', 'a-stored'];
    const messages = new Map([optimistic, timed('a-stored', 100)].map(info => [info.id, info]));
    expect(orderMessageIds(ids, messages)).toEqual(['a-stored', 'b-optimistic']);
  });

  test('keeps already causal IDs and their array identity', () => {
    const ids = ['a', 'b', 'c'];
    const messages = new Map([
      ['a', message('a')],
      ['b', message('b', 'a')],
      ['c', message('c')],
    ]);
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('uses a stable topological order rather than a pairwise parent comparator', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const messages = new Map([
      ['a', message('a', 'd')],
      ['b', message('b', 'd')],
      ['c', message('c')],
      ['d', message('d')],
      ['e', message('e', 'd')],
    ]);
    const ordered = orderMessageIds(ids, messages);
    expect(ordered).toEqual(['c', 'd', 'a', 'b', 'e']);
    expect(orderMessageIds(ordered, messages)).toBe(ordered);
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  test('keeps the earliest ready row first when parent chains release several rows', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const messages = new Map([
      ['a', message('a', 'd')],
      ['b', message('b', 'd')],
      ['c', message('c', 'a')],
      ['d', message('d')],
    ]);
    expect(orderMessageIds(ids, messages)).toEqual(['d', 'a', 'b', 'c']);
  });

  test('ignores missing parents, self references and cross-session parents', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const messages = new Map([
      ['a', message('a', 'missing')],
      ['b', message('b', 'b')],
      ['c', message('c', 'd', 'child')],
      ['d', message('d')],
    ]);
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('never drops rows from invalid parent cycles', () => {
    const ids = ['c', 'a', 'b'];
    const messages = new Map([
      ['a', message('a', 'b')],
      ['b', message('b', 'a')],
      ['c', message('c')],
    ]);
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('resolves a chain ending at a self-referencing parent to that parent', () => {
    const ids = ['child', 'parent'];
    const messages = new Map([
      ['parent', timed('parent', 100, 'parent')],
      ['child', timed('child', 50, 'parent')],
    ]);
    expect(orderMessageIds(ids, messages)).toEqual(['parent', 'child']);
  });

  test('opens a turn for a chain ending at a cross-session parent', () => {
    const ids = ['parent', 'child'];
    const messages = new Map([
      ['parent', { ...timed('parent', 100), sessionID: 'other' } as MessageInfo],
      ['child', timed('child', 50, 'parent')],
    ]);
    expect(orderMessageIds(ids, messages)).toEqual(['child', 'parent']);
  });

  test('keeps cycle members and chains leading into a cycle on their own turns', () => {
    const infos = [timed('a', 100, 'b'), timed('b', 200, 'a'), timed('tail', 50, 'a')];
    const messages = new Map(infos.map(info => [info.id, info]));
    expect(orderMessageIds(['b', 'tail', 'a'], messages)).toEqual(['tail', 'a', 'b']);
    expect(orderMessageIds(['a', 'b', 'tail'], messages)).toEqual(['tail', 'a', 'b']);
  });

  test('reads each message once on deep assistant chains and parent cycles', () => {
    let parentReads = 0;
    const tracked = (info: MessageInfo): MessageInfo => {
      const parentID = 'parentID' in info ? info.parentID : undefined;
      if (parentID !== undefined) {
        Object.defineProperty(info, 'parentID', {
          enumerable: true,
          get() {
            parentReads += 1;
            return parentID;
          },
        });
      }
      return info;
    };
    const chainInfos: MessageInfo[] = [tracked(timed('m0', 0))];
    for (let i = 1; i < 200; i += 1) {
      chainInfos.push(tracked(timed(`m${i}`, i, `m${i - 1}`)));
    }
    const chainIds = chainInfos.map(info => info.id);
    const cycleIds = chainIds.map(id => `c${id}`);
    const cycleInfos: MessageInfo[] = cycleIds.map((id, i) =>
      tracked(timed(id, i, cycleIds[(i + 1) % cycleIds.length] ?? ''))
    );

    for (const [ids, infos] of [
      [chainIds, chainInfos],
      [cycleIds, cycleInfos],
    ] as const) {
      parentReads = 0;
      const backing = new Map(infos.map(info => [info.id, info]));
      const read = backing.get.bind(backing);
      let calls = 0;
      backing.get = id => {
        calls += 1;
        return read(id);
      };
      orderMessageIds(ids, backing);
      expect(calls).toBe(ids.length);
      expect(parentReads).toBeLessThanOrEqual(ids.length);
    }
  });

  test('uses array order when a placed row lacks a time even with unplaced synthetic rows', () => {
    const infos = [{ ...timed('sending', 5), synthetic: true } as MessageInfo, message('timeless')];
    const ids = infos.map(info => info.id);
    const messages = new Map(infos.map(info => [info.id, info]));
    expect(orderMessageIds(ids, messages)).toBe(ids);
  });

  test('reuses the cached order for an unchanged revision without reading rows', () => {
    const infos = [timed('b', 20), timed('a', 10)];
    const ids = infos.map(info => info.id);
    const backing = new Map(infos.map(info => [info.id, info]));
    const read = backing.get.bind(backing);
    let reads = 0;
    backing.get = id => {
      reads += 1;
      return read(id);
    };

    const first = orderMessageIds(ids, backing, 1);
    expect(first).toEqual(['a', 'b']);
    expect(reads).toBe(ids.length);

    reads = 0;
    const second = orderMessageIds(ids, backing, 1);
    expect(second).toBe(first);
    expect(reads).toBe(0);
  });

  test('recomputes when the ordering revision or ids reference changes', () => {
    const ids = ['b', 'a'];
    const messages = new Map([
      ['a', timed('a', 10)],
      ['b', timed('b', 20)],
    ]);
    const initial = orderMessageIds(ids, messages, 1);
    expect(initial).toEqual(['a', 'b']);

    messages.set('a', timed('a', 30));
    expect(orderMessageIds(ids, messages, 1)).toBe(initial);
    expect(orderMessageIds(ids, messages, 2)).toEqual(['b', 'a']);

    const reorderedIds = ['b', 'a'];
    expect(orderMessageIds(reorderedIds, messages, 2)).toBe(reorderedIds);
  });

  test('expires a cached order after the fixed TTL', () => {
    const infos = [timed('b', 20), timed('a', 10)];
    const ids = infos.map(info => info.id);
    const backing = new Map(infos.map(info => [info.id, info]));
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const first = orderMessageIds(ids, backing, 1);
      expect(first).toEqual(['a', 'b']);
      expect(orderMessageIds(ids, backing, 1)).toBe(first);

      const read = backing.get.bind(backing);
      let reads = 0;
      backing.get = id => {
        reads += 1;
        return read(id);
      };
      nowSpy.mockReturnValue(61_000);
      const expired = orderMessageIds(ids, backing, 1);
      expect(reads).toBe(ids.length);
      expect(expired).toEqual(['a', 'b']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('keeps cache entries independent per messages map', () => {
    const ids = ['b', 'a'];
    const firstMap = new Map([
      ['a', timed('a', 10)],
      ['b', timed('b', 20)],
    ]);
    const secondMap = new Map([
      ['a', timed('a', 30)],
      ['b', timed('b', 20)],
    ]);
    expect(orderMessageIds(ids, firstMap, 1)).toEqual(['a', 'b']);
    expect(orderMessageIds(ids, secondMap, 1)).toEqual(['b', 'a']);
  });

  describe('turns', () => {
    function unconfirmed(id: string, created: number, queuedAt?: number): MessageInfo {
      return {
        ...timed(id, created),
        synthetic: true,
        ...(queuedAt === undefined ? {} : { queuedAt }),
      } as MessageInfo;
    }

    function order(ids: string[], infos: MessageInfo[]): readonly string[] {
      return orderMessageIds(ids, new Map(infos.map(info => [info.id, info])));
    }

    test('keeps a prompt queued mid-turn below later steps of the running turn', () => {
      const infos = [
        timed('prompt', 900),
        timed('step-1', 1000, 'prompt'),
        unconfirmed('queued', 1500, 1500),
        timed('step-2', 2000, 'prompt'),
      ];
      expect(order(['prompt', 'queued', 'step-1', 'step-2'], infos)).toEqual([
        'prompt',
        'step-1',
        'step-2',
        'queued',
      ]);
    });

    test('places a queued row by its server queue time, not its device time', () => {
      const infos = [
        unconfirmed('failed', 60_000, 100),
        timed('retry', 200),
        timed('answer', 300, 'retry'),
      ];
      expect(order(['answer', 'failed', 'retry'], infos)).toEqual(['failed', 'retry', 'answer']);
    });

    test('keeps a row without a server time after every placed turn', () => {
      const infos = [
        unconfirmed('sending', 5),
        unconfirmed('queued', 9_000, 400),
        timed('prompt', 100),
        timed('step', 500, 'prompt'),
      ];
      expect(order(['sending', 'queued', 'prompt', 'step'], infos)).toEqual([
        'prompt',
        'step',
        'queued',
        'sending',
      ]);
    });

    test('keeps a reply under its unconfirmed prompt', () => {
      const infos = [unconfirmed('sending', 5), timed('reply', 1, 'sending'), timed('older', 2)];
      expect(order(['older', 'reply', 'sending'], infos)).toEqual(['older', 'sending', 'reply']);
    });

    test('orders a later prompt after a turn whose steps it answers', () => {
      // A prompt delivered between steps: the native runtime parents the later
      // steps to it, so they belong to its turn.
      const infos = [
        timed('a', 100),
        timed('a-1', 200, 'a'),
        timed('b', 300),
        timed('b-1', 400, 'b'),
      ];
      expect(order(['b-1', 'a', 'b', 'a-1'], infos)).toEqual(['a', 'a-1', 'b', 'b-1']);
    });

    test('orders the rows of a turn by time after the prompt', () => {
      const infos = [
        timed('p', 100),
        timed('s-2', 300, 'p'),
        timed('s-1', 200, 'p'),
        timed('q', 250),
      ];
      expect(order(['p', 'q', 's-1', 's-2'], infos)).toEqual(['p', 's-1', 's-2', 'q']);
    });

    test('opens a turn for a reply whose prompt is on an older page', () => {
      const infos = [timed('reply', 100, 'missing'), timed('next', 200), timed('late', 50)];
      expect(order(['next', 'reply', 'late'], infos)).toEqual(['late', 'reply', 'next']);
    });
  });
});

function makePart(id: string, text = '', messageID = 'm'): Part {
  return { id, sessionID: 's', messageID, type: 'text', text } as Part;
}

function makeToolPart(
  id: string,
  status: 'pending' | 'running' | 'completed' | 'error',
  time?: { start: number; end?: number },
  messageID = 'm'
): Part {
  const base = { id, sessionID: 's', messageID, type: 'tool', callID: `call-${id}`, tool: 'task' };
  if (status === 'pending') {
    return { ...base, state: { status, input: {}, raw: '' } } as Part;
  }
  if (status === 'running') {
    return { ...base, state: { status, input: {}, raw: '', time: time ?? { start: 1 } } } as Part;
  }
  return {
    ...base,
    state: {
      status,
      input: {},
      raw: '',
      ...(status === 'completed'
        ? { output: 'done', title: 'task', metadata: {} }
        : { error: 'boom' }),
      time: time ?? { start: 1, end: 2 },
    },
  } as Part;
}

function toolStatus(parts: Part[], id: string): string {
  const part = parts.find(p => p.id === id);
  if (!part || part.type !== 'tool') throw new Error(`tool part ${id} missing`);
  return part.state.status;
}

/**
 * A part persisted through the ingest-frame compaction path: it keeps only
 * `state.status`, so `state.time` is absent even for running/terminal states.
 */
function makeCompactedToolPart(
  id: string,
  status: 'pending' | 'running' | 'completed' | 'error',
  messageID = 'm'
): Part {
  const base = { id, sessionID: 's', messageID, type: 'tool', callID: `call-${id}`, tool: 'task' };
  return {
    ...base,
    state: {
      status,
      input: {},
      ...(status === 'running'
        ? {}
        : status === 'completed'
          ? { output: 'done', title: 'task', metadata: {} }
          : status === 'error'
            ? { error: 'boom' }
            : { raw: '' }),
    },
  } as unknown as Part;
}

/**
 * The backend owns the ordering-evidence store next to its parts array; the
 * suite keeps one per test so a scenario's updates are ordered against each
 * other, exactly as a storage instance orders them.
 */
let orderingEvidence = new Map<string, number>();

beforeEach(() => {
  orderingEvidence = new Map();
});

function upsert(arr: Part[], part: Part, eventTime?: number, bucket = part.messageID): Part[] {
  // One identity keys the whole update: the bucket the backend stores the part
  // under. It equals the part's own label unless a caller passes another.
  return upsertPartDroppingStaleSyntheticParts(bucket, arr, part, eventTime, orderingEvidence);
}

describe('insertSortedBy', () => {
  const partKey = (part: Part): string => part.id;

  test('inserts a message id into an empty array', () => {
    expect(insertSortedBy([], 'b', messageIdKey)).toEqual(['b']);
  });

  test('inserts a part into an empty array', () => {
    const part = makePart('b');
    expect(insertSortedBy<Part>([], part, partKey)).toEqual([part]);
  });

  test('inserts a message id at beginning, middle, and end', () => {
    const ids = ['b', 'd'];
    expect(insertSortedBy(ids, 'a', messageIdKey)).toEqual(['a', 'b', 'd']);
    expect(insertSortedBy(ids, 'c', messageIdKey)).toEqual(['b', 'c', 'd']);
    expect(insertSortedBy(ids, 'e', messageIdKey)).toEqual(['b', 'd', 'e']);
  });

  test('inserts a part at beginning, middle, and end', () => {
    const parts = [makePart('b'), makePart('d')];
    const inserted = (id: string) =>
      insertSortedBy(parts, makePart(id), partKey).map(part => part.id);
    expect(inserted('a')).toEqual(['a', 'b', 'd']);
    expect(inserted('c')).toEqual(['b', 'c', 'd']);
    expect(inserted('e')).toEqual(['b', 'd', 'e']);
  });

  test('does not mutate the message id array', () => {
    const ids = ['a', 'c'];
    insertSortedBy(ids, 'b', messageIdKey);
    expect(ids).toEqual(['a', 'c']);
  });

  test('does not mutate the part array', () => {
    const parts = [makePart('a'), makePart('c')];
    insertSortedBy(parts, makePart('b'), partKey);
    expect(parts).toHaveLength(2);
  });

  test('copies elements through one iterator pass without slice or splice', () => {
    // The insertion builds the next array in one allocation by iterating the
    // source once; it must not re-index the source in a second loop, copy it
    // with slice/splice, or clone the existing elements.
    let iteratorReads = 0;
    const parts = new Proxy([makePart('b'), makePart('d')], {
      get(target, property, receiver) {
        if (property === Symbol.iterator) iteratorReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const sliceSpy = jest.spyOn(Array.prototype, 'slice');
    const spliceSpy = jest.spyOn(Array.prototype, 'splice');
    try {
      const sliceCalls = sliceSpy.mock.calls.length;
      const spliceCalls = spliceSpy.mock.calls.length;
      const inserted = insertSortedBy(parts, makePart('c'), partKey);
      expect(iteratorReads).toBe(1);
      expect(sliceSpy.mock.calls.length - sliceCalls).toBe(0);
      expect(spliceSpy.mock.calls.length - spliceCalls).toBe(0);
      expect(inserted.map(part => part.id)).toEqual(['b', 'c', 'd']);
      expect(inserted[0]).toBe(parts[0]);
      expect(inserted[2]).toBe(parts[1]);
    } finally {
      sliceSpy.mockRestore();
      spliceSpy.mockRestore();
    }
  });
});

describe('upsertPartDroppingStaleSyntheticParts', () => {
  test('removes stale synthetic text part when real text part arrives', () => {
    const syntheticPart = { ...makePart('msg-1-text', 'optimistic'), synthetic: true };
    const realPart = makePart('prt-real', 'authoritative');

    const result = upsert([syntheticPart], realPart);

    expect(result).toEqual([realPart]);
  });

  test('preserves synthetic text part for a different message when real text part arrives', () => {
    const existingSynthetic = { ...makePart('msg-1-text', 'optimistic', 'msg-1'), synthetic: true };
    const realPart = makePart('prt-real', 'authoritative', 'msg-2');

    const result = upsert([existingSynthetic], realPart);

    expect(result.map(part => part.id)).toEqual(['msg-1-text', 'prt-real']);
  });

  test('preserves synthetic text part when incoming part is synthetic', () => {
    const existingSynthetic = { ...makePart('msg-1-text', 'optimistic'), synthetic: true };
    const incomingSynthetic = { ...makePart('prt-synthetic', 'new'), synthetic: true };

    const result = upsert([existingSynthetic], incomingSynthetic);

    expect(result.map(part => part.id)).toEqual(['msg-1-text', 'prt-synthetic']);
  });

  test('preserves synthetic text part when incoming part is non-text', () => {
    const syntheticPart = { ...makePart('msg-1-text', 'optimistic'), synthetic: true };
    const toolPart = { id: 'tool-1', sessionID: 's', messageID: 'm', type: 'tool' } as Part;

    const result = upsert([syntheticPart], toolPart);

    expect(result.map(part => part.id)).toEqual(['msg-1-text', 'tool-1']);
  });

  test('removes stale synthetic file part when a real file part arrives', () => {
    const syntheticFile = {
      id: 'msg-1-file-0',
      sessionID: 's',
      messageID: 'msg-1',
      type: 'file',
      mime: '',
      url: '',
      synthetic: true,
    } as Part;
    const realFile = {
      id: 'prt-file',
      sessionID: 's',
      messageID: 'msg-1',
      type: 'file',
      mime: 'image/png',
      url: 'https://cdn/file.png',
    } as Part;

    const result = upsert([syntheticFile], realFile);

    expect(result.map(part => part.id)).toEqual(['prt-file']);
  });

  test('preserves synthetic file part for a different message', () => {
    const syntheticFile = {
      id: 'msg-1-file-0',
      sessionID: 's',
      messageID: 'msg-1',
      type: 'file',
      mime: '',
      url: '',
      synthetic: true,
    } as Part;
    const realFile = {
      id: 'prt-file',
      sessionID: 's',
      messageID: 'msg-2',
      type: 'file',
      mime: 'image/png',
      url: 'https://cdn/file.png',
    } as Part;

    const result = upsert([syntheticFile], realFile);

    expect(result.map(part => part.id)).toEqual(['msg-1-file-0', 'prt-file']);
  });

  test('drops the placeholder by the bucket the parts are stored under', () => {
    // The bucket is the identity every backend operation uses (`getParts`,
    // `deletePart`, `applyPartDelta`), so the placeholder comparison reads it
    // too. Here the authoritative part's own label names another message than
    // the bucket: the bucket decides, and the placeholder of the same type goes.
    const syntheticPart = {
      id: 'optimistic-text',
      sessionID: 's',
      messageID: 'msg-A',
      type: 'text',
      text: 'hello',
      synthetic: true,
    } as Part;
    const realPart = {
      id: 'prt-real',
      sessionID: 's',
      messageID: 'msg-B',
      type: 'text',
      text: 'hello',
    } as Part;

    const result = upsert([syntheticPart], realPart, undefined, 'msg-A');

    expect(result.map(part => part.id)).toEqual(['prt-real']);
  });

  test('keeps placeholders of another message or type when replacing a part', () => {
    const existing = makePart('b', 'old', 'msg-1');
    const samePlaceholder = { ...makePart('text-ph', 'optimistic', 'msg-1'), synthetic: true };
    const syntheticFile = {
      id: 'file-ph',
      sessionID: 's',
      messageID: 'msg-1',
      type: 'file',
      mime: '',
      url: '',
      synthetic: true,
    } as Part;
    const otherMessagePlaceholder = {
      ...makePart('m2-ph', 'optimistic', 'msg-2'),
      synthetic: true,
    };
    const other = makePart('c', 'other', 'msg-1');
    const arr = Object.freeze([
      existing,
      samePlaceholder,
      syntheticFile,
      otherMessagePlaceholder,
      other,
    ]) as unknown as Part[];

    const incoming = makePart('b', 'new', 'msg-1');
    const result = upsert(arr, incoming);

    expect(result.map(part => part.id)).toEqual(['b', 'file-ph', 'm2-ph', 'c']);
    expect(result).toHaveLength(4);
    expect(result[0]).toBe(incoming);
    expect(result[1]).toBe(syntheticFile);
    expect(result[2]).toBe(otherMessagePlaceholder);
    expect(result[3]).toBe(other);
    expect(arr).toHaveLength(5);
    expect(arr[0]).toBe(existing);
  });

  test('inserts among retained parts in id order when dropping placeholders', () => {
    const existingB = makePart('b', 'second', 'msg-1');
    const retainedFile = {
      id: 'c-ph',
      sessionID: 's',
      messageID: 'msg-1',
      type: 'file',
      mime: '',
      url: '',
      synthetic: true,
    } as Part;
    const existingD = makePart('d', 'fourth', 'msg-1');
    const droppedText = { ...makePart('a-ph', 'optimistic', 'msg-1'), synthetic: true };
    const arr = Object.freeze([
      droppedText,
      existingB,
      retainedFile,
      existingD,
    ]) as unknown as Part[];

    const atEnd = makePart('e', 'last', 'msg-1');
    const appended = upsert(arr, atEnd);
    expect(appended.map(part => part.id)).toEqual(['b', 'c-ph', 'd', 'e']);
    expect(appended).toHaveLength(4);
    expect(appended[0]).toBe(existingB);
    expect(appended[1]).toBe(retainedFile);
    expect(appended[2]).toBe(existingD);
    expect(appended[3]).toBe(atEnd);
    expect(arr).toHaveLength(4);

    const inMiddle = makePart('c', 'middle', 'msg-1');
    const inserted = upsert(arr, inMiddle);
    expect(inserted.map(part => part.id)).toEqual(['b', 'c', 'c-ph', 'd']);
    expect(inserted).toHaveLength(4);
    expect(inserted[0]).toBe(existingB);
    expect(inserted[1]).toBe(inMiddle);
    expect(inserted[2]).toBe(retainedFile);
    expect(inserted[3]).toBe(existingD);
  });

  test('returns the existing array unchanged for a structurally equal part update', () => {
    const existing = makePart('p-1', 'hello', 'msg-1');
    const arr = Object.freeze([existing]) as unknown as Part[];
    const structuredCloneSpy = jest.spyOn(globalThis, 'structuredClone');
    try {
      const incoming = makePart('p-1', 'hello', 'msg-1');
      expect(incoming).not.toBe(existing);
      expect(upsert(arr, incoming, 100)).toBe(arr);
      expect(structuredCloneSpy).not.toHaveBeenCalled();
    } finally {
      structuredCloneSpy.mockRestore();
    }
  });

  test('still drops stale synthetic parts when the updated part itself is unchanged', () => {
    const existing = makePart('p-1', 'hello', 'msg-1');
    const synthetic = { ...makePart('p-1-text', 'hello', 'msg-1'), synthetic: true };
    const incoming = makePart('p-1', 'hello', 'msg-1');
    const result = upsert([existing, synthetic], incoming);
    expect(result.map(part => part.id)).toEqual(['p-1']);
    expect(result[0]).toBe(incoming);
  });

  test('stores tool part updates and inserts without cloning or copying untouched parts', () => {
    const structuredCloneSpy = jest.spyOn(globalThis, 'structuredClone');
    try {
      const first = makeToolPart('p-1', 'running', { start: 1 });
      const second = makeToolPart('p-2', 'running', { start: 2 });
      const arr = [first, second];

      const incoming = makeToolPart('p-1', 'completed', { start: 1, end: 2 });
      const updated = upsert(arr, incoming, 100);
      expect(updated).not.toBe(arr);
      expect(updated).toHaveLength(2);
      expect(updated[0]).toBe(incoming);
      expect(updated[1]).toBe(second);
      expect(arr[0]).toBe(first);
      expect(structuredCloneSpy).not.toHaveBeenCalled();

      const insertedPart = makeToolPart('p-0', 'running', { start: 0 });
      const inserted = upsert(arr, insertedPart, 50);
      expect(inserted.map(part => part.id)).toEqual(['p-0', 'p-1', 'p-2']);
      expect(inserted).toHaveLength(3);
      expect(inserted[0]).toBe(insertedPart);
      expect(inserted[1]).toBe(first);
      expect(inserted[2]).toBe(second);
      expect(structuredCloneSpy).not.toHaveBeenCalled();
    } finally {
      structuredCloneSpy.mockRestore();
    }
  });
});

describe('tool part lifecycle ordering', () => {
  test('orders by the stored part id and keeps the evidence out of the part', () => {
    const arr = upsert([], makeToolPart('p-1', 'running'), 200);
    const stored = arr[0];
    expect(stored).toBeDefined();
    // The evidence never rides on the part: no added enumerable keys and no
    // symbol properties, so it cannot leak into a serialized or rendered part.
    expect(Object.keys(stored ?? {}).sort()).toEqual(
      ['callID', 'id', 'messageID', 'sessionID', 'state', 'tool', 'type'].sort()
    );
    expect(Object.getOwnPropertySymbols(stored ?? {})).toEqual([]);
    expect(JSON.parse(JSON.stringify(stored))).toEqual(stored);

    // The store is keyed by the part's own id, not by its object identity, so a
    // clone a caller hands back still orders against the stored update: an
    // out-of-order running re-delivery loses.
    const cloned = clonePart(stored as Part);
    expect(cloned).not.toBe(stored);
    const result = upsert(arr, cloned, 150);
    expect(toolStatus(result, 'p-1')).toBe('running');
    expect(result).toBe(arr);
  });

  test('forgetting a part drops its ordering evidence with it', () => {
    const arr = upsert([], makeToolPart('p-1', 'running'), 200);
    expect(orderingEvidence.size).toBe(1);
    forgetPartUpdateTime(orderingEvidence, 'm', 'p-1');
    expect(orderingEvidence.size).toBe(0);

    // With the part gone its evidence goes too, so a re-delivered update starts
    // from the part's own `state.time` instead of the removed part's event time.
    const result = upsert(arr, makeToolPart('p-1', 'completed'), 150);
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('drops a terminal update whose event time predates the stored running update', () => {
    const arr = upsert([], makeToolPart('p-1', 'running'), 200);
    const result = upsert(arr, makeToolPart('p-1', 'completed'), 150);
    expect(toolStatus(result, 'p-1')).toBe('running');
    expect(result).toBe(arr);
  });

  test('drops a rejected update without reading its payload and stores an accepted one without cloning', () => {
    // A counting getter on a bulky payload shows whether a dropped update is
    // read at all. Accepted parts are immutable and stored as is, so neither
    // path reads or clones the payload.
    const arr = upsert([], makeToolPart('p-1', 'completed'), 200);
    let payloadReads = 0;
    const withPayload = (part: Part): Part => {
      Object.defineProperty(part, 'text', {
        get() {
          payloadReads += 1;
          return 'x'.repeat(1_024);
        },
        enumerable: true,
        configurable: true,
      });
      return part;
    };

    const stale = upsert(arr, withPayload(makeToolPart('p-1', 'running')), 100);
    expect(stale).toBe(arr);
    expect(payloadReads).toBe(0);

    const preview = withPayload(makeToolPart('p-1', 'completed'));
    Object.defineProperty(preview, 'cloudDetail', {
      value: {
        version: 1,
        revision: 1,
        omitted: ['state.output'],
        omittedCount: 1,
        omittedBytes: 64,
      },
      enumerable: true,
    });
    const bounded = upsert(arr, preview, 300);
    expect(bounded).toBe(arr);
    expect(payloadReads).toBe(0);

    const acceptedPart = withPayload(makeToolPart('p-2', 'running'));
    const accepted = upsert(arr, acceptedPart, 300);
    expect(accepted).not.toBe(arr);
    expect(accepted.find(part => part.id === 'p-2')).toBe(acceptedPart);
    expect(payloadReads).toBe(0);
    expect(JSON.stringify(accepted.find(part => part.id === 'p-2'))).toContain('xxxxxxxxxx');
  });

  test('upserts text and file parts without structuredClone, filter copies, or input mutation', () => {
    const structuredCloneSpy = jest.spyOn(globalThis, 'structuredClone');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    try {
      const callUpsert = (parts: Part[], part: Part): Part[] => {
        const cloneCalls = structuredCloneSpy.mock.calls.length;
        const filterCalls = filterSpy.mock.calls.length;
        const result = upsert(parts, part);
        const nextCloneCalls = structuredCloneSpy.mock.calls.length;
        const nextFilterCalls = filterSpy.mock.calls.length;
        expect(nextCloneCalls - cloneCalls).toBe(0);
        expect(nextFilterCalls - filterCalls).toBe(0);
        return result;
      };
      const existing = makePart('b', 'old');
      const arr = Object.freeze([existing]) as unknown as Part[];
      const updated = makePart('b', 'new');
      const updatedResult = callUpsert(arr, updated);
      expect(updatedResult).not.toBe(arr);
      expect(updatedResult.find(part => part.id === 'b')).toBe(updated);

      const inserted = makePart('a', 'first');
      const insertedResult = callUpsert(arr, inserted);
      expect(insertedResult.map(part => part.id)).toEqual(['a', 'b']);
      expect(insertedResult).toHaveLength(2);
      expect(insertedResult[0]).toBe(inserted);
      expect(insertedResult[1]).toBe(existing);

      const synthetic = { ...makePart('placeholder', 'optimistic'), synthetic: true };
      const withSynthetic = Object.freeze([synthetic, existing]) as unknown as Part[];
      const real = makePart('a', 'real');
      const droppedResult = callUpsert(withSynthetic, real);
      expect(droppedResult.map(part => part.id)).toEqual(['a', 'b']);
      expect(droppedResult).toHaveLength(2);
      expect(droppedResult[0]).toBe(real);
      expect(droppedResult[1]).toBe(existing);

      const realExisting = makePart('b', 'real replacement');
      const replacedResult = callUpsert(withSynthetic, realExisting);
      expect(replacedResult.map(part => part.id)).toEqual(['b']);
      expect(replacedResult).toHaveLength(1);
      expect(replacedResult[0]).toBe(realExisting);
      expect(withSynthetic).toHaveLength(2);
      expect(withSynthetic[0]).toBe(synthetic);

      const syntheticFile = {
        id: 'placeholder-file',
        sessionID: 's',
        messageID: 'm',
        type: 'file',
        mime: '',
        url: '',
        synthetic: true,
      } as Part;
      const fileArr = Object.freeze([syntheticFile, existing]) as unknown as Part[];
      const realFile = {
        id: 'a-file',
        sessionID: 's',
        messageID: 'm',
        type: 'file',
        mime: 'image/png',
        url: 'https://cdn/file.png',
      } as Part;
      const fileResult = callUpsert(fileArr, realFile);
      expect(fileResult.map(part => part.id)).toEqual(['a-file', 'b']);
      expect(fileResult).toHaveLength(2);
      expect(fileResult[0]).toBe(realFile);
      expect(fileResult[1]).toBe(existing);
    } finally {
      structuredCloneSpy.mockRestore();
      filterSpy.mockRestore();
    }
  });

  test('readPartsSnapshot wraps stored parts directly and preserves view cache identity', () => {
    const structuredCloneSpy = jest.spyOn(globalThis, 'structuredClone');
    try {
      const stored = makePart('a', 'original');
      const other = makePart('b', 'other');
      const arr = [stored, other];
      const snapshot = new Map<string, readonly ReadonlyPart[] | null>();
      const views = createPartViewCache();
      const callSnapshot = (parts: Part[]): readonly ReadonlyPart[] => {
        const cloneCalls = structuredCloneSpy.mock.calls.length;
        const result = readPartsSnapshot('m', parts, snapshot, views);
        const nextCloneCalls = structuredCloneSpy.mock.calls.length;
        expect(nextCloneCalls - cloneCalls).toBe(0);
        return result;
      };

      const built = callSnapshot(arr);
      expect(built.map(part => part.id)).toEqual(['a', 'b']);
      expect(built[0]).not.toBe(stored);
      expect((built[0] as Part & { text: string }).text).toBe('original');

      // The view wraps the stored object directly, so a storage-side change
      // would be visible through it; a clone would hide it.
      (stored as Part & { text: string }).text = 'changed';
      expect((built[0] as Part & { text: string }).text).toBe('changed');

      // Mutations through the readonly view stay blocked.
      (built[0] as { text: string }).text = 'blocked';
      expect((stored as Part & { text: string }).text).toBe('changed');

      // Reusing the cache across an invalidation returns the same view for the
      // unchanged part and sweeps parts the message no longer stores.
      snapshot.set('m', null);
      const rebuilt = callSnapshot([stored]);
      expect(rebuilt[0]).toBe(built[0]);
      expect(views.get('m')?.has('b')).toBe(false);

      const replacement = makePart('a', 'replacement');
      snapshot.set('m', null);
      const replaced = callSnapshot([replacement]);
      expect(replaced[0]).not.toBe(built[0]);
      expect((replaced[0] as Part & { text: string }).text).toBe('replacement');
    } finally {
      structuredCloneSpy.mockRestore();
    }
  });

  test('non-tool and markerless upserts skip the preview check', () => {
    const parse = jest.spyOn(toolDetailMarkerSchema, 'safeParse');
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      const arr = upsert([], makePart('p-1', 'first'), 100);
      const next = upsert(arr, makePart('p-1', 'second'), 200);
      expect(next).not.toBe(arr);
      expect(parse).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();

      const textArr = upsert([], makePart('p-3', 'complete'), 100);
      const markerCarrier = {
        ...makePart('p-3', 'preview'),
        cloudDetail: {
          version: 1,
          revision: 1,
          omitted: ['text'],
          omittedCount: 1,
          omittedBytes: 16,
        },
      } as unknown as Part;
      const textNext = upsert(textArr, markerCarrier, 200);
      expect(textNext).not.toBe(textArr);
      expect(parse).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();

      const toolArr = upsert([], makeToolPart('p-2', 'running', { start: 1 }), 100);
      const toolNext = upsert(toolArr, makeToolPart('p-2', 'completed', { start: 1, end: 2 }), 200);
      expect(toolNext).not.toBe(toolArr);
      expect(parse).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      stringify.mockRestore();
    }
  });

  test('drops a terminal update that carries no ordering evidence over a live running task', () => {
    const arr = [makeToolPart('p-1', 'running', { start: 1 })];
    const result = upsert(arr, makeCompactedToolPart('p-1', 'completed'));
    expect(toolStatus(result, 'p-1')).toBe('running');
  });

  test('applies a terminal whose settle time postdates the running start with no event time', () => {
    // The wire event time can be absent (schema `time` is optional); the
    // terminal's own `state.time.end` is then the ordering evidence, exactly as
    // in the terminal-vs-terminal branch.
    const arr = [makeToolPart('p-1', 'running', { start: 1 })];
    const result = upsert(arr, makeToolPart('p-1', 'completed', { start: 1, end: 2 }));
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('drops a terminal whose settle time predates the running start with no event time', () => {
    const arr = [makeToolPart('p-1', 'running', { start: 5 })];
    const result = upsert(arr, makeToolPart('p-1', 'completed', { start: 1, end: 2 }));
    expect(toolStatus(result, 'p-1')).toBe('running');
  });

  test('bounds the running guard by the run start when the stored event time is inherited', () => {
    // A terminal settles at 100; a replayed running part (start 200, no event
    // time) replaces it and inherits the older part's recorded update time. A
    // terminal that settled at 150 — before the live run began — must still lose
    // against the run's own start, not the inherited older evidence.
    const terminal = upsert([], makeToolPart('p-1', 'completed', { start: 1, end: 100 }), 100);
    const arr = upsert(terminal, makeToolPart('p-1', 'running', { start: 200 }));
    expect(toolStatus(arr, 'p-1')).toBe('running');

    const result = upsert(arr, makeToolPart('p-1', 'completed', { start: 1, end: 150 }));
    expect(toolStatus(result, 'p-1')).toBe('running');
    expect(result).toBe(arr);
  });

  test('keeps the recorded event time across a no-time re-delivery so a stale terminal still loses', () => {
    const arr = upsert([], makeToolPart('p-1', 'running'), 200);
    const replayed = upsert(arr, makeToolPart('p-1', 'running'));
    const result = upsert(replayed, makeToolPart('p-1', 'completed'), 150);
    expect(toolStatus(result, 'p-1')).toBe('running');
  });

  test('applies a terminal that postdates the event time kept across a no-time re-delivery', () => {
    const arr = upsert([], makeToolPart('p-1', 'running'), 200);
    const replayed = upsert(arr, makeToolPart('p-1', 'running'));
    const result = upsert(replayed, makeToolPart('p-1', 'completed'), 250);
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('applies a terminal update whose event time postdates the stored running update', () => {
    const arr = [makeToolPart('p-1', 'running')];
    const result = upsert(arr, makeToolPart('p-1', 'completed'), 250);
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('drops a stale running update that would downgrade a pending task', () => {
    const arr = upsert([], makeToolPart('p-1', 'pending'), 300);
    const result = upsert(arr, makeToolPart('p-1', 'running'), 100);
    expect(toolStatus(result, 'p-1')).toBe('pending');
  });

  test('pending never overrides running', () => {
    const arr = [makeToolPart('p-1', 'running')];
    const result = upsert(arr, makeToolPart('p-1', 'pending'));
    expect(toolStatus(result, 'p-1')).toBe('running');
  });

  test('running never overrides a terminal state', () => {
    const arr = [makeToolPart('p-1', 'completed')];
    const result = upsert(arr, makeToolPart('p-1', 'running'), 500);
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('applies a newer running update over a stored terminal that settled before the run', () => {
    // Mirror reopen replay: the cache still holds a stale stored terminal while
    // the live run (started later) is the current state of the same part.
    const arr = [makeToolPart('p-1', 'completed', { start: 1700100002000, end: 1700100006000 })];
    const result = upsert(arr, makeToolPart('p-1', 'running', { start: 1789655865076 }));
    expect(toolStatus(result, 'p-1')).toBe('running');
  });

  test('drops a running update whose start predates the stored terminal', () => {
    const arr = [makeToolPart('p-1', 'completed', { start: 1, end: 250 })];
    const result = upsert(arr, makeToolPart('p-1', 'running', { start: 100 }));
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('settles terminal vs terminal by the tool state time when no event time exists', () => {
    const arr = [makeToolPart('p-1', 'completed', { start: 1, end: 5 })];
    const older = upsert(arr, makeToolPart('p-1', 'error', { start: 1, end: 4 }));
    expect(toolStatus(older, 'p-1')).toBe('completed');

    const newer = upsert(arr, makeToolPart('p-1', 'error', { start: 1, end: 6 }));
    expect(toolStatus(newer, 'p-1')).toBe('error');
  });

  test('drops a replayed terminal whose settle time predates the stored running start', () => {
    // Reopen replay: the snapshotted running part carries the live run's start
    // as its only ordering evidence, and the page replay delivers a terminal
    // that settled before that run began. The stale terminal must not flip it.
    const arr = [makeToolPart('p-1', 'running', { start: 1789655865076 })];
    const result = upsert(
      arr,
      makeToolPart('p-1', 'completed', { start: 1700100002000, end: 1700100006000 }),
      1700100006000
    );
    expect(toolStatus(result, 'p-1')).toBe('running');
    expect(result).toBe(arr);
  });

  test('drops a replayed error whose settle time predates the stored running start', () => {
    const arr = [makeToolPart('p-1', 'running', { start: 1789655865076 })];
    const result = upsert(
      arr,
      makeToolPart('p-1', 'error', { start: 1700100002000, end: 1700100006000 }),
      1700100006000
    );
    expect(toolStatus(result, 'p-1')).toBe('running');
    expect(result).toBe(arr);
  });

  test('applies a replayed terminal whose settle time postdates the stored running start', () => {
    const arr = [makeToolPart('p-1', 'running', { start: 1700100002000 })];
    const result = upsert(
      arr,
      makeToolPart('p-1', 'completed', { start: 1700100002000, end: 1700100006000 }),
      1700100006000
    );
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('first settled terminal wins when no ordering evidence exists at all', () => {
    const arr = [makeToolPart('p-1', 'completed', { start: 1, end: 5 })];
    const result = upsert(arr, makeToolPart('p-1', 'completed', { start: 1, end: 5 }));
    expect(result).toBe(arr);
  });

  test('leaves non-tool parts unordered', () => {
    const arr = [makePart('p-1', 'first')];
    const result = upsert(arr, makePart('p-1', 'second'), 1);
    expect((result[0] as Part & { text: string }).text).toBe('second');
  });

  test('does not throw on a stored compacted running part with no state time', () => {
    const arr = [makeCompactedToolPart('p-1', 'running')];
    const result = upsert(arr, makeToolPart('p-1', 'completed'), 250);
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('does not throw on a stored compacted terminal part with no state time', () => {
    const arr = [makeCompactedToolPart('p-1', 'completed')];
    const result = upsert(arr, makeCompactedToolPart('p-1', 'error'));
    // No ordering evidence on either side: the first settled terminal wins.
    expect(toolStatus(result, 'p-1')).toBe('completed');
  });

  test('keeps a terminal accepted by its settle time against a later older terminal', () => {
    // The stored terminal's recorded event time (100) is older than the settle
    // time (200) of the terminal that replaces it. An out-of-order terminal
    // that lands between the two must lose against the applied settle time.
    const arr = upsert([], makeToolPart('p-1', 'completed', { start: 1, end: 100 }), 100);
    const accepted = upsert(arr, makeToolPart('p-1', 'error', { start: 1, end: 200 }));
    expect(toolStatus(accepted, 'p-1')).toBe('error');

    const result = upsert(accepted, makeToolPart('p-1', 'completed', { start: 1, end: 150 }), 150);
    expect(toolStatus(result, 'p-1')).toBe('error');
    expect(result).toBe(accepted);
  });
});

describe('isSupportedDeltaField', () => {
  test('returns true for text', () => {
    expect(isSupportedDeltaField('text')).toBe(true);
  });

  test('returns false for structural fields', () => {
    for (const f of ['id', 'messageID', 'sessionID', 'type']) {
      expect(isSupportedDeltaField(f)).toBe(false);
    }
  });

  test('returns false for unknown fields', () => {
    expect(isSupportedDeltaField('randomField')).toBe(false);
  });
});

describe('clonePart', () => {
  test('returns deep clone', () => {
    const original = makePart('p1', 'hello');
    const clone = clonePart(original);
    expect(clone).toEqual(original);
    expect(clone).not.toBe(original);
  });

  test('mutating clone does not affect original', () => {
    const original = makePart('p1', 'hello');
    const clone = clonePart(original);
    (clone as Part & { text: string }).text = 'changed';
    expect((original as Part & { text: string }).text).toBe('hello');
  });
});

describe('createReadonlyPartView', () => {
  test('reading properties works normally', () => {
    const view = createReadonlyPartView(makePart('p1', 'hello'));
    expect(view.id).toBe('p1');
    expect((view as Part & { text: string }).text).toBe('hello');
  });

  test('setting a property is silently ignored', () => {
    const view = createReadonlyPartView(makePart('p1', 'hello'));
    (view as Part & { text: string }).text = 'changed';
    expect((view as Part & { text: string }).text).toBe('hello');
  });

  test('deleting a property is silently ignored', () => {
    const view = createReadonlyPartView(makePart('p1', 'hello'));
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete (view as Record<string, unknown>)['text'];
    expect((view as Part & { text: string }).text).toBe('hello');
  });

  test('mutations through the view do not reach the stored part', () => {
    const stored = makePart('p1', 'hello');
    const view = createReadonlyPartView(stored);
    (view as { text: string }).text = 'changed';
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete (view as Record<string, unknown>)['id'];
    expect((stored as Part & { text: string }).text).toBe('hello');
    expect(stored.id).toBe('p1');
    expect((view as { text: string }).text).toBe('hello');
  });
});

describe('createLazyTextPartView', () => {
  test('materializes text only when read and caches it', () => {
    const readText = jest.fn(() => 'materialized');
    const view = createLazyTextPartView(makePart('p1', 'stored'), readText);

    expect(view.id).toBe('p1');
    expect(readText).not.toHaveBeenCalled();
    expect((view as Part & { text: string }).text).toBe('materialized');
    expect(readText).toHaveBeenCalledTimes(1);
    expect((view as Part & { text: string }).text).toBe('materialized');
    expect(readText).toHaveBeenCalledTimes(1);
  });

  test('setting a property is silently ignored and does not reach the stored part', () => {
    const stored = makePart('p1', 'stored');
    const view = createLazyTextPartView(stored, () => 'materialized');

    (view as Part & { text: string }).text = 'changed';
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete (view as Record<string, unknown>)['id'];

    expect((view as Part & { text: string }).text).toBe('materialized');
    expect((stored as Part & { text: string }).text).toBe('stored');
  });

  test('exposes materialized text through property descriptors without eager reads on other keys', () => {
    const readText = jest.fn(() => 'materialized');
    const view = createLazyTextPartView(makePart('p1', 'stored'), readText);

    expect(Object.getOwnPropertyDescriptor(view, 'id')?.value).toBe('p1');
    expect(readText).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(view, 'text')?.value).toBe('materialized');
    expect(readText).toHaveBeenCalledTimes(1);
    expect((view as Part & { text: string }).text).toBe('materialized');
    expect(readText).toHaveBeenCalledTimes(1);
  });

  test('materializes text on a frozen part without violating proxy invariants', () => {
    const frozen = Object.freeze(makePart('p1', 'stored'));
    const readText = jest.fn(() => 'materialized');
    const view = createLazyTextPartView(frozen, readText);

    expect(view.id).toBe('p1');
    expect(readText).not.toHaveBeenCalled();
    expect((view as Part & { text: string }).text).toBe('materialized');
    expect(Object.getOwnPropertyDescriptor(view, 'text')?.value).toBe('materialized');
    expect(readText).toHaveBeenCalledTimes(1);
    expect((frozen as Part & { text: string }).text).toBe('stored');
  });
});

describe('mergePendingPartIds', () => {
  test('merges missing pending ids in sorted order without mutating inputs', () => {
    const stored = ['a', 'c'];
    const pending = new Map<string, unknown>([
      ['d', []],
      ['a', []],
      ['b', []],
    ]);

    const merged = mergePendingPartIds(stored, pending);

    expect(merged).toEqual(['a', 'b', 'c', 'd']);
    expect(merged).not.toBe(stored);
    expect(stored).toEqual(['a', 'c']);
  });

  test('returns a copy even when every pending id is already stored', () => {
    const stored = ['a'];
    const merged = mergePendingPartIds(stored, new Map([['a', []]]));

    expect(merged).toEqual(['a']);
    expect(merged).not.toBe(stored);
  });

  test('returns a copy when there are no pending ids', () => {
    const stored = ['a'];
    const merged = mergePendingPartIds(stored, new Map());

    expect(merged).toEqual(['a']);
    expect(merged).not.toBe(stored);
  });
});

describe('applyTextDeltas', () => {
  test('appends one chunk to existing text', () => {
    const part = makePart('p1', 'hello');
    const result = applyTextDeltas(part, [' world']);
    expect((result as Part & { text: string }).text).toBe('hello world');
  });

  test('joins a batch with a single new part', () => {
    const part = makePart('p1', 'hello');
    const result = applyTextDeltas(part, [' ', 'big', ' world']);
    expect((result as Part & { text: string }).text).toBe('hello big world');
    expect(result).not.toBe(part);
  });

  test('returns the same part when the appended text is empty', () => {
    const part = makePart('p1', 'hello');
    expect(applyTextDeltas(part, [])).toBe(part);
    expect(applyTextDeltas(part, [''])).toBe(part);
    expect(applyTextDeltas(part, ['', ''])).toBe(part);
  });

  test('returns same reference for non-text part', () => {
    const part = { id: 'p1', sessionID: 's', messageID: 'm', type: 'tool' } as Part;
    expect(applyTextDeltas(part, ['delta'])).toBe(part);
  });
});

describe('appendPartTextChunks', () => {
  test('seeds the message with a text part when nothing is stored', () => {
    const result = appendPartTextChunks(undefined, 'msg-1', 'part-1', ['hel', 'lo']);
    expect(result).toEqual([createSeedTextPart('msg-1', 'part-1', 'hello')]);
  });

  test('inserts a new part in id order next to the stored ones', () => {
    const stored = [makePart('a', 'first'), makePart('c', 'third')];
    const result = appendPartTextChunks(stored, 'm', 'b', ['second']);
    expect(result.map(p => p.id)).toEqual(['a', 'b', 'c']);
    expect((result[1] as Part & { text: string }).text).toBe('second');
    expect(stored.map(p => p.id)).toEqual(['a', 'c']);
  });

  test('appends to an existing part without mutating the stored array', () => {
    const existing = makePart('a', 'hel');
    const stored = [existing];
    const result = appendPartTextChunks(stored, 'm', 'a', ['lo']);
    expect(result).not.toBe(stored);
    expect((result[0] as Part & { text: string }).text).toBe('hello');
    expect((existing as Part & { text: string }).text).toBe('hel');
  });

  test('returns the same array when the chunks change nothing', () => {
    const stored = [
      makePart('a', 'text'),
      { id: 'b', sessionID: 's', messageID: 'm', type: 'tool' } as Part,
    ];
    expect(appendPartTextChunks(stored, 'm', 'a', [''])).toBe(stored);
    expect(appendPartTextChunks(stored, 'm', 'b', ['ignored'])).toBe(stored);
  });
});

describe('publishPartsChanged', () => {
  test('invalidates the message snapshot and notifies only its channel', () => {
    const snapshot = new Map<string, readonly ReadonlyPart[] | null>([['msg-1', [makePart('a')]]]);
    const partsCallback = jest.fn();
    const messageCallback = jest.fn();
    const subscribers = createSubscriberRegistry();
    subscribers.subscribe('parts:msg-1', partsCallback);
    subscribers.subscribe('message:msg-1', messageCallback);

    publishPartsChanged(snapshot, subscribers, 'msg-1');

    expect(snapshot.get('msg-1')).toBeNull();
    expect(partsCallback).toHaveBeenCalledTimes(1);
    expect(messageCallback).not.toHaveBeenCalled();
  });
});

describe('createSeedTextPart', () => {
  test('creates a minimal TextPart', () => {
    const part = createSeedTextPart('msg-1', 'part-1', 'content');
    expect(part).toEqual({
      id: 'part-1',
      messageID: 'msg-1',
      sessionID: '',
      type: 'text',
      text: 'content',
    });
  });
});

describe('createSubscriberRegistry', () => {
  test('calls all registered callbacks for matching key', () => {
    const cb1 = jest.fn();
    const cb2 = jest.fn();
    const registry = createSubscriberRegistry();
    registry.subscribe(messageKey('msg-1'), cb1);
    registry.subscribe(messageKey('msg-1'), cb2);
    registry.notify(messageKey('msg-1'));
    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledTimes(1);
  });

  test('no-op for missing key', () => {
    const cb = jest.fn();
    const registry = createSubscriberRegistry();
    registry.subscribe(partsKey('msg-1'), cb);
    registry.notify(messageKey('msg-2'));
    expect(cb).not.toHaveBeenCalled();
  });

  test('no-op for empty registry', () => {
    expect(() => createSubscriberRegistry().notify(messageIdsKey)).not.toThrow();
  });

  test('isolates a throwing callback so other subscribers still run', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const registry = createSubscriberRegistry();
      const survivor = jest.fn();
      registry.subscribe(messageKey('msg-1'), () => {
        throw new Error('subscriber failed');
      });
      registry.subscribe(messageKey('msg-1'), survivor);

      expect(() => registry.notifyMessage('msg-1')).not.toThrow();
      expect(survivor).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('built keys address the channels the registry notifies', () => {
    const registry = createSubscriberRegistry();
    const idsCb = jest.fn();
    const messageCb = jest.fn();
    const partsCb = jest.fn();
    registry.subscribe(messageIdsKey, idsCb);
    registry.subscribe(messageKey('msg-1'), messageCb);
    registry.subscribe(partsKey('msg-1'), partsCb);

    registry.notifyMessageIds();
    registry.notifyMessage('msg-1');
    registry.notifyParts('msg-1');

    expect(idsCb).toHaveBeenCalledTimes(1);
    expect(messageCb).toHaveBeenCalledTimes(1);
    expect(partsCb).toHaveBeenCalledTimes(1);
    registry.notifyMessage('msg-2');
    expect(messageCb).toHaveBeenCalledTimes(1);
  });
});

describe('EMPTY_PARTS', () => {
  test('is a frozen empty array', () => {
    expect(Object.isFrozen(EMPTY_PARTS)).toBe(true);
    expect(EMPTY_PARTS).toHaveLength(0);
  });
});
