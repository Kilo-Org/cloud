import { fetchNativeSnapshot, projectNativeSnapshot } from './native-sync-snapshot';
import { NativeSnapshotBlobCache } from './native-snapshot-blobs';
import {
  readKilo2Messages,
  hasUnresolvedKilo2Assets,
  kilo2MessageFileId,
  kilo2ToolFileId,
  kilo2AssetKey,
} from './kilo2-source-messages';
import {
  kilo2FileContentSchema,
  kilo2MessageSchema,
  kilo2PartId,
  type Kilo2Message,
} from '@kilocode/session-ingest-contracts';

const sessionID = 'ses_native';
const sessionPath = `/v1/sessions/${sessionID}`;
const hash = 'a'.repeat(64);
const nativeSession = {
  id: sessionID,
  origin: { directory: '/workspace' },
  title: 'native',
  time: { created: 1, updated: 2 },
};

function native(id: string, type: string, fields: Record<string, unknown> = {}) {
  return { id, type, time: { created: 1 }, ...fields };
}

function state(revision = 4, position = 20) {
  return {
    version: 1,
    sessionID,
    tenant: { type: 'user', id: 'user_native' },
    deleted: false,
    creatorID: 'user_native',
    sourceID: '00000000-0000-4000-8000-000000000001',
    position,
    revision,
    batches: 1,
    lastReceipt: null,
    usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
    createdAt: 1,
    updatedAt: 2,
  };
}

function pagePath(revision = 4, cursor?: string) {
  return `${sessionPath}/entities?revision=${revision}&limit=100${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
}

function page(entities: unknown[], next: string | null = null, revision = 4, position = 20) {
  return { version: 1, sessionID, revision, position, entities, next };
}

function entity(kind: string, id: string, value: unknown, revision = 4) {
  return { kind, id, revision, value };
}

function envelope(count = 2, through = 20) {
  return entity('message', 'msg_assistant', {
    seq: 7,
    message: native('msg_assistant', 'assistant', { native: { opaque: [null, true] } }),
    parts: { count, through },
  });
}

function part(
  ordinal: number,
  position = 19,
  content: unknown = { type: 'text', text: `${ordinal}` }
) {
  return entity('message-part', `msg_assistant/${ordinal}`, {
    messageID: 'msg_assistant',
    ordinal,
    position,
    part: content,
  });
}

type Step = { path: string; body: unknown; status?: number };

function fakeFetch(steps: Step[]) {
  let index = 0;
  const fetch = jest.fn(async (path: string) => {
    const step = steps[index++];
    if (!step) throw new Error(`Unexpected fetch ${path}`);
    expect(path).toBe(step.path);
    return new Response(JSON.stringify(step.body), {
      status: step.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const request = async <T>(path: string): Promise<T> => {
    const response = await fetch(path);
    const body = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(body.error.message), { code: body.error.code });
    }
    return body as T;
  };
  return { fetch, request };
}

function snapshotFetch(entities: unknown[], position = 20) {
  return fakeFetch([
    { path: sessionPath, body: state(4, position) },
    { path: pagePath(), body: page(entities, null, 4, position) },
  ]);
}

function conflict(path: string): Step {
  return {
    path,
    status: 409,
    body: { error: { code: 'revision_changed', message: 'Restart the read' } },
  };
}

type BlobFetch = jest.Mock<Promise<{ body: unknown; ok: boolean; code?: string }>, [string]>;

/**
 * A fetch double for a single-page snapshot with blob-backed entities. Each
 * distinct blob stays gated on its own release, so tests observe in-flight
 * counts and resume reads one at a time. Behavior is read-only.
 */
function gatedBlobFetch(options: {
  blobs: { hash: string; body?: unknown; failWith?: { code: string; message: string } }[];
  onBlobAsked?: (path: string) => void;
  entities?: unknown[];
  pages?: { path: string; body: unknown }[];
}) {
  const waiting = new Map<string, () => void>();
  const asked = new Set<string>();
  const inFlight = new Set<string>();
  let peak = 0;
  // The first ask of each blob waits for its release so the test can observe
  // the in-flight window. A repeat ask resolves without waiting: bodies are
  // content addressed, so a refetched revision read answers at once (a failed
  // blob succeeds there, as the fresh revision's replacement body would).
  const fetch: BlobFetch = jest.fn(async (path: string) => {
    const blob = options.blobs.find(entry => path === `${sessionPath}/blobs/${entry.hash}`);
    if (!blob) {
      if (path === sessionPath) return { body: state(), ok: true };
      if (options.pages) {
        const match = options.pages.find(item => item.path === path);
        if (!match) throw new Error(`Unexpected fetch ${path}`);
        return { body: match.body, ok: true };
      }
      return { body: page(options.entities ?? defaultBlobEntities(options.blobs)), ok: true };
    }
    options.onBlobAsked?.(path);
    if (asked.has(path)) {
      return { body: blob.body ?? null, ok: true };
    }
    asked.add(path);
    inFlight.add(path);
    peak = Math.max(peak, inFlight.size);
    return new Promise<{ body: unknown; ok: boolean; code?: string }>(resolve => {
      waiting.set(path, () => {
        inFlight.delete(path);
        resolve(
          blob.failWith
            ? { body: null, ok: false, code: blob.failWith.code }
            : { body: blob.body ?? null, ok: true }
        );
      });
    });
  });
  const request = async <T>(path: string): Promise<T> => {
    const response = await fetch(path);
    if (!response.ok) {
      throw Object.assign(new Error('Gated blob failure'), { code: response.code });
    }
    return response.body as T;
  };
  return {
    request,
    fetch,
    release: (hash: string) => waiting.get(`${sessionPath}/blobs/${hash}`)?.(),
    releaseAll: () => [...waiting.values()].forEach(release => release()),
    // Release every wave as soon as it asks, until all blob reads resolve.
    drainAll: async (): Promise<void> => {
      while (asked.size < options.blobs.length || inFlight.size > 0) {
        for (const release of [...waiting.values()]) release();
        await until(() => waiting.size > 0 || asked.size >= options.blobs.length);
      }
    },
    inFlight: () => inFlight.size,
    peak: () => peak,
  };
}

function defaultBlobEntities(blobs: { hash: string; bytes?: number }[]) {
  return blobs.map((entry, index) => ({
    kind: 'instruction-blob',
    id: `instruction-${index}`,
    revision: 4,
    blob: { hash: entry.hash, bytes: entry.bytes ?? 8 },
  }));
}

function hashOf(index: number): string {
  // Blob hashes must be lowercase hex per the wire schema.
  return (index % 16).toString(16).repeat(64);
}

function blobEntity(id: string, blobHash: string, revision = 4) {
  return { kind: 'instruction-blob', id, revision, blob: { hash: blobHash, bytes: 8 } };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Yield microtasks until `done()` holds or the effort bound is reached. */
async function until(done: () => boolean): Promise<void> {
  for (let ticks = 0; ticks < 500 && !done(); ticks++) await Promise.resolve();
}

describe('fetchNativeSnapshot', () => {
  it('pins every page to state and reconstructs numeric, sparse ordinals across lexical pages', async () => {
    const first = part(2, 10, { type: 'reasoning', text: 'first', native: { nil: null } });
    const last = part(10, 19, { type: 'text', text: 'last' });
    const user = entity('message', 'msg_user', {
      seq: 2,
      message: native('msg_user', 'user', { text: 'hello', files: [] }),
    });
    const session = entity('session', sessionID, nativeSession, 1);
    const cursor = 'opaque+/cursor=';
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([envelope(), user, last], cursor) },
      { path: pagePath(4, cursor), body: page([first, session]) },
    ]);

    const result = await fetchNativeSnapshot(request, sessionID);

    expect(result.position).toBe(20);
    expect(result.revision).toBe(4);
    expect(result.entities).toEqual([envelope(), user, last, first, session]);
    expect(result.messages).toEqual([
      { message: native('msg_user', 'user', { text: 'hello', files: [] }), seq: 2 },
      {
        message: native('msg_assistant', 'assistant', {
          native: { opaque: [null, true] },
          content: [
            { type: 'reasoning', text: 'first', native: { nil: null } },
            { type: 'text', text: 'last' },
          ],
        }),
        seq: 7,
        partOrdinals: [2, 10],
      },
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps inline native content and ignores obsolete split parts without an envelope', async () => {
    const content = [{ type: 'text', text: 'inline', native: { nil: null } }];
    const { request } = snapshotFetch([
      entity('message', 'msg_assistant', {
        seq: 0,
        message: native('msg_assistant', 'assistant', { content }),
      }),
      part(2),
    ]);

    expect((await fetchNativeSnapshot(request, sessionID)).messages).toEqual([
      { message: native('msg_assistant', 'assistant', { content }), seq: 0 },
    ]);
  });

  it('excludes content committed after a frozen publication revision', async () => {
    const publishedMessage = entity(
      'message',
      'msg_published',
      { seq: 0, message: native('msg_published', 'user', { text: 'published' }) },
      4
    );
    const publishedPart = entity(
      'message-part',
      'msg_published/0',
      {
        messageID: 'msg_published',
        ordinal: 0,
        position: 1,
        part: { type: 'text', text: 'published' },
      },
      4
    );
    // Committed after publication but with an earlier producer timestamp: the revision decides.
    const lateMessage = entity(
      'message',
      'msg_late',
      {
        seq: 1,
        message: native('msg_late', 'assistant', { text: 'late', time: { created: 1 } }),
      },
      6
    );
    const latePart = entity(
      'message-part',
      'msg_late/0',
      { messageID: 'msg_late', ordinal: 0, position: 2, part: { type: 'text', text: 'late' } },
      6
    );
    // A post-publication rename advances the single session entity, so the frozen read drops it.
    const renamedSession = entity('session', sessionID, { ...nativeSession, title: 'renamed' }, 6);
    const { request } = fakeFetch([
      { path: sessionPath, body: state(6, 2) },
      {
        path: pagePath(6),
        body: page(
          [renamedSession, publishedMessage, publishedPart, lateMessage, latePart],
          null,
          6,
          2
        ),
      },
    ]);

    const snapshot = await fetchNativeSnapshot(
      request,
      sessionID,
      undefined,
      undefined,
      undefined,
      { maxRevision: 4 }
    );

    expect(snapshot.messages.map(item => item.message.id)).toEqual(['msg_published']);
    expect(snapshot.session).toBeUndefined();
    expect(snapshot.entities.every(item => item.revision <= 4)).toBe(true);
  });

  it('retains non-chat native messages and empty user text', async () => {
    const shell = native('msg_shell', 'shell', { command: 'pwd', status: 'completed' });
    const { request } = snapshotFetch([
      entity('message', 'msg_system', {
        seq: 1,
        message: native('msg_system', 'system', { text: 'instructions' }),
      }),
      entity('message', 'msg_user', {
        seq: 0,
        message: native('msg_user', 'user', { text: '' }),
      }),
      entity('message', 'msg_shell', { seq: 2, message: shell }),
    ]);

    expect((await fetchNativeSnapshot(request, sessionID)).messages).toEqual([
      { message: native('msg_user', 'user', { text: '' }), seq: 0 },
      { message: native('msg_system', 'system', { text: 'instructions' }), seq: 1 },
      { message: shell, seq: 2 },
    ]);
  });

  it('accepts an explicitly empty envelope only when no parts exist', async () => {
    const { request } = snapshotFetch([envelope(0)]);
    expect((await fetchNativeSnapshot(request, sessionID)).messages).toEqual([
      {
        message: native('msg_assistant', 'assistant', {
          native: { opaque: [null, true] },
          content: [],
        }),
        seq: 7,
        partOrdinals: [],
      },
    ]);
  });

  it.each<[string, unknown[]]>([
    ['missing part', [envelope(), part(2)]],
    ['extra part', [envelope(1), part(2), part(10)]],
    ['uncaptured frontier', [envelope(2, 21), part(2), part(10)]],
    ['newer part', [envelope(), part(2), part(10, 21)]],
    [
      'deferred part',
      [
        envelope(),
        part(2),
        entity('message-part', 'msg_assistant/10', {
          messageID: 'msg_assistant',
          ordinal: 10,
          position: 19,
          deferred: true,
        }),
      ],
    ],
    [
      'duplicate ordinal',
      [
        envelope(),
        part(2),
        entity('message-part', 'msg_assistant/10', {
          messageID: 'msg_assistant',
          ordinal: 2,
          position: 19,
          part: { type: 'text', text: 'duplicate' },
        }),
      ],
    ],
    ['negative ordinal', [envelope(1), part(-1)]],
    ['fractional ordinal', [envelope(1), part(1.5)]],
    ['negative part position', [envelope(1), part(2, -1)]],
    ['non-object part', [envelope(1), part(2, 19, null)]],
    ['invalid native part', [envelope(1), part(2, 19, { type: 'text', text: 123 })]],
    ['malformed part', [envelope(1), entity('message-part', 'msg_assistant/2', null)]],
    [
      'invalid envelope count',
      [
        entity('message', 'msg_assistant', {
          seq: 7,
          message: native('msg_assistant', 'assistant'),
          parts: { count: 1.5, through: 20 },
        }),
        part(2),
      ],
    ],
    [
      'conflicting inline content',
      [
        entity('message', 'msg_assistant', {
          seq: 7,
          message: native('msg_assistant', 'assistant', { content: [] }),
          parts: { count: 1, through: 20 },
        }),
        part(2),
      ],
    ],
    [
      'assistant missing both content and parts',
      [
        entity('message', 'msg_assistant', {
          seq: 7,
          message: native('msg_assistant', 'assistant'),
        }),
      ],
    ],
  ])(
    'marks %s incomplete without displaying a truncated complete message',
    async (_name, entities) => {
      const { request } = snapshotFetch(entities);
      const result = await fetchNativeSnapshot(request, sessionID);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0]).toMatchObject({
        message: { id: 'msg_assistant', type: 'assistant' },
        seq: 7,
        incomplete: true,
      });
      expect(result.messages[0]?.partOrdinals).toBeUndefined();
    }
  );

  it('uses the snapshot source position, not transcript sequence or replication revision', async () => {
    const { request } = snapshotFetch([envelope(1, 100), part(2, 99)], 100);
    const result = await fetchNativeSnapshot(request, sessionID);
    expect(result).toMatchObject({ position: 100, revision: 4 });
    expect(result.messages[0]).toEqual({
      message: native('msg_assistant', 'assistant', {
        native: { opaque: [null, true] },
        content: [{ type: 'text', text: '2' }],
      }),
      seq: 7,
      partOrdinals: [2],
    });
  });

  it('resolves blob-valued envelopes and parts while retaining portable references', async () => {
    const partHash = 'b'.repeat(64);
    const messageBlob = {
      kind: 'message',
      id: 'msg_assistant',
      revision: 4,
      blob: { hash, bytes: 100 },
    };
    const partBlob = {
      kind: 'message-part',
      id: 'msg_assistant/10',
      revision: 4,
      blob: { hash: partHash, bytes: 100 },
    };
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([messageBlob, partBlob]) },
      { path: `${sessionPath}/blobs/${hash}`, body: envelope(1).value },
      { path: `${sessionPath}/blobs/${partHash}`, body: part(10).value },
    ]);

    const result = await fetchNativeSnapshot(request, sessionID);
    expect(result.entities).toEqual([messageBlob, partBlob]);
    expect(result.messages).toEqual([
      {
        message: native('msg_assistant', 'assistant', {
          native: { opaque: [null, true] },
          content: [{ type: 'text', text: '10' }],
        }),
        seq: 7,
        partOrdinals: [10],
      },
    ]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('fetches shared entity blobs once and does not dereference private asset bytes', async () => {
    const blob = { hash, bytes: 12 };
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      {
        path: pagePath(),
        body: page([
          { kind: 'instruction-blob', id: 'one', revision: 4, blob },
          { kind: 'instruction-blob', id: 'two', revision: 4, blob },
          entity('asset', 'attachment', { blob: { hash: 'c'.repeat(64), bytes: 50 } }),
          {
            kind: 'asset',
            id: 'raw-attachment',
            revision: 4,
            blob: { hash: 'd'.repeat(64), bytes: 50 },
          },
        ]),
      },
      { path: `${sessionPath}/blobs/${hash}`, body: { text: 'instruction' } },
    ]);

    const result = await fetchNativeSnapshot(request, sessionID);
    expect(result.messages).toEqual([]);
    expect(result.entities).toContainEqual({
      kind: 'asset',
      id: 'raw-attachment',
      revision: 4,
      blob: { hash: 'd'.repeat(64), bytes: 50 },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('discards all earlier pages and restarts state on a revision conflict', async () => {
    const obsolete = entity('message', 'msg_old', {
      seq: 0,
      message: native('msg_old', 'user', { text: 'obsolete' }),
    });
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([obsolete], 'next') },
      conflict(pagePath(4, 'next')),
      { path: sessionPath, body: state(5, 21) },
      { path: pagePath(5), body: page([], null, 5, 21) },
    ]);

    expect(await fetchNativeSnapshot(request, sessionID)).toEqual({
      position: 21,
      revision: 5,
      entities: [],
      messages: [],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('restarts if the first page reports a different revision despite its pin', async () => {
    const { request } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([], null, 5, 21) },
      { path: sessionPath, body: state(5, 21) },
      { path: pagePath(5), body: page([], null, 5, 21) },
    ]);
    expect(await fetchNativeSnapshot(request, sessionID)).toMatchObject({
      revision: 5,
      position: 21,
    });
  });

  it('restarts from current state when an old entity blob was reclaimed', async () => {
    const { request } = fakeFetch([
      { path: sessionPath, body: state() },
      {
        path: pagePath(),
        body: page([
          { kind: 'message', id: 'msg_assistant', revision: 4, blob: { hash, bytes: 100 } },
        ]),
      },
      {
        path: `${sessionPath}/blobs/${hash}`,
        status: 404,
        body: { error: { code: 'blob_not_found', message: 'Superseded blob' } },
      },
      { path: sessionPath, body: state(5, 21) },
      { path: pagePath(5), body: page([], null, 5, 21) },
    ]);
    expect(await fetchNativeSnapshot(request, sessionID)).toMatchObject({
      revision: 5,
      messages: [],
    });
  });

  it('bounds revision restarts to three complete attempts', async () => {
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      conflict(pagePath()),
      { path: sessionPath, body: state() },
      conflict(pagePath()),
      { path: sessionPath, body: state() },
      conflict(pagePath()),
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toMatchObject({
      code: 'revision_changed',
    });
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('does not restart unrelated service conflicts', async () => {
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      {
        path: pagePath(),
        status: 409,
        body: { error: { code: 'source_conflict', message: 'Different producer' } },
      },
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toMatchObject({
      code: 'source_conflict',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects deleted state without requesting entities', async () => {
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: { version: 1, sessionID, deleted: true, deletedAt: 2 } },
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toMatchObject({
      code: 'session_deleted',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown[]]>([
    ['unknown entity kind', [entity('unknown', 'item', null)]],
    ['missing value', [{ kind: 'message', id: 'item', revision: 4 }]],
    [
      'conflicting value and blob',
      [{ ...entity('session', 'item', null), blob: { hash, bytes: 10 } }],
    ],
    [
      'invalid blob hash',
      [{ kind: 'session', id: 'item', revision: 4, blob: { hash: 'invalid', bytes: 10 } }],
    ],
    [
      'invalid blob size',
      [{ kind: 'session', id: 'item', revision: 4, blob: { hash, bytes: -1 } }],
    ],
    ['future entity revision', [entity('session', 'item', null, 5)]],
    [
      'duplicate entity identity',
      [entity('session', 'item', null), entity('session', 'item', null)],
    ],
    [
      'native message identity mismatch',
      [
        entity('message', 'wrong', {
          seq: 0,
          message: native('msg_other', 'user', { text: 'no' }),
        }),
      ],
    ],
    [
      'native message missing time',
      [entity('message', 'msg_invalid', { seq: 0, message: { id: 'msg_invalid', type: 'user' } })],
    ],
    [
      'native message invalid file',
      [
        entity('message', 'msg_invalid', {
          seq: 0,
          message: native('msg_invalid', 'user', { files: [{ mime: 'text/plain' }] }),
        }),
      ],
    ],
    ['native session missing origin', [entity('session', sessionID, { id: sessionID })]],
    [
      'native session identity mismatch',
      [entity('session', sessionID, { ...nativeSession, id: 'ses_other' })],
    ],
  ])('rejects %s at the portable boundary', async (_name, entities) => {
    const { request, fetch } = snapshotFetch(entities);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects a page source position from a different snapshot', async () => {
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([], null, 4, 21) },
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow(
      'source position mismatch'
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects cross-session pages rather than accepting their transcript', async () => {
    const { request } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: { ...page([]), sessionID: 'ses_other' } },
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow(
      'session identity mismatch'
    );
  });

  it('rejects repeated cursors rather than looping indefinitely', async () => {
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([entity('session', 'one', null)], 'same') },
      { path: pagePath(4, 'same'), body: page([entity('session', 'two', null)], 'same') },
    ]);
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow('cursor did not advance');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('starts entity blob reads while the next page is still in flight', async () => {
    const firstHash = hashOf(0);
    const secondHash = hashOf(1);
    let firstBlobAsked = false;
    const pageAsked = deferred<void>();
    const releasePage = deferred<void>();
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) return state() as T;
      if (path === pagePath()) {
        return page([blobEntity('first', firstHash)], 'next') as T;
      }
      if (path === pagePath(4, 'next')) {
        pageAsked.resolve();
        await releasePage.promise;
        return page([blobEntity('second', secondHash)], null) as T;
      }
      if (path === `${sessionPath}/blobs/${firstHash}`) {
        firstBlobAsked = true;
        return { text: 'first' } as T;
      }
      if (path === `${sessionPath}/blobs/${secondHash}`) return { text: 'second' } as T;
      throw new Error(`Unexpected fetch ${path}`);
    };
    const pending = fetchNativeSnapshot(request, sessionID);
    await pageAsked.promise;
    await until(() => firstBlobAsked);
    try {
      expect(firstBlobAsked).toBe(true);
    } finally {
      releasePage.resolve();
    }
    const snapshot = await pending;
    expect(snapshot.entities).toHaveLength(2);
  });

  it('bounds and deduplicates entity blobs across pages in first-appearance order', async () => {
    const hashes = Array.from({ length: 6 }, (_, index) => hashOf(index));
    const blobs = hashes.map(hash => ({ hash, body: { text: hash } }));
    const gated = gatedBlobFetch({
      blobs,
      pages: [
        {
          path: pagePath(),
          body: page([blobEntity('p1-a', hashes[0]!), blobEntity('p1-b', hashes[1]!)], 'page-2'),
        },
        {
          path: pagePath(4, 'page-2'),
          body: page(
            [
              blobEntity('p2-a', hashes[2]!),
              blobEntity('p2-b', hashes[0]!),
              blobEntity('p2-c', hashes[3]!),
            ],
            'page-3'
          ),
        },
        {
          path: pagePath(4, 'page-3'),
          body: page([blobEntity('p3-a', hashes[4]!), blobEntity('p3-b', hashes[5]!)], null),
        },
      ],
    });
    const pending = fetchNativeSnapshot(gated.request, sessionID);
    await until(() => gated.inFlight() === 4);
    expect(gated.inFlight()).toBe(4);
    await gated.drainAll();
    const snapshot = await pending;
    expect(gated.peak()).toBe(4);
    expect(snapshot.entities).toHaveLength(7);
    const blobCalls = gated.fetch.mock.calls.filter(([path]) =>
      path.startsWith(`${sessionPath}/blobs/`)
    );
    expect(blobCalls.map(([path]) => path)).toEqual(
      hashes.map(hash => `${sessionPath}/blobs/${hash}`)
    );
  });

  it('does not fetch entity blobs excluded by a frozen publication revision', async () => {
    const includedHash = hashOf(0);
    const excludedHash = hashOf(1);
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state(6, 20) },
      {
        path: pagePath(6),
        body: page(
          [blobEntity('included', includedHash, 4), blobEntity('excluded', excludedHash, 6)],
          null,
          6,
          20
        ),
      },
      { path: `${sessionPath}/blobs/${includedHash}`, body: { text: 'included' } },
    ]);
    const snapshot = await fetchNativeSnapshot(
      request,
      sessionID,
      undefined,
      undefined,
      undefined,
      { maxRevision: 4 }
    );
    expect(snapshot.entities.map(item => item.id)).toEqual(['included']);
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain(
      `${sessionPath}/blobs/${excludedHash}`
    );
  });

  it('fences a late entity blob settlement from a failed attempt', async () => {
    const lateHash = hashOf(0);
    const staleGate = deferred<unknown>();
    const freshGate = deferred<unknown>();
    const attempt2PageEntered = deferred<void>();
    const releaseAttempt2Page = deferred<void>();
    let stateCalls = 0;
    let blobCalls = 0;
    const messageBlob = {
      kind: 'message',
      id: 'msg_fenced',
      revision: 4,
      blob: { hash: lateHash, bytes: 100 },
    };
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) {
        stateCalls++;
        return state(stateCalls === 1 ? 4 : 5) as T;
      }
      if (path === pagePath()) {
        return page([messageBlob], 'next', 4) as T;
      }
      if (path === pagePath(4, 'next')) {
        throw Object.assign(new Error('Restart the read'), { code: 'revision_changed' });
      }
      if (path === pagePath(5)) {
        attempt2PageEntered.resolve();
        await releaseAttempt2Page.promise;
        return page([messageBlob], null, 5) as T;
      }
      if (path === `${sessionPath}/blobs/${lateHash}`) {
        blobCalls++;
        return (blobCalls === 1 ? staleGate.promise : freshGate.promise) as Promise<T>;
      }
      throw new Error(`Unexpected fetch ${path}`);
    };
    const pending = fetchNativeSnapshot(request, sessionID);
    await attempt2PageEntered.promise;
    staleGate.resolve({
      seq: 0,
      message: native('msg_fenced', 'user', { text: 'stale' }),
    });
    await Promise.resolve();
    await Promise.resolve();
    releaseAttempt2Page.resolve();
    await until(() => blobCalls === 2);
    freshGate.resolve({
      seq: 0,
      message: native('msg_fenced', 'user', { text: 'fresh' }),
    });
    const snapshot = await pending;
    expect(blobCalls).toBe(2);
    expect(snapshot.revision).toBe(5);
    expect(snapshot.messages).toEqual([
      { message: native('msg_fenced', 'user', { text: 'fresh' }), seq: 0 },
    ]);
  });

  it('handles in-flight entity blob failures after a fenced attempt', async () => {
    const stale = [deferred<unknown>(), deferred<unknown>()];
    let stateCalls = 0;
    let blobCalls = 0;
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) {
        stateCalls++;
        return state(stateCalls === 1 ? 4 : 5) as T;
      }
      if (path === pagePath()) {
        return page([blobEntity('one', hashOf(0)), blobEntity('two', hashOf(1))], 'next', 4) as T;
      }
      if (path === pagePath(4, 'next')) {
        throw Object.assign(new Error('Restart the read'), { code: 'revision_changed' });
      }
      if (path === pagePath(5)) return page([], null, 5) as T;
      if (path.startsWith(`${sessionPath}/blobs/`))
        return stale[blobCalls++]!.promise as Promise<T>;
      throw new Error(`Unexpected fetch ${path}`);
    };
    const pending = fetchNativeSnapshot(request, sessionID);
    await until(() => blobCalls === 2);
    const snapshot = await pending;
    expect(snapshot.revision).toBe(5);
    stale[0]!.reject(new Error('late blob failure one'));
    stale[1]!.reject(new Error('late blob failure two'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('rejects a pending page when an in-flight entity blob fails', async () => {
    const blobHash = hashOf(0);
    const pageGate = deferred<unknown>();
    const blobGate = deferred<unknown>();
    const pageAsked = deferred<void>();
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) return state() as T;
      if (path === pagePath()) return page([blobEntity('one', blobHash)], 'next') as T;
      if (path === pagePath(4, 'next')) {
        pageAsked.resolve();
        return pageGate.promise as Promise<T>;
      }
      if (path === `${sessionPath}/blobs/${blobHash}`) return blobGate.promise as Promise<T>;
      throw new Error(`Unexpected fetch ${path}`);
    };
    const pending = fetchNativeSnapshot(request, sessionID);
    await pageAsked.promise;
    blobGate.reject(new Error('Blob read failed while the page was pending'));
    await expect(pending).rejects.toThrow('Blob read failed while the page was pending');
    pageGate.reject(new Error('Late page failure'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('rejects circular, sparse, and non-plain JSON values in decoded entity blobs', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const sparse: unknown[] = [];
    sparse.length = 1;
    const shadowedConstructor = Object.create({ inherited: true }) as Record<string, unknown>;
    shadowedConstructor.ok = true;
    Object.defineProperty(shadowedConstructor, 'constructor', {
      value: undefined,
      configurable: true,
      enumerable: false,
      writable: true,
    });
    for (const body of [circular, sparse, shadowedConstructor]) {
      const blobHash = hashOf(0);
      const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
        path: string
      ): Promise<T> => {
        if (path === sessionPath) return state() as T;
        if (path === pagePath()) return page([blobEntity('bad', blobHash)]) as T;
        if (path === `${sessionPath}/blobs/${blobHash}`) return body as T;
        throw new Error(`Unexpected fetch ${path}`);
      };
      await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow(
        'Expected a valid JSON value'
      );
    }
  });

  it('preserves an own __proto__ property when merging contract and source values', async () => {
    const blobHash = hashOf(0);
    const time: Record<string, unknown> = {};
    let reads = 0;
    // Drop `created` after Zod has validated and copied it so the contract
    // gains a key absent from the source and forces a merge copy.
    Object.defineProperty(time, 'created', {
      enumerable: true,
      configurable: true,
      get() {
        reads++;
        if (reads === 3) delete time.created;
        return 1;
      },
    });
    const messageSource: Record<string, unknown> = {
      id: 'msg_proto',
      type: 'assistant',
      time,
    };
    Object.defineProperty(messageSource, '__proto__', {
      value: { marker: 'kept' },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) return state() as T;
      if (path === pagePath()) {
        return page([
          {
            kind: 'message',
            id: 'msg_proto',
            revision: 4,
            blob: { hash: blobHash, bytes: 100 },
          },
        ]) as T;
      }
      if (path === `${sessionPath}/blobs/${blobHash}`) {
        return { seq: 0, message: messageSource } as T;
      }
      throw new Error(`Unexpected fetch ${path}`);
    };
    const snapshot = await fetchNativeSnapshot(request, sessionID);
    const message = snapshot.messages[0]!.message;
    expect(message.time.created).toBe(1);
    expect(Object.getPrototypeOf(message)).toBe(Object.prototype);
    expect(Object.hasOwn(message, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(message, '__proto__')?.value).toEqual({
      marker: 'kept',
    });
  });

  it('rejects a non-finite JSON value in a decoded entity blob', async () => {
    const badHash = hashOf(0);
    const request: Parameters<typeof fetchNativeSnapshot>[0] = async <T>(
      path: string
    ): Promise<T> => {
      if (path === sessionPath) return state() as T;
      if (path === pagePath()) {
        return page([
          {
            kind: 'message',
            id: 'msg_invalid',
            revision: 4,
            blob: { hash: badHash, bytes: 100 },
          },
        ]) as T;
      }
      if (path === `${sessionPath}/blobs/${badHash}`) {
        return {
          seq: 0,
          message: native('msg_invalid', 'user', { text: 'x', metadata: { value: Infinity } }),
        } as T;
      }
      throw new Error(`Unexpected fetch ${path}`);
    };
    await expect(fetchNativeSnapshot(request, sessionID)).rejects.toThrow();
  });

  it('retains stripped nested metadata and rejects transformed content parts', async () => {
    const toolPart = (body: string) => ({
      type: 'tool',
      id: 'tool_read',
      name: 'read',
      state: {
        status: 'error',
        input: { path: 'missing' },
        error: {
          type: 'missing',
          message: 'Not found',
          response: { body, extra: 'kept' },
          extra: 'kept',
        },
      },
    });
    const valid = await fetchNativeSnapshot(
      snapshotFetch([envelope(1), part(0, 19, toolPart('ok'))]).request,
      sessionID
    );
    expect(valid.messages[0]?.incomplete).toBeUndefined();
    expect(valid.messages[0]?.message.content).toEqual([toolPart('ok')]);

    const transformed = await fetchNativeSnapshot(
      snapshotFetch([envelope(1), part(0, 19, toolPart('x'.repeat(4097)))]).request,
      sessionID
    );
    expect(transformed.messages[0]).toMatchObject({ incomplete: true });
  });

  it('reads distinct entity blobs concurrently within the bounded window', async () => {
    const blobs = Array.from({ length: 10 }, (_, index) => ({
      hash: hashOf(index),
      body: { text: `blob-${index}` },
    }));
    const gated = gatedBlobFetch({ blobs });
    const pending = fetchNativeSnapshot(gated.request, sessionID);
    // The read races ahead in 4-wide windows; the gate refills as each wave
    // resolves. Every window saturates the bound, so the request order stays
    // first-appearance order without serializing.
    const saturated = until(() => gated.inFlight() === 4);
    await saturated;
    await gated.drainAll();
    const result = await pending;
    expect(gated.peak()).toBe(4);
    expect(result.messages).toEqual([]);
    // Each distinct blob fetched exactly once, in first-appearance order.
    const blobCalls = gated.fetch.mock.calls.filter(([path]) =>
      path.startsWith(`${sessionPath}/blobs/`)
    );
    expect(blobCalls).toHaveLength(10);
    expect(blobCalls.map(([path]) => path)).toEqual(
      blobs.map(entry => `${sessionPath}/blobs/${entry.hash}`)
    );
  });

  it('reuses settled entity blob reads across a revision restart', async () => {
    const kept = { hash: hashOf(0), body: { text: 'kept' } };
    const reclaimed = {
      hash: hashOf(1),
      failWith: { code: 'blob_not_found', message: 'Superseded' },
    };
    const gated = gatedBlobFetch({ blobs: [kept, reclaimed] });
    const pending = fetchNativeSnapshot(gated.request, sessionID);
    // Drain the window once: kept resolves, reclaimed fails its read.
    await until(() => gated.inFlight() === 2);
    gated.release(hashOf(0));
    await until(() => gated.inFlight() === 1);
    gated.release(hashOf(1));
    const result = await pending;
    // Restart refetched state, page, and only the reclaimed blob.
    expect(gated.fetch.mock.calls.filter(([path]) => path === sessionPath)).toHaveLength(2);
    const keptCalls = gated.fetch.mock.calls.filter(
      ([path]) => path === `${sessionPath}/blobs/${kept.hash}`
    );
    expect(keptCalls).toHaveLength(1);
    expect(gated.peak()).toBeGreaterThan(1);
    expect(result.messages).toEqual([]);
  });

  it('reuses settled attachment blob reads across an asset restart', async () => {
    const keptHash = hashOf(0);
    const failingHash = hashOf(1);
    const message = native('msg_blob_race', 'user', {
      files: [
        { mime: 'image/png', uri: `media:${keptHash}`, source: { type: 'inline' } },
        { mime: 'image/png', uri: `media:${failingHash}`, source: { type: 'inline' } },
      ],
    });
    const entities = [
      entity('message', message.id, { seq: 0, message }),
      entity('asset', 'race-asset-kept', {
        entity: { kind: 'message', id: message.id },
        pointer: '/message/files/0',
        reference: `media:${keptHash}`,
        mime: 'image/png',
        blob: { hash: keptHash, bytes: 3 },
      }),
      entity('asset', 'race-asset-reclaimed', {
        entity: { kind: 'message', id: message.id },
        pointer: '/message/files/1',
        reference: `media:${failingHash}`,
        mime: 'image/png',
        blob: { hash: failingHash, bytes: 3 },
      }),
    ];
    const { request, fetch } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page(entities) },
      { path: sessionPath, body: state(5, 21) },
      { path: pagePath(5), body: page(entities, null, 5, 21) },
    ]);
    const readAsset = jest.fn(
      async (path: string, _advertisedBytes: number, _init?: RequestInit) => {
        if (path === `${sessionPath}/blobs/${failingHash}` && readAsset.mock.calls.length === 2) {
          throw Object.assign(new Error('Reclaimed'), { code: 'blob_not_found' });
        }
        return new Uint8Array([1, 2, 3]).buffer;
      }
    );
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    const keptKey = kilo2AssetKey(kilo2PartId(message.id, 1), `media:${keptHash}`, 'image/png');
    const failingKey = kilo2AssetKey(
      kilo2PartId(message.id, 2),
      `media:${failingHash}`,
      'image/png'
    );
    expect(snapshot.assetURLs?.[keptKey]).toBe('data:image/png;base64,AQID');
    expect(snapshot.assetURLs?.[failingKey]).toBe('data:image/png;base64,AQID');
    // The settled kept read in attempt 1 was not repeated after the restart.
    const keptCalls = readAsset.mock.calls.filter(
      ([path]) => path === `${sessionPath}/blobs/${keptHash}`
    );
    expect(keptCalls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('rejects when a stored attachment read fails with no value', async () => {
    const firstHash = hashOf(0);
    const secondHash = hashOf(1);
    const thirdHash = hashOf(2);
    const hashes = [firstHash, secondHash, thirdHash];
    const message = native('msg_blob_unvalued', 'user', {
      files: hashes.map(hash => ({
        mime: 'image/png',
        uri: `media:${hash}`,
        source: { type: 'inline' },
      })),
    });
    const entities = [
      entity('session', sessionID, nativeSession),
      entity('message', message.id, { seq: 0, message }),
      ...hashes.map((hash, index) =>
        entity('asset', `unvalued-asset-${index}`, {
          entity: { kind: 'message', id: message.id },
          pointer: `/message/files/${index}`,
          reference: `media:${hash}`,
          mime: 'image/png',
          blob: { hash, bytes: 3 },
        })
      ),
    ];
    const { request } = snapshotFetch(entities);
    const readAsset = jest.fn(async (path: string, _advertisedBytes: number) => {
      if (path === `${sessionPath}/blobs/${firstHash}`) throw undefined;
      return new Uint8Array([1, 2, 3]).buffer;
    });
    // A task that rejects with no value must reject the helper, not resolve a sparse result.
    await expect(
      fetchNativeSnapshot(request, sessionID, undefined, readAsset)
    ).rejects.toBeUndefined();
    expect(readAsset.mock.calls.map(([path]) => path)).toEqual([
      `${sessionPath}/blobs/${firstHash}`,
      `${sessionPath}/blobs/${secondHash}`,
    ]);
  });
});

test('cancels a non-cooperative snapshot request and fences its late continuation', async () => {
  const controller = new AbortController();
  let release: (value: unknown) => void = () => {};
  let signal: AbortSignal | null | undefined;
  const request = jest.fn(<T>(_path: string, init?: RequestInit) => {
    signal = init?.signal;
    return new Promise<T>(resolve => {
      release = value => resolve(value as T);
    });
  });
  const pending = fetchNativeSnapshot(
    request as Parameters<typeof fetchNativeSnapshot>[0],
    sessionID,
    controller.signal
  );
  const rejected = expect(pending).rejects.toThrow('canceled');
  controller.abort();
  await rejected;
  release(state());
  await Promise.resolve();
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
});

test('the snapshot deadline covers the entire paginated read', async () => {
  jest.useFakeTimers();
  let signal: AbortSignal | null | undefined;
  let reads = 0;
  const request = jest.fn(<T>(path: string, init?: RequestInit) => {
    signal = init?.signal;
    const body =
      path === sessionPath
        ? state()
        : page([entity('instruction-state', `item-${reads}`, null)], String(reads));
    reads++;
    return new Promise<T>(resolve => {
      setTimeout(() => resolve(body as T), 8000);
    });
  });
  try {
    const pending = fetchNativeSnapshot(
      request as Parameters<typeof fetchNativeSnapshot>[0],
      sessionID
    );
    const rejected = expect(pending).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(120_000);
    await rejected;
    expect(request).toHaveBeenCalledTimes(15);
    expect(signal?.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(15);
  } finally {
    jest.useRealTimers();
  }
});

test('an already canceled snapshot starts no request', async () => {
  const controller = new AbortController();
  controller.abort();
  const request = jest.fn(<T>() => Promise.resolve(undefined as T));
  await expect(
    fetchNativeSnapshot(
      request as Parameters<typeof fetchNativeSnapshot>[0],
      sessionID,
      controller.signal
    )
  ).rejects.toThrow('canceled');
  expect(request).not.toHaveBeenCalled();
});

test('a stalled request ends at its per-request deadline', async () => {
  jest.useFakeTimers();
  const request = jest.fn(<T>() => new Promise<T>(() => {}));
  try {
    const pending = fetchNativeSnapshot(
      request as Parameters<typeof fetchNativeSnapshot>[0],
      sessionID
    );
    const rejected = expect(pending).rejects.toThrow('request timed out');
    await jest.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test('a maximum-size snapshot tolerates 100 milliseconds per serial page', async () => {
  jest.useFakeTimers();
  let start = 0;
  const request = jest.fn(<T>(path: string) => {
    let body: unknown = state();
    if (path !== sessionPath) {
      const entities = Array.from({ length: 100 }, (_, index) =>
        entity('instruction-state', `item-${start + index}`, null)
      );
      start += entities.length;
      body = page(entities, start < 100_000 ? String(start) : null);
    }
    return new Promise<T>(resolve => {
      setTimeout(() => resolve(body as T), 100);
    });
  });
  try {
    const pending = fetchNativeSnapshot(
      request as Parameters<typeof fetchNativeSnapshot>[0],
      sessionID
    );
    await jest.advanceTimersByTimeAsync(100_100);
    expect((await pending).entities).toHaveLength(100_000);
    expect(request).toHaveBeenCalledTimes(1001);
  } finally {
    jest.useRealTimers();
  }
}, 30_000);

describe('canonical native snapshot projection', () => {
  it('preserves full native values and shares the Cloud history projection after reconstruction', async () => {
    const model = { providerID: 'kilo', id: 'native-model', native: { variant: 'opaque' } };
    const session = {
      ...nativeSession,
      origin: { directory: '/workspace', subpath: 'native', projectID: 'project_native' },
      model,
      native: { sessionMetadata: true },
    };
    const projectedSession = { ...session, location: { directory: session.origin.directory } };
    const mediaHash = 'e'.repeat(64);
    const messages: Kilo2Message[] = [
      {
        id: 'msg_user',
        type: 'user',
        time: { created: 1 },
        text: 'files',
        files: [
          { mime: 'text/plain', name: 'inline.txt', data: 'aGVsbG8=', source: { type: 'inline' } },
          {
            mime: 'image/png',
            name: 'remote.png',
            data: '',
            source: { type: 'uri', uri: 'https://fixture.invalid/image.png' },
          },
        ],
      },
      {
        id: 'msg_assistant',
        type: 'assistant',
        time: { created: 2, completed: 3, native: 'preserved' },
        model,
        agent: 'plan',
        cost: 0.25,
        finish: 'stop',
        tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } },
        content: [
          { type: 'reasoning', text: 'thinking', time: { created: 2, completed: 3 } },
          { type: 'text', text: 'answer', native: { nested: [null, true] } },
          {
            type: 'tool',
            id: 'tool_shell',
            name: 'shell',
            time: { created: 2, ran: 2, completed: 3 },
            state: {
              status: 'completed',
              input: { command: 'pwd' },
              metadata: { native: true },
              content: [{ type: 'text', text: '/workspace' }],
            },
          },
          {
            type: 'tool',
            id: 'tool_read',
            name: 'read',
            state: {
              status: 'error',
              input: { path: 'missing' },
              error: { type: 'missing', message: 'Not found' },
            },
          },
          {
            type: 'tool',
            id: 'tool_subagent',
            name: 'subagent',
            state: {
              status: 'running',
              input: { agent: 'explore' },
              metadata: { sessionID: 'ses_child' },
            },
          },
        ],
        native: { messageMetadata: 'retained' },
      },
      {
        id: 'msg_compaction',
        type: 'compaction',
        time: { created: 4 },
        status: 'completed',
        summary: 'summary',
        content: [{ type: 'text', text: 'detail' }],
      },
      { id: 'msg_synthetic', type: 'synthetic', time: { created: 5 }, text: 'continue' },
      { id: 'msg_pending', type: 'compaction', time: { created: 6 }, status: 'pending' },
      {
        id: 'msg_aborted',
        type: 'assistant',
        time: { created: 7, completed: 8 },
        content: [],
        error: { type: 'aborted', message: 'Interrupted' },
      },
      { id: 'msg_shell', type: 'shell', time: { created: 9 }, command: 'pwd' },
      { id: 'msg_empty', type: 'user', time: { created: 10 }, text: '' },
      {
        id: 'msg_media_user',
        type: 'user',
        time: { created: 11 },
        text: 'image',
        files: [
          {
            mime: 'image/png',
            name: 'image.png',
            uri: `media:${mediaHash}`,
            source: { type: 'inline' },
          },
        ],
      },
      {
        id: 'msg_remote_result',
        type: 'assistant',
        time: { created: 12, completed: 13 },
        content: [
          { type: 'text', text: 'fetched' },
          {
            type: 'tool',
            id: 'tool_remote',
            name: 'read',
            state: {
              status: 'completed',
              input: { path: '/workspace' },
              content: [
                { type: 'file', uri: 'https://fixture.invalid/image.png', mime: 'image/png' },
              ],
            },
          },
        ],
      },
    ];
    const entities = messages
      .flatMap((message, seq) => {
        if (message.id !== 'msg_assistant')
          return [entity('message', message.id, { seq, message })];
        const { content = [], ...header } = message;
        return [
          entity('message', message.id, {
            seq,
            message: header,
            parts: { count: content.length, through: 20 },
          }),
          ...content
            .map((part, ordinal) =>
              entity('message-part', `${message.id}/${ordinal * 2}`, {
                messageID: message.id,
                ordinal: ordinal * 2,
                position: 19,
                part,
              })
            )
            .reverse(),
        ];
      })
      .reverse();
    const sessionBlob = { kind: 'session', id: sessionID, revision: 4, blob: { hash, bytes: 100 } };
    // The same inline asset mapping shape the dedicated attachment tests use.
    const mediaAsset = entity('asset', 'media-user-image', {
      entity: { kind: 'message', id: 'msg_media_user' },
      pointer: '/message/files/0',
      reference: `media:${mediaHash}`,
      blob: { hash: mediaHash, bytes: 3 },
      mime: 'image/png',
    });
    const { request } = fakeFetch([
      { path: sessionPath, body: state() },
      { path: pagePath(), body: page([...entities, sessionBlob, mediaAsset]) },
      { path: `${sessionPath}/blobs/${hash}`, body: session },
    ]);
    const readAsset = jest.fn(async (path: string) => {
      expect(path).toBe(`${sessionPath}/blobs/${mediaHash}`);
      return new Uint8Array([1, 2, 3]).buffer;
    });
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    expect(snapshot.session).toEqual(session);
    expect(snapshot.session).not.toHaveProperty('location');
    expect(snapshot.messages.map(item => item.message)).toEqual(messages);
    expect(snapshot.messages[1]?.partOrdinals).toEqual([0, 2, 4, 6, 8]);
    expect(snapshot.entities).toContainEqual(sessionBlob);

    const projection = projectNativeSnapshot(snapshot);
    // An absolute remote reference is never fetched on purpose, so only its file part is
    // withheld: the message still projects, and the transcript is NOT reported incomplete
    // for it because that reference was never expected from content storage.
    expect(projection).toEqual({
      session: projectedSession,
      position: 20,
      revision: 4,
      messages: readKilo2Messages(projectedSession, messages, {
        assetURLs: snapshot.assetURLs,
      }),
      incompleteMessageIDs: [],
    });
    // A shell record has no display part of its own, so it is absent from the
    // projection for the same reason it always was.
    expect(projection.messages.map(message => message.info.id)).toEqual(
      messages.filter(message => message.type !== 'shell').map(message => message.id)
    );
    expect(JSON.stringify(projection.messages)).not.toContain('https://fixture.invalid/image.png');
    // Empty bytes are absent bytes: the header-only file has no part at all, and the
    // sibling file with real bytes keeps its own part and id.
    const userParts = projection.messages[0]?.parts ?? [];
    expect(userParts.filter(part => part.type === 'file')).toEqual([
      expect.objectContaining({
        id: kilo2PartId('msg_user', 1),
        type: 'file',
        mime: 'text/plain',
        url: 'data:text/plain;base64,aGVsbG8=',
      }),
    ]);
    expect(
      userParts.some(part => part.type === 'file' && part.url === 'data:image/png;base64,')
    ).toBe(false);
    expect(projection.messages[1]?.info).toMatchObject({
      parentID: 'msg_user',
      cost: 0.25,
      tokens: messages[1]?.tokens,
    });
    expect(projection.messages[1]?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool',
          tool: 'bash',
          state: expect.objectContaining({ status: 'completed', output: '/workspace' }),
        }),
        expect.objectContaining({
          type: 'tool',
          tool: 'read',
          state: expect.objectContaining({ status: 'error', error: 'Not found' }),
        }),
        expect.objectContaining({
          type: 'tool',
          tool: 'task',
          state: expect.objectContaining({ input: { agent: 'explore', subagent_type: 'explore' } }),
        }),
      ])
    );
    expect(projection.messages[2]?.info).toMatchObject({ summary: true });
    expect(projection.messages[2]?.parts[0]).toMatchObject({ type: 'compaction' });
    expect(projection.messages[4]?.info).toMatchObject({ id: 'msg_pending' });
    expect(projection.messages[5]?.info).toMatchObject({ error: { name: 'MessageAbortedError' } });
    expect(
      projection.messages.find(message => message.info.id === 'msg_media_user')?.parts[1]
    ).toEqual(
      expect.objectContaining({
        id: kilo2PartId('msg_media_user', 1),
        type: 'file',
        mime: 'image/png',
        url: 'data:image/png;base64,AQID',
      })
    );
    // The remote-reference message now displays; only its unusable file part is missing.
    expect(
      projection.messages
        .find(message => message.info.id === 'msg_remote_result')
        ?.parts.filter(part => part.type === 'file')
    ).toEqual([]);
  });

  it('parses completed tool file entries once per message across snapshot guards and projection', () => {
    const message: Kilo2Message = {
      id: 'msg_single_parse',
      type: 'assistant',
      time: { created: 1, completed: 2 },
      content: [
        {
          type: 'tool',
          id: 'call_single_parse',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            content: [
              { type: 'file', uri: 'data:image/png;base64,AQID', mime: 'image/png' },
              {
                type: 'file',
                uri: 'data:application/pdf;base64,JVBERg==',
                mime: 'application/pdf',
              },
            ],
          },
        },
      ],
    };
    const snapshot = {
      position: 20,
      revision: 4,
      session: nativeSession,
      messages: [{ seq: 1, message }],
      entities: [],
    };
    const parse = jest.spyOn(kilo2FileContentSchema, 'safeParse');
    try {
      const projection = projectNativeSnapshot(snapshot);
      expect(projection.messages[0]?.parts.filter(part => part.type === 'file')).toHaveLength(2);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  it('retains incomplete native metadata but does not project it as an empty complete answer', async () => {
    const message = {
      id: 'msg_assistant',
      type: 'assistant',
      time: { created: 1, completed: 2 },
      cost: 0.5,
      native: { retained: true },
      content: [{ type: 'text', text: 'conflicting' }],
    };
    const { request } = snapshotFetch([
      entity('session', sessionID, nativeSession),
      entity('message', message.id, { seq: 1, message, parts: { count: 1, through: 20 } }),
      part(2),
    ]);
    const snapshot = await fetchNativeSnapshot(request, sessionID);
    expect(snapshot.messages).toEqual([{ message, seq: 1, incomplete: true }]);
    expect(projectNativeSnapshot(snapshot)).toMatchObject({
      position: 20,
      revision: 4,
      messages: [],
      incompleteMessageIDs: ['msg_assistant'],
    });
  });

  it('distinguishes an empty uploaded session from absent native session metadata', async () => {
    const missing = snapshotFetch([]);
    const pending = await fetchNativeSnapshot(missing.request, sessionID);
    expect(pending.session).toBeUndefined();
    expect(() => projectNativeSnapshot(pending)).toThrow('no session metadata');
    const empty = snapshotFetch([entity('session', sessionID, nativeSession)]);
    expect(projectNativeSnapshot(await fetchNativeSnapshot(empty.request, sessionID))).toEqual({
      session: { ...nativeSession, location: { directory: nativeSession.origin.directory } },
      position: 20,
      revision: 4,
      messages: [],
      incompleteMessageIDs: [],
    });
  });
});

describe('native user file display fallbacks', () => {
  const session = {
    id: sessionID,
    location: { directory: '/workspace' },
    time: { created: 1, updated: 2 },
  };

  it('emits a part only for bytes or an inline source uri, keyed to the file index', () => {
    const message = kilo2MessageSchema.parse({
      id: 'msg_fallback_files',
      type: 'user',
      time: { created: 1 },
      text: 'attached',
      files: [
        {
          mime: 'text/plain',
          name: 'inline.txt',
          data: '',
          source: { type: 'uri', uri: 'data:text/plain;base64,aGVsbG8=' },
        },
        {
          mime: 'image/png',
          name: 'remote.png',
          data: '',
          source: { type: 'uri', uri: 'https://example.test/image.png' },
        },
        { mime: 'image/png', name: 'empty.png', data: '', source: { type: 'inline' } },
        {
          mime: 'image/png',
          name: 'inline-source.png',
          data: '',
          source: { type: 'uri', uri: 'data:image/png;base64,AQID' },
        },
      ],
    });
    // Empty bytes are absent bytes: files 1 and 2 emit no part, and skipping them
    // leaves the surviving parts on their own file indexes.
    expect(readKilo2Messages(session, [message])[0]?.parts).toMatchObject([
      { id: kilo2PartId(message.id, 0), type: 'text', text: 'attached' },
      {
        id: kilo2PartId(message.id, 1),
        type: 'file',
        mime: 'text/plain',
        filename: 'inline.txt',
        url: 'data:text/plain;base64,aGVsbG8=',
      },
      {
        id: kilo2PartId(message.id, 4),
        type: 'file',
        mime: 'image/png',
        filename: 'inline-source.png',
        url: 'data:image/png;base64,AQID',
      },
    ]);
  });

  it('emits no part for an empty-bytes media reference, and still reports it as recoverable', () => {
    const message = kilo2MessageSchema.parse({
      id: 'msg_empty_media',
      type: 'user',
      time: { created: 1 },
      files: [
        { mime: 'image/png', data: '', uri: `media:${'a'.repeat(64)}`, source: { type: 'inline' } },
      ],
    });
    // Empty bytes are absent bytes, so the reference is a real position: it waits on
    // recovery, and the display gate omits the message until then, so no text is shown.
    expect(hasUnresolvedKilo2Assets(message)).toBe(true);
    expect(readKilo2Messages(session, [message])[0]?.parts).toMatchObject([
      { id: kilo2PartId(message.id, 0), type: 'text' },
    ]);
    // Once that reference is authorized, its bytes are the display: the empty `data:` never
    // becomes a zero-byte file, and the authorized mapping still renders a part.
    const id = kilo2MessageFileId(message.id, 0);
    const url = 'data:image/png;base64,AQID';
    expect(
      readKilo2Messages(session, [message], {
        assetURLs: { [kilo2AssetKey(id, `media:${'a'.repeat(64)}`, 'image/png')]: url },
      })[0]?.parts
    ).toMatchObject([
      { id: kilo2PartId(message.id, 0), type: 'text' },
      { id, type: 'file', url },
    ]);
  });
});

describe('authorized native snapshot attachments', () => {
  const mediaHash = 'c'.repeat(64);
  const pdfHash = 'd'.repeat(64);
  const storedUser = {
    id: 'msg_media_user',
    type: 'user',
    time: { created: 1 },
    text: 'inspect',
    files: [
      {
        mime: 'image/png',
        name: 'image.png',
        uri: `media:${mediaHash}`,
        source: { type: 'inline' },
      },
    ],
  };
  const userEntity = entity('message', storedUser.id, { seq: 0, message: storedUser });
  function asset(
    id: string,
    kind: string,
    owner: string,
    pointer: string,
    reference: string,
    blobHash: string,
    bytes: number,
    mime: string
  ) {
    return entity('asset', id, {
      entity: { kind, id: owner },
      pointer,
      reference,
      blob: { hash: blobHash, bytes },
      mime,
    });
  }
  const userMapping = asset(
    'user-image',
    'message',
    storedUser.id,
    '/message/files/0',
    `media:${mediaHash}`,
    mediaHash,
    3,
    'image/png'
  );

  // Mirrors BASE64_CHUNK_BYTES in native-sync-snapshot.ts: the largest multiple
  // of 3 that fills one 0x8000-byte 8-bit string step.
  const BASE64_CHUNK_BYTES = 0x8000 - (0x8000 % 3);
  const streamHash = 'f'.repeat(64);
  const streamUser = {
    ...storedUser,
    id: 'msg_media_stream',
    files: [
      {
        mime: 'image/png',
        name: 'image.png',
        uri: `media:${streamHash}`,
        source: { type: 'inline' },
      },
    ],
  };

  function bytePattern(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index++) bytes[index] = index % 251;
    return bytes;
  }

  /** Resolve one stored user attachment of `bytes` and return its data URL. */
  async function streamUserAssetURL(bytes: Uint8Array): Promise<string | undefined> {
    const { request } = snapshotFetch([
      entity('message', streamUser.id, { seq: 0, message: streamUser }),
      asset(
        'stream-image',
        'message',
        streamUser.id,
        '/message/files/0',
        `media:${streamHash}`,
        streamHash,
        bytes.byteLength,
        'image/png'
      ),
    ]);
    const readAsset = jest.fn(async (path: string, advertisedBytes: number) => {
      expect(path).toBe(`${sessionPath}/blobs/${streamHash}`);
      expect(advertisedBytes).toBe(bytes.byteLength);
      // Hand over a fresh buffer: the encoder must own the bytes it reads.
      const buffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buffer).set(bytes);
      return buffer;
    });
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    expect(readAsset).toHaveBeenCalledTimes(1);
    return snapshot.assetURLs?.[
      kilo2AssetKey(kilo2PartId(streamUser.id, 1), `media:${streamHash}`, 'image/png')
    ];
  }

  it('base64-encodes a multi-chunk attachment byte-identically to the canonical encoder', async () => {
    // One full chunk plus two bytes: the encoder has to join chunks and pad the
    // final one (the total is not a multiple of 3).
    const bytes = bytePattern(BASE64_CHUNK_BYTES + 2);
    expect(bytes.byteLength).toBeGreaterThan(BASE64_CHUNK_BYTES);
    expect(bytes.byteLength % 3).not.toBe(0);

    expect(await streamUserAssetURL(bytes)).toBe(
      `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
    );
  });

  it.each([0, 1, 2, 3, BASE64_CHUNK_BYTES])(
    'base64-encodes a %i-byte attachment byte-identically to the canonical encoder',
    async length => {
      const bytes = bytePattern(length);
      expect(await streamUserAssetURL(bytes)).toBe(
        `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
      );
    }
  );

  it('accepts stored media without invented inline data and resolves exact authorized user/tool positions', async () => {
    const toolPart = {
      type: 'tool',
      id: 'tool_media',
      name: 'read',
      state: {
        status: 'completed',
        input: { path: '/synthetic' },
        content: [
          { type: 'text', text: 'image and document' },
          { type: 'file', mime: 'image/png', name: 'image.png', uri: `media:${mediaHash}` },
          {
            type: 'file',
            mime: 'application/pdf',
            name: 'result.pdf',
            uri: '/synthetic/result.pdf',
          },
          {
            type: 'file',
            mime: 'image/png',
            name: 'inline.png',
            uri: 'data:image/png;base64,BAU=',
          },
        ],
      },
    };
    const assistantID = 'msg_media_assistant';
    const { request } = snapshotFetch([
      entity('session', sessionID, nativeSession),
      userEntity,
      entity('message', assistantID, {
        seq: 1,
        message: native(assistantID, 'assistant'),
        parts: { count: 1, through: 20 },
      }),
      entity('message-part', `${assistantID}/7`, {
        messageID: assistantID,
        ordinal: 7,
        position: 19,
        part: toolPart,
      }),
      userMapping,
      asset(
        'tool-image',
        'message-part',
        `${assistantID}/7`,
        '/part/state/content/1',
        `media:${mediaHash}`,
        mediaHash,
        3,
        'image/png'
      ),
      asset(
        'tool-pdf',
        'message-part',
        `${assistantID}/7`,
        '/part/state/content/2',
        '/synthetic/result.pdf',
        pdfHash,
        4,
        'application/pdf'
      ),
    ]);
    const readAsset = jest.fn(async (path: string, _advertisedBytes: number) => {
      if (path === `${sessionPath}/blobs/${mediaHash}`) return new Uint8Array([1, 2, 3]).buffer;
      if (path === `${sessionPath}/blobs/${pdfHash}`)
        return new Uint8Array([37, 80, 68, 70]).buffer;
      throw new Error(`Unexpected binary route ${path}`);
    });
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    expect(snapshot.messages[0]?.message).toEqual(storedUser);
    expect(snapshot.messages[0]?.message.files?.[0]).not.toHaveProperty('data');
    expect(snapshot.messages[1]?.message.content).toEqual([toolPart]);
    expect(snapshot.messages[1]?.partOrdinals).toEqual([7]);
    expect(readAsset.mock.calls.map(([path, bytes]) => [path, bytes])).toEqual([
      [`${sessionPath}/blobs/${mediaHash}`, 3],
      [`${sessionPath}/blobs/${pdfHash}`, 4],
    ]);
    const projection = projectNativeSnapshot(snapshot);
    expect(projection.messages[0]?.parts[1]).toMatchObject({
      id: kilo2PartId(storedUser.id, 1),
      type: 'file',
      mime: 'image/png',
      url: 'data:image/png;base64,AQID',
    });
    const tool = projection.messages[1]?.parts[0];
    expect(tool).toMatchObject({
      type: 'tool',
      state: {
        status: 'completed',
        output: 'image and document',
      },
    });
    expect(projection.messages[1]?.parts.slice(1)).toMatchObject([
      {
        id: kilo2ToolFileId(assistantID, 0, 1),
        type: 'file',
        mime: 'image/png',
        url: 'data:image/png;base64,AQID',
      },
      {
        id: kilo2ToolFileId(assistantID, 0, 2),
        type: 'file',
        mime: 'application/pdf',
        url: 'data:application/pdf;base64,JVBERg==',
      },
      {
        id: kilo2ToolFileId(assistantID, 0, 3),
        type: 'file',
        mime: 'image/png',
        url: 'data:image/png;base64,BAU=',
      },
    ]);
  });

  // The broken attachment has its own message so each case only ever mismatches its
  // own mapping; the seeded valid message keeps a resolvable sibling in the same read.
  const brokenHash = 'e'.repeat(64);
  const brokenUser = {
    id: 'msg_media_broken',
    type: 'user',
    time: { created: 2 },
    text: 'broken',
    files: [
      {
        mime: 'image/png',
        name: 'broken.png',
        uri: `media:${brokenHash}`,
        source: { type: 'inline' },
      },
    ],
  };
  const brokenEntity = entity('message', brokenUser.id, { seq: 1, message: brokenUser });
  const siblingKey = kilo2AssetKey(
    kilo2PartId(storedUser.id, 1),
    `media:${mediaHash}`,
    'image/png'
  );
  const brokenKey = kilo2AssetKey(
    kilo2PartId(brokenUser.id, 1),
    `media:${brokenHash}`,
    'image/png'
  );

  it.each<[string, unknown[]]>([
    ['missing mapping', []],
    [
      'wrong pointer',
      [
        asset(
          'bad',
          'message',
          brokenUser.id,
          '/message/files/1',
          `media:${brokenHash}`,
          brokenHash,
          3,
          'image/png'
        ),
      ],
    ],
    [
      'wrong owner',
      [
        asset(
          'bad',
          'message',
          'msg_other',
          '/message/files/0',
          `media:${brokenHash}`,
          brokenHash,
          3,
          'image/png'
        ),
      ],
    ],
    [
      'wrong reference',
      [
        asset(
          'bad',
          'message',
          brokenUser.id,
          '/message/files/0',
          '/somewhere',
          brokenHash,
          3,
          'image/png'
        ),
      ],
    ],
    [
      'wrong MIME',
      [
        asset(
          'bad',
          'message',
          brokenUser.id,
          '/message/files/0',
          `media:${brokenHash}`,
          brokenHash,
          3,
          'application/pdf'
        ),
      ],
    ],
    // The resolver requires the mapping MIME to match the file's own type, so a mapping
    // that states none cannot be bound to this attachment.
    [
      'absent MIME',
      [
        entity('asset', 'bad', {
          entity: { kind: 'message', id: brokenUser.id },
          pointer: '/message/files/0',
          reference: `media:${brokenHash}`,
          blob: { hash: brokenHash, bytes: 3 },
        }),
      ],
    ],
    [
      'wrong content address',
      [
        asset(
          'bad',
          'message',
          brokenUser.id,
          '/message/files/0',
          `media:${brokenHash}`,
          pdfHash,
          3,
          'image/png'
        ),
      ],
    ],
  ])('withholds %s while the rest of the transcript stays readable', async (_name, mappings) => {
    const { request } = snapshotFetch([
      entity('session', sessionID, nativeSession),
      userEntity,
      userMapping,
      brokenEntity,
      ...mappings,
    ]);
    const readAsset = jest.fn(async (path: string) =>
      path === `${sessionPath}/blobs/${mediaHash}`
        ? new Uint8Array([1, 2, 3]).buffer
        : Promise.reject(new Error(`Unexpected binary route ${path}`))
    );
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    // Both messages stay in the snapshot: an unbound reference withholds only its bytes.
    expect(snapshot.messages.map(item => item.message.id)).toEqual([storedUser.id, brokenUser.id]);
    // The valid sibling resolves from its own authorized mapping ...
    expect(snapshot.assetURLs?.[siblingKey]).toBe('data:image/png;base64,AQID');
    expect(projectNativeSnapshot(snapshot).messages[0]?.parts[1]).toMatchObject({
      id: kilo2PartId(storedUser.id, 1),
      type: 'file',
      mime: 'image/png',
      url: 'data:image/png;base64,AQID',
    });
    // ... while the broken reference gets no URL and is reported as unavailable.
    expect(snapshot.assetURLs?.[brokenKey]).toBeUndefined();
    expect(snapshot.unavailableAssetKeys).toEqual([brokenKey]);
    // The broken message still displays its text, with only the unusable file withheld.
    expect(projectNativeSnapshot(snapshot).messages[1]?.parts).toMatchObject([
      { id: kilo2PartId(brokenUser.id, 0), type: 'text', text: 'broken' },
    ]);
    expect(readAsset.mock.calls.map(([path]) => path)).toEqual([
      `${sessionPath}/blobs/${mediaHash}`,
    ]);
  });

  it('rejects asset mappings that disagree about a blob size before any read', async () => {
    const secondUser = {
      ...storedUser,
      id: 'msg_media_user_2',
    };
    const conflicting = asset(
      'conflicting',
      'message',
      secondUser.id,
      '/message/files/0',
      `media:${mediaHash}`,
      mediaHash,
      9,
      'image/png'
    );
    const { request } = snapshotFetch([
      userEntity,
      userMapping,
      entity('message', secondUser.id, { seq: 1, message: secondUser }),
      conflicting,
    ]);
    const readAsset = jest.fn(async () => new Uint8Array([1, 2, 3]).buffer);
    await expect(fetchNativeSnapshot(request, sessionID, undefined, readAsset)).rejects.toThrow(
      'disagree about blob size'
    );
    expect(readAsset).not.toHaveBeenCalled();
  });

  it('does not reinterpret tool input or metadata strings as downloadable files', async () => {
    const { request } = snapshotFetch([
      entity('message', 'msg_no_files', {
        seq: 0,
        message: native('msg_no_files', 'assistant', {
          content: [
            {
              type: 'tool',
              id: 'tool_input',
              name: 'read',
              state: {
                status: 'completed',
                input: { uri: `media:${mediaHash}` },
                metadata: { type: 'file', uri: `media:${mediaHash}`, mime: 'image/png' },
                content: [{ type: 'text', text: 'no attachments' }],
              },
            },
          ],
        }),
      }),
    ]);
    const readAsset = jest.fn(async () => new ArrayBuffer(0));
    const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
    expect(snapshot.assetURLs).toBeUndefined();
    expect(readAsset).not.toHaveBeenCalled();
  });

  it('requires an authorized binary reader and checks the advertised byte length', async () => {
    const noReader = snapshotFetch([userEntity, userMapping]);
    await expect(fetchNativeSnapshot(noReader.request, sessionID)).rejects.toMatchObject({
      code: 'native_asset_reader_required',
    });
    const wrongSize = snapshotFetch([userEntity, userMapping]);
    await expect(
      fetchNativeSnapshot(
        wrongSize.request,
        sessionID,
        undefined,
        async () => new Uint8Array([1]).buffer
      )
    ).rejects.toMatchObject({ code: 'blob_hash_mismatch' });
  });

  it('cancels non-cooperative private asset reads under the snapshot deadline', async () => {
    const { request } = snapshotFetch([userEntity, userMapping]);
    const controller = new AbortController();
    let signal: AbortSignal | null | undefined;
    let release: (bytes: ArrayBuffer) => void = () => {};
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const readAsset = jest.fn((_path: string, _advertisedBytes: number, init?: RequestInit) => {
      signal = init?.signal;
      markStarted();
      // Match the native ES2022/Hermes target, which lacks Promise.withResolvers.
      return new Promise<ArrayBuffer>(resolve => {
        release = resolve;
      });
    });
    const pending = fetchNativeSnapshot(request, sessionID, controller.signal, readAsset);
    await started;
    expect(readAsset).toHaveBeenCalledTimes(1);
    const rejected = expect(pending).rejects.toThrow('canceled');
    controller.abort();
    await rejected;
    expect(signal?.aborted).toBe(true);
    release(new Uint8Array([1, 2, 3]).buffer);
    await Promise.resolve();
    expect(readAsset).toHaveBeenCalledTimes(1);
  });

  it('validates stored references and native tool files at the shared boundary', () => {
    expect(kilo2MessageSchema.parse(storedUser).files?.[0]).toEqual(storedUser.files[0]);
    expect(
      kilo2MessageSchema.safeParse({
        ...storedUser,
        files: [{ ...storedUser.files[0], uri: 'media:not-a-content-address' }],
      }).success
    ).toBe(false);
    expect(
      kilo2MessageSchema.safeParse(
        native('msg_invalid_file', 'assistant', {
          content: [
            {
              type: 'tool',
              state: {
                status: 'completed',
                input: {},
                content: [{ type: 'file', uri: 'data:image/png;base64,AQID' }],
              },
            },
          ],
        })
      ).success
    ).toBe(false);
  });
});

describe('retained native attachment bodies', () => {
  const messageID = 'msg_media_cache';
  /** One user message with a stored attachment for each index, all at `bytes` advertised bytes. */
  function mediaSnapshot(indexes: number[], bytes = 3): unknown[] {
    const files = indexes.map(index => ({
      mime: 'image/png',
      name: `image-${index}.png`,
      uri: `media:${hashOf(index)}`,
      source: { type: 'inline' },
    }));
    return [
      entity('message', messageID, {
        seq: 0,
        message: { id: messageID, type: 'user', time: { created: 1 }, text: 'inspect', files },
      }),
      ...indexes.map((index, position) =>
        entity('asset', `asset-${index}`, {
          entity: { kind: 'message', id: messageID },
          pointer: `/message/files/${position}`,
          reference: `media:${hashOf(index)}`,
          mime: 'image/png',
          blob: { hash: hashOf(index), bytes },
        })
      ),
    ];
  }
  /** The `data:` URL each attachment of `indexes` resolves to, keyed by its asset identity. */
  function expectedURLs(indexes: number[], bytes = 3): Record<string, string> {
    const bytesValue = new Uint8Array(bytes).fill(1);
    const url = `data:image/png;base64,${Buffer.from(bytesValue).toString('base64')}`;
    return Object.fromEntries(
      indexes.map((index, position) => [
        kilo2AssetKey(kilo2PartId(messageID, position + 1), `media:${hashOf(index)}`, 'image/png'),
        url,
      ])
    );
  }
  /** A binary reader that answers the authorized byte count with a fixed body. */
  function reader(): jest.Mock<Promise<ArrayBuffer>, [string, number]> {
    return jest.fn(async (_path: string, bytes: number) => new Uint8Array(bytes).fill(1).buffer);
  }
  /** Read `indexes` once, asserting every attachment resolved to its expected `data:` URL. */
  async function readAssets(
    indexes: number[],
    bytes: number,
    readAsset: jest.Mock<Promise<ArrayBuffer>, [string, number]>,
    cache?: NativeSnapshotBlobCache
  ): Promise<void> {
    const snapshot = await fetchNativeSnapshot(
      snapshotFetch(mediaSnapshot(indexes, bytes)).request,
      sessionID,
      undefined,
      readAsset,
      cache
    );
    expect(snapshot.assetURLs).toEqual(expectedURLs(indexes, bytes));
  }

  it('answers a later read of the same session from the cache without downloading again', async () => {
    const cache = new NativeSnapshotBlobCache(1024);
    const readAsset = reader();
    await readAssets([0, 1], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(2);
    await readAssets([0, 1], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(2);
  });

  it('downloads again on a later read of the same session without a cache', async () => {
    const readAsset = reader();
    await readAssets([0, 1], 3, readAsset);
    await readAssets([0, 1], 3, readAsset);
    expect(readAsset).toHaveBeenCalledTimes(4);
  });

  it('resolves a snapshot larger than the cache budget and reuses its own bodies across a retry', async () => {
    // Each entry costs 4 * 2 + (10 + 64) * 2 = 156 bytes, its body text plus its keys. Against
    // a 320-byte budget the cache holds two of the three, so only this call's own settled bodies
    // keep the final asset loop answerable.
    const cache = new NativeSnapshotBlobCache(320);
    const entities = mediaSnapshot([0, 1, 2]);
    const readAsset = reader();
    await readAssets([0, 1, 2], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(3);
    // The budget held two bodies, so a second call re-downloads only the evicted oldest one.
    await readAssets([0, 1, 2], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(4);

    // Within one call, a retry reuses every body the earlier attempt settled. A budget that
    // holds a single 156-byte entry keeps this independent of the shared cache: attempt two must
    // serve two bodies from the call's own store and read only the one that failed.
    let failed = false;
    const retrying = jest.fn(async (path: string, bytes: number) => {
      if (!failed && path.endsWith(hashOf(2))) {
        failed = true;
        throw Object.assign(new Error('Reclaimed'), { code: 'blob_not_found' });
      }
      return new Uint8Array(bytes).fill(1).buffer;
    });
    const resolved = await fetchNativeSnapshot(
      fakeFetch([
        { path: sessionPath, body: state() },
        { path: pagePath(), body: page(entities) },
        { path: sessionPath, body: state() },
        { path: pagePath(), body: page(entities) },
      ]).request,
      sessionID,
      undefined,
      retrying,
      new NativeSnapshotBlobCache(156)
    );
    expect(resolved.assetURLs).toEqual(expectedURLs([0, 1, 2]));
    // Two bodies settled before the failure; only the reclaimed one is read a second time.
    const asked = (index: number) =>
      retrying.mock.calls.filter(([path]) => path.endsWith(hashOf(index))).length;
    expect([asked(0), asked(1), asked(2)]).toEqual([1, 1, 2]);

    // A budget below one retained entry (156 bytes here) keeps nothing, so each call reads all
    // three again.
    const tiny = new NativeSnapshotBlobCache(155);
    const again = reader();
    await readAssets([0, 1, 2], 3, again, tiny);
    await readAssets([0, 1, 2], 3, again, tiny);
    expect(again).toHaveBeenCalledTimes(6);
  });

  it('reports the oldest attachments past the byte budget as unavailable', async () => {
    const bytes = 8 * 1024 * 1024;
    const indexes = Array.from({ length: 9 }, (_, index) => index);
    const cache = new NativeSnapshotBlobCache(1024 * 1024);
    // Eight maximum-size bodies fill the 64 MiB budget. The cache answers them with short
    // stand-in bodies, so only the oldest attachment could need a download.
    for (const index of indexes.slice(1))
      cache.write(sessionID, hashOf(index), { bytes, base64: 'AQEB' });
    const readAsset = reader();
    const snapshot = await fetchNativeSnapshot(
      snapshotFetch(mediaSnapshot(indexes, bytes)).request,
      sessionID,
      undefined,
      readAsset,
      cache
    );
    const keys = Object.keys(expectedURLs(indexes));
    expect(readAsset).not.toHaveBeenCalled();
    expect(Object.keys(snapshot.assetURLs ?? {})).toEqual(keys.slice(1));
    expect(snapshot.unavailableAssetKeys).toEqual(keys.slice(0, 1));
  });

  it('evicts the oldest retained body so re-reading it downloads again', async () => {
    // A 156-byte budget holds exactly one retained entry, keys included.
    const cache = new NativeSnapshotBlobCache(156);
    const readAsset = reader();
    await readAssets([0], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(1);
    // A second body evicts the first.
    await readAssets([1], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(2);
    // The evicted body is downloaded again.
    await readAssets([0], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(3);
  });

  it('does not serve a retained body whose advertised size changed', async () => {
    const cache = new NativeSnapshotBlobCache(1024);
    const readAsset = reader();
    await readAssets([0], 3, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(1);
    await readAssets([0], 4, readAsset, cache);
    expect(readAsset).toHaveBeenCalledTimes(2);
  });
});

it('restarts the revision-pinned read when an authorized attachment blob was reclaimed', async () => {
  const mediaHash = 'e'.repeat(64);
  const message = native('msg_blob_race', 'user', {
    files: [{ mime: 'image/png', uri: `media:${mediaHash}`, source: { type: 'inline' } }],
  });
  const entities = [
    entity('message', message.id, { seq: 0, message }),
    entity('asset', 'race-asset', {
      entity: { kind: 'message', id: message.id },
      pointer: '/message/files/0',
      reference: `media:${mediaHash}`,
      mime: 'image/png',
      blob: { hash: mediaHash, bytes: 3 },
    }),
  ];
  const { request, fetch } = fakeFetch([
    { path: sessionPath, body: state() },
    { path: pagePath(), body: page(entities) },
    { path: sessionPath, body: state(5, 21) },
    { path: pagePath(5), body: page(entities, null, 5, 21) },
  ]);
  const readAsset = jest
    .fn(
      async (_path: string, _advertisedBytes: number, _init?: RequestInit) =>
        new Uint8Array([1, 2, 3]).buffer
    )
    .mockRejectedValueOnce(Object.assign(new Error('Reclaimed'), { code: 'blob_not_found' }));
  const snapshot = await fetchNativeSnapshot(request, sessionID, undefined, readAsset);
  expect(snapshot).toMatchObject({ revision: 5, position: 21 });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(readAsset).toHaveBeenCalledTimes(2);
});
