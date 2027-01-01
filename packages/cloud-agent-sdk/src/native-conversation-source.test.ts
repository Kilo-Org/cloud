import { kilo2FileContentSchema } from '@kilocode/session-ingest-contracts';
import { kilo2AssetKey, kilo2ToolFileId, readKilo2Messages } from './kilo2-source-messages';
import { applyNativeEvent, applyNativeSessionEvent } from './native-conversation-reducer';
import {
  clearNativeConversationProjectionCache,
  readNativeConversation,
  reduceNativePendingRequests,
  retryableGapCount,
} from './native-conversation-source';
import type { NativeEvent, NativeSessionState } from './native-sync';
import type { NativeSnapshotMessage } from './native-sync-snapshot';

const session = {
  id: 'ses_native',
  origin: { directory: '/owned/project' },
  agent: 'build',
  model: { id: 'model', providerID: 'kilo' },
  time: { created: 1, updated: 2 },
};
const state: NativeSessionState = {
  session,
  snapshot: { position: 1, revision: 1 },
  messages: [],
  connection: 'connected',
  runnerConnected: true,
  events: [],
  pending: { permissions: [], questions: [], unreadableQuestions: [], unreadablePermissions: [] },
  commands: {},
};
function frame(type: string, data: Record<string, unknown>, seq = 10): NativeEvent {
  return {
    v: 1,
    channel: 'events',
    seq,
    from: 'runner',
    at: seq + 100,
    type,
    body: {
      syncPosition: seq,
      data: {
        id: `evt_${seq}`,
        created: seq,
        type,
        metadata: { trace: { retained: true } },
        data: { sessionID: session.id, ...data },
      },
    },
  };
}
function start(messages: NativeSnapshotMessage[] = []) {
  return applyNativeEvent(
    messages,
    frame('session.step.started', {
      assistantMessageID: 'msg_answer',
      started: 4,
      agent: 'plan',
      model: { providerID: 'vendor', id: 'model', variant: 'high', metadata: { raw: true } },
    })
  );
}

test('native snapshots use the exact Cloud projector for files, errors, costs, metadata and message order', () => {
  const projectedSession = { ...session, location: { directory: session.origin.directory } };
  const user: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_user',
      type: 'user',
      text: 'Read this',
      time: { created: 1 },
      metadata: { nested: { private: 'retained' } },
      files: [
        { mime: 'image/png', data: 'aW1hZ2U=', name: 'inline.png', source: { type: 'inline' } },
        // A legal native user file: inline bytes plus a source reference. The bytes are
        // the display, so the reference beside them never becomes one.
        {
          mime: 'text/plain',
          data: 'aGVsbG8=',
          name: 'uri.txt',
          source: { type: 'uri', uri: 'https://example.test/file.txt' },
        },
      ],
    },
  };
  const answer: NativeSnapshotMessage = {
    seq: 2,
    message: {
      id: 'msg_answer',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      cost: 1.25,
      tokens: { input: 4, output: 5, reasoning: 6, cache: { read: 7, write: 8 } },
      error: { type: 'provider.error', message: 'Specific provider failure' },
      content: [
        {
          type: 'reasoning',
          text: 'Considering',
          time: { created: 2, completed: 3 },
          native: { nested: ['kept'] },
        },
        {
          type: 'tool',
          id: 'call',
          name: 'shell',
          state: {
            status: 'error',
            input: { command: 'false' },
            error: { type: 'tool.error', message: 'Exit code 1' },
            metadata: { retained: { exact: true } },
          },
        },
        { type: 'text', text: 'Failed' },
      ],
    },
  };
  const messages = [user, answer];
  const result = readNativeConversation({ ...state, messages });
  // Native values stay exactly as received; only the display is gated.
  expect(result.nativeMessages).toBe(messages);
  expect(result.nativeMessages.map(item => item.message.id)).toEqual(['msg_user', 'msg_answer']);
  expect(result.session).toBe(session);
  expect(result.messages).toEqual(
    readKilo2Messages(
      projectedSession,
      messages.map(item => item.message)
    )
  );
  expect(result.messages.map(item => item.info.id)).toEqual(['msg_user', 'msg_answer']);
  // Both files are legal native user files, so both display; the one that carries
  // inline bytes displays those bytes rather than its source reference.
  expect(result.messages[0]?.parts).toMatchObject([
    { type: 'text' },
    { type: 'file', url: 'data:image/png;base64,aW1hZ2U=' },
    { type: 'file', url: 'data:text/plain;base64,aGVsbG8=' },
  ]);
  expect(JSON.stringify(result.messages)).not.toContain('https://example.test/file.txt');
  expect(result.incompleteMessageIDs).toEqual([]);
  expect(result.error).toBeUndefined();
  expect(result.messages[1]?.info).toMatchObject({
    cost: 1.25,
    tokens: answer.message.tokens,
    error: { data: { message: 'Specific provider failure' } },
  });
  expect(result.messages[1]?.parts[1]).toMatchObject({
    type: 'tool',
    tool: 'bash',
    state: { status: 'error', error: 'Exit code 1' },
  });
});

test('live per-kind ordinals preserve interleaved text/reasoning/tools, terminal metadata and completion', () => {
  let messages = start();
  const apply = (type: string, data: Record<string, unknown>, seq: number) => {
    messages = applyNativeEvent(
      messages,
      frame(type, { assistantMessageID: 'msg_answer', ...data }, seq)
    );
  };
  apply('session.reasoning.started', { ordinal: 0, native: { thinking: 'first' } }, 11);
  apply('session.reasoning.delta', { ordinal: 0, delta: 'think' }, 12);
  apply(
    'session.reasoning.ended',
    { ordinal: 0, text: 'thinking', native: { thinking: 'complete' } },
    13
  );
  apply('session.text.started', { ordinal: 0 }, 14);
  apply('session.text.delta', { ordinal: 0, delta: 'Before' }, 15);
  apply('session.tool.input.started', { id: 'call', name: 'shell' }, 16);
  apply('session.tool.input.delta', { id: 'call', delta: '{"command":' }, 17);
  expect(readNativeConversation({ ...state, messages }).messages[0]?.parts[2]).toMatchObject({
    type: 'tool',
    state: { status: 'pending', raw: '{"command":' },
  });
  apply('session.tool.input.ended', { id: 'call', text: '{"command":"pwd"}' }, 18);
  apply(
    'session.tool.called',
    { id: 'call', input: { command: 'pwd' }, executed: true, native: { call: { token: 'kept' } } },
    19
  );
  apply(
    'session.tool.progress',
    { id: 'call', metadata: { ephemeral: 'must not leak into terminal state' } },
    20
  );
  apply(
    'session.tool.success',
    {
      id: 'call',
      executed: false,
      content: [
        { type: 'text', text: '/owned/project' },
        { type: 'file', mime: 'image/png', uri: 'data:image/png;base64,cmF3LWZpbGU=' },
      ],
      metadata: { terminal: 'authoritative' },
      native: { result: { kept: true } },
    },
    21
  );
  apply('session.text.started', { ordinal: 1 }, 22);
  apply('session.text.ended', { ordinal: 1, text: 'After', native: { final: 'raw' } }, 23);
  const tokens = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } };
  apply(
    'session.step.ended',
    {
      finish: 'stop',
      rawFinish: 'native-stop',
      native: { response: { raw: 'kept' } },
      cost: 1.5,
      tokens,
      snapshot: 'snapshot-end',
    },
    24
  );
  const canonical = messages[0]?.message;
  expect(canonical).toMatchObject({
    time: { created: 4, completed: 24 },
    cost: 1.5,
    tokens,
    rawFinish: 'native-stop',
    native: { response: { raw: 'kept' } },
    metadata: { trace: { retained: true } },
    model: { metadata: { raw: true } },
  });
  expect(canonical?.content?.map(part => part.type)).toEqual(['reasoning', 'text', 'tool', 'text']);
  expect(canonical?.content?.[2]).toMatchObject({
    executed: true,
    time: { created: 16, ran: 19, completed: 21 },
    native: { call: { token: 'kept' }, result: { kept: true } },
    state: {
      status: 'completed',
      metadata: { terminal: 'authoritative' },
      content: [{ type: 'text' }, { type: 'file', uri: 'data:image/png;base64,cmF3LWZpbGU=' }],
    },
  });
  expect(canonical?.content?.[2]?.state?.metadata).not.toHaveProperty('ephemeral');
  const display = readNativeConversation({ ...state, messages }).messages[0];
  expect(display?.parts.map(part => part.type)).toEqual([
    'reasoning',
    'text',
    'tool',
    'file',
    'text',
  ]);
  expect(display?.parts[3]).toMatchObject({
    type: 'file',
    mime: 'image/png',
    url: 'data:image/png;base64,cmF3LWZpbGU=',
  });
  expect(display?.info).toMatchObject({ time: { created: 4, completed: 24 }, cost: 1.5, tokens });
});

test('failed tools and messages retain errors and retry restart clears only native reset fields', () => {
  let messages = start();
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.input.started',
      { assistantMessageID: 'msg_answer', id: 'call', name: 'shell' },
      11
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.failed',
      {
        assistantMessageID: 'msg_answer',
        id: 'call',
        executed: false,
        error: { type: 'denied', message: 'Permission denied' },
        content: [{ type: 'text', text: 'denial detail' }],
        metadata: { terminal: true },
      },
      12
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.step.failed',
      {
        assistantMessageID: 'msg_answer',
        error: { type: 'provider.error', message: 'Provider unavailable', status: 503 },
        native: { details: 'preserved' },
      },
      13
    )
  );
  expect(readNativeConversation({ ...state, messages }).messages[0]).toMatchObject({
    info: { error: { data: { message: 'Provider unavailable' } }, time: { completed: 13 } },
    parts: [{ type: 'tool', state: { status: 'error', error: 'Permission denied' } }],
  });
  const restarted = start(messages)[0]?.message;
  expect(restarted?.error).toBeUndefined();
  expect(restarted?.time.completed).toBeUndefined();
  expect(restarted?.content?.[0]?.state?.error?.message).toBe('Permission denied');
});

test('incomplete native values never become a complete empty transcript and resets/errors remain visible', () => {
  const messages = start().map(item => ({ ...item, incomplete: true }));
  const before = readNativeConversation({ ...state, messages });
  expect(before.messages).toEqual([]);
  expect(before.incompleteMessageIDs).toEqual(['msg_answer']);
  expect(before.recoveryGaps).toBe(1);
  expect(before.error).toBeUndefined();
  const after = applyNativeEvent(
    messages,
    frame('session.message.content.updated', {
      messageID: 'msg_answer',
      content: [{ type: 'text', text: 'Partial but not proved complete' }],
    })
  );
  expect(readNativeConversation({ ...state, messages: after }).incompleteMessageIDs).toEqual([
    'msg_answer',
  ]);
  expect(readNativeConversation({ ...state, messages, error: 'Replay reset required' }).error).toBe(
    'Replay reset required'
  );
  expect(readNativeConversation({ ...state, session: undefined }).error).toContain(
    'no session metadata'
  );
  expect(
    readNativeConversation({ ...state, connection: 'disconnected', error: 'forbidden' }).error
  ).toBe('forbidden');
  // A projection failure is a real error and charges no gap count: Retry
  // cannot fill parts a broken projection dropped, so the count stays at the
  // genuinely incomplete identities. The split lives in retryableGapCount —
  // the projector's throws are unreachable through this boundary (the
  // unresolved-asset filter subsumes them), so the helper is pinned directly.
  expect(
    retryableGapCount(
      [
        {
          seq: 1,
          incomplete: true,
          message: { id: 'msg_a', type: 'assistant', time: { created: 1 } },
        },
      ],
      ['msg_b'],
      new Set(['msg_c']),
      true
    )
  ).toBe(2);
  expect(retryableGapCount([], undefined, new Set(['msg_c']), true)).toBe(0);
  expect(
    retryableGapCount(
      [
        {
          seq: 1,
          incomplete: true,
          message: { id: 'msg_a', type: 'assistant', time: { created: 1 } },
        },
      ],
      ['msg_b'],
      new Set(['msg_c']),
      false
    )
  ).toBe(3);
});

test('authoritative content replacement retains metadata and resets only obsolete source ordinals', () => {
  const messages = start().map(item => ({ ...item, partOrdinals: [2, 10] }));
  const replaced = applyNativeEvent(
    messages,
    frame('session.message.content.updated', {
      messageID: 'msg_answer',
      content: [{ type: 'text', text: 'replacement' }],
    })
  );
  const delta = applyNativeEvent(
    replaced,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: '!' })
  );
  expect(delta[0]?.message.content?.[0]?.text).toBe('replacement!');
  expect(delta[0]?.message['metadata']).toEqual(messages[0]?.message['metadata']);
  expect(delta[0]?.partOrdinals).toBeUndefined();
});

test('pending inventory, full permission/form metadata and settlements survive arbitrarily many diagnostic events', () => {
  let pending = reduceNativePendingRequests(state.pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        permissions: [
          { requestID: 'existing', tool: 'shell', summary: 'Run tests', extra: { kept: true } },
        ],
        questions: [],
      },
    },
  });
  pending = reduceNativePendingRequests(
    pending,
    frame('permission.asked', {
      id: 'live',
      action: 'edit',
      resources: ['file'],
      metadata: { source: { kept: true } },
    })
  );
  pending = reduceNativePendingRequests(
    pending,
    frame('form.created', {
      form: {
        id: 'question',
        title: 'Choose',
        metadata: { kind: 'question', tool: { id: 'call', messageID: 'msg_answer' } },
        fields: [{ type: 'string', key: 'q', custom: true, metadata: { kept: true } }],
      },
    })
  );
  pending = reduceNativePendingRequests(
    pending,
    frame('permission.replied', { requestID: 'existing' })
  );
  for (let index = 0; index < 1000; index++)
    pending = reduceNativePendingRequests(
      pending,
      frame('session.text.delta', { delta: 'text' }, index)
    );
  expect(pending.permissions).toMatchObject([{ id: 'live', metadata: { source: { kept: true } } }]);
  expect(pending.questions).toMatchObject([
    { id: 'question', metadata: { tool: { id: 'call' } }, fields: [{ metadata: { kept: true } }] },
  ]);
  pending = reduceNativePendingRequests(pending, frame('form.cancelled', { id: 'question' }));
  expect(pending.questions).toEqual([]);
  pending = reduceNativePendingRequests(pending, {
    ...frame('remote.state', {}),
    body: { pending: { permissions: [], questions: [] } },
  });
  expect(pending).toEqual({
    permissions: [],
    questions: [],
    unreadableQuestions: [],
    unreadablePermissions: [],
  });
});

test.each(['session.text.delta', 'session.reasoning.delta', 'session.tool.input.delta'])(
  'non-pending streaming %s returns pending without reading event.body or enumerating records',
  type => {
    const pending = state.pending;
    let bodyReads = 0;
    let ownKeysCalls = 0;
    const body = new Proxy(
      {},
      {
        ownKeys(target) {
          ownKeysCalls++;
          return Reflect.ownKeys(target);
        },
      }
    );
    const event = {
      ...frame(type, {}),
      get body() {
        bodyReads++;
        return body;
      },
    } as NativeEvent;
    expect(reduceNativePendingRequests(pending, event)).toBe(pending);
    expect(bodyReads).toBe(0);
    expect(ownKeysCalls).toBe(0);
  }
);

test.each([
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
])('malformed %s envelopes leave pending unchanged', type => {
  const pending = state.pending;
  for (const body of [
    undefined,
    null,
    {},
    { data: null },
    { data: { data: null } },
    { data: { data: [] } },
  ]) {
    const event = { ...frame(type, {}), body } as unknown as NativeEvent;
    expect(reduceNativePendingRequests(pending, event)).toBe(pending);
  }
});

test.each([null, {}, { pending: null }, { pending: { permissions: [] } }])(
  'clears stale controls when authoritative inventory is unreadable: %j',
  body => {
    const pending = {
      permissions: [{ id: 'stale', action: 'edit', resources: ['file'] }],
      questions: [{ id: 'stale-question', metadata: { kind: 'question' as const }, fields: [] }],
      unreadableQuestions: [{ requestId: 'stale-unreadable-question' }],
      unreadablePermissions: [{ requestId: 'stale-unreadable' }],
    };
    expect(reduceNativePendingRequests(pending, { ...frame('remote.state', {}), body })).toEqual({
      permissions: [],
      questions: [],
      unreadableQuestions: [],
      unreadablePermissions: [],
    });
  }
);

test('readable inventory entries survive beside an unreadable one, whose notice names only its request', () => {
  const pending = reduceNativePendingRequests(state.pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        permissions: [
          { requestID: 'first', tool: 'shell', summary: 'Run tests' },
          { requestID: 'unreadable', tool: 'unknown', summary: 3 },
          { requestID: 'second', tool: 'edit', summary: 'Write file' },
        ],
        questions: [
          { requestID: 'asked', fields: [{ type: 'string', key: 'q' }] },
          { requestID: 'broken', fields: 'not an array' },
        ],
      },
    },
  });
  expect(pending.permissions.map(item => item.id)).toEqual(['first', 'second']);
  expect(pending.permissions).toMatchObject([
    { id: 'first', action: 'shell', resources: ['Run tests'] },
    { id: 'second', action: 'edit', resources: ['Write file'] },
  ]);
  expect(pending.unreadablePermissions).toEqual([{ requestId: 'unreadable' }]);
  expect(pending.unreadableQuestions).toEqual([{ requestId: 'broken' }]);
  expect(pending.questions.map(item => item.id)).toEqual(['asked']);
  expect(pending.questions).toMatchObject([{ id: 'asked', metadata: { kind: 'question' } }]);
});

test('an unreadable inventory permission with no readable identity is dropped without a notice', () => {
  const pending = reduceNativePendingRequests(state.pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        permissions: [
          { tool: 'shell', summary: 'Run tests' },
          { requestID: '', tool: 'shell' },
        ],
        questions: [{ requestID: '', fields: [{ type: 'string', key: 'q' }] }],
      },
    },
  });
  expect(pending.permissions).toEqual([]);
  expect(pending.unreadableQuestions).toEqual([]);
  expect(pending.unreadablePermissions).toEqual([]);
  expect(pending.questions).toEqual([]);
});

test('two unreadable inventory entries naming one request yield a single notice', () => {
  const pending = reduceNativePendingRequests(state.pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        permissions: [
          { requestID: 'twice', tool: 'shell' },
          { requestID: 'twice', tool: 'edit' },
        ],
      },
    },
  });
  expect(pending.permissions).toEqual([]);
  expect(pending.unreadablePermissions).toEqual([{ requestId: 'twice' }]);
});

test('an inventory question with no fields is a notice, not a card with nothing to answer', () => {
  const pending = reduceNativePendingRequests(state.pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        questions: [
          { requestID: 'empty', fields: [] },
          { requestID: 'answered', fields: [{ type: 'string', key: 'q' }] },
        ],
      },
    },
  });
  expect(pending.questions.map(item => item.id)).toEqual(['answered']);
  expect(pending.unreadableQuestions).toEqual([{ requestId: 'empty' }]);
  // The inventory is authoritative: a card an earlier frame showed for the
  // same id does not survive the frame that cannot describe its fields.
  const stale = {
    ...pending,
    questions: [
      ...pending.questions,
      { id: 'empty', metadata: { kind: 'question' as const }, fields: [] },
    ],
  };
  const rebuilt = reduceNativePendingRequests(stale, {
    ...frame('remote.state', {}, 11),
    body: { pending: { questions: [{ requestID: 'empty', fields: [] }] } },
  });
  expect(rebuilt.questions).toEqual([]);
  expect(rebuilt.unreadableQuestions).toEqual([{ requestId: 'empty' }]);
});

test('an inventory rebuilds unreadable notices from its own contents', () => {
  const pending = {
    permissions: [],
    questions: [],
    unreadableQuestions: [{ requestId: 'settled' }, { requestId: 'now-readable' }],
    unreadablePermissions: [{ requestId: 'settled' }, { requestId: 'now-readable' }],
  };
  const next = reduceNativePendingRequests(pending, {
    ...frame('remote.state', {}),
    body: {
      pending: {
        permissions: [
          { requestID: 'now-readable', tool: 'shell', summary: 'Run tests' },
          { requestID: 'still-unreadable', tool: 'shell' },
        ],
        questions: [
          { requestID: 'now-readable', fields: [{ type: 'string', key: 'q' }] },
          { requestID: 'still-unreadable', fields: [{ type: 'string', key: 'q' }, 3] },
        ],
      },
    },
  });
  expect(next.permissions.map(item => item.id)).toEqual(['now-readable']);
  expect(next.unreadablePermissions).toEqual([{ requestId: 'still-unreadable' }]);
  expect(next.questions.map(item => item.id)).toEqual(['now-readable']);
  expect(next.unreadableQuestions).toEqual([{ requestId: 'still-unreadable' }]);
});

test('an inventory that omits questions keeps the readable permissions it lists', () => {
  const pending = {
    permissions: [],
    questions: [{ id: 'stale', metadata: { kind: 'question' as const }, fields: [] }],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  const next = reduceNativePendingRequests(pending, {
    ...frame('remote.state', {}),
    body: { pending: { permissions: [{ requestID: 'listed', tool: 'shell', summary: 'Run' }] } },
  });
  expect(next.permissions.map(item => item.id)).toEqual(['listed']);
  expect(next.questions).toEqual([]);
});

test('reports a malformed live permission by identity and keeps valid pending requests', () => {
  const pending = {
    permissions: [{ id: 'current', action: 'edit', resources: ['file'] }],
    questions: [],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  expect(
    reduceNativePendingRequests(
      pending,
      frame('permission.asked', { id: 'invalid', action: 'shell' })
    )
  ).toEqual({
    permissions: [{ id: 'current', action: 'edit', resources: ['file'] }],
    questions: [],
    unreadableQuestions: [],
    unreadablePermissions: [{ requestId: 'invalid' }],
  });
  expect(
    reduceNativePendingRequests(
      pending,
      frame('permission.asked', { action: 'shell', resources: ['file'] })
    )
  ).toBe(pending);
});

test('unreadable permission notices replace cards, clear on reply and yield to a readable request', () => {
  const pending = {
    permissions: [{ id: 'current', action: 'edit', resources: ['file'] }],
    questions: [],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  let next = reduceNativePendingRequests(
    pending,
    frame('permission.asked', { id: 'perm-1', action: 'shell' })
  );
  next = reduceNativePendingRequests(next, frame('permission.asked', { id: 'perm-2' }));
  expect(next.permissions).toEqual([{ id: 'current', action: 'edit', resources: ['file'] }]);
  expect(next.unreadablePermissions).toEqual([{ requestId: 'perm-1' }, { requestId: 'perm-2' }]);
  expect(
    reduceNativePendingRequests(next, frame('permission.replied', { requestID: 'perm-1' }))
      .unreadablePermissions
  ).toEqual([{ requestId: 'perm-2' }]);
  const readable = reduceNativePendingRequests(
    next,
    frame('permission.asked', { id: 'perm-2', action: 'shell', resources: ['build'] })
  );
  expect(readable.unreadablePermissions).toEqual([{ requestId: 'perm-1' }]);
  expect(readable.permissions).toMatchObject([
    { id: 'current' },
    { id: 'perm-2', action: 'shell', resources: ['build'] },
  ]);
  const replaced = reduceNativePendingRequests(
    pending,
    frame('permission.asked', { id: 'current', action: 'shell' })
  );
  expect(replaced.permissions).toEqual([]);
  expect(replaced.unreadablePermissions).toEqual([{ requestId: 'current' }]);
  // A replayed request keeps its place: the list is oldest first.
  expect(
    reduceNativePendingRequests(next, frame('permission.asked', { id: 'perm-1' }))
      .unreadablePermissions
  ).toEqual([{ requestId: 'perm-1' }, { requestId: 'perm-2' }]);
});

const emptyPending = {
  permissions: [],
  questions: [],
  unreadableQuestions: [],
  unreadablePermissions: [],
};

test('replayed permissions keep their card in place and a new request appends at the tail', () => {
  let next = reduceNativePendingRequests(
    emptyPending,
    frame('permission.asked', { id: 'perm-1', action: 'shell', resources: ['build'] })
  );
  next = reduceNativePendingRequests(
    next,
    frame('permission.asked', { id: 'perm-2', action: 'edit', resources: ['file'] })
  );
  // The wrapper replays its pending list after a snapshot: the first request
  // keeps the head of the oldest-first list and its card.
  const replayed = reduceNativePendingRequests(
    next,
    frame('permission.asked', { id: 'perm-1', action: 'shell', resources: ['build again'] })
  );
  expect(replayed.permissions.map(item => item.id)).toEqual(['perm-1', 'perm-2']);
  expect(replayed.permissions[0]?.resources).toEqual(['build again']);
  const appended = reduceNativePendingRequests(
    replayed,
    frame('permission.asked', { id: 'perm-3', action: 'read', resources: ['log'] })
  );
  expect(appended.permissions.map(item => item.id)).toEqual(['perm-1', 'perm-2', 'perm-3']);
});

test('replayed questions keep their card in place and a new form appends at the tail', () => {
  const form = (id: string, title: string) => ({
    id,
    title,
    metadata: { kind: 'question' },
    fields: [{ type: 'text', key: 'answer' }],
  });
  let next = reduceNativePendingRequests(
    emptyPending,
    frame('form.created', { form: form('question-1', 'First') })
  );
  next = reduceNativePendingRequests(
    next,
    frame('form.created', { form: form('question-2', 'Second') })
  );
  const replayed = reduceNativePendingRequests(
    next,
    frame('form.created', { form: form('question-1', 'First again') })
  );
  expect(replayed.questions.map(item => item.id)).toEqual(['question-1', 'question-2']);
  expect(replayed.questions[0]?.title).toBe('First again');
  const appended = reduceNativePendingRequests(
    replayed,
    frame('form.created', { form: form('question-3', 'Third') })
  );
  expect(appended.questions.map(item => item.id)).toEqual([
    'question-1',
    'question-2',
    'question-3',
  ]);
});

test('reports an unreadable live form by identity and keeps valid pending questions', () => {
  const pending = {
    permissions: [],
    questions: [
      {
        id: 'current',
        metadata: { kind: 'question' as const },
        fields: [{ type: 'text', key: 'answer' }],
      },
    ],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  expect(
    reduceNativePendingRequests(
      pending,
      frame('form.created', {
        form: { id: 'invalid', metadata: { kind: 'question' }, fields: 'not an array' },
      })
    )
  ).toEqual({
    permissions: [],
    questions: pending.questions,
    unreadableQuestions: [{ requestId: 'invalid' }],
    unreadablePermissions: [],
  });
  expect(
    reduceNativePendingRequests(
      pending,
      frame('form.created', { form: { metadata: { kind: 'question' }, fields: [] } })
    )
  ).toBe(pending);
});

test('a form of another kind never becomes a question notice', () => {
  const pending = {
    permissions: [],
    questions: [],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  for (const form of [
    { id: 'form-1', metadata: { kind: 'permission' }, fields: 'not an array' },
    { id: 'form-2', metadata: {}, fields: 'not an array' },
    { id: 'form-3', fields: 'not an array' },
  ]) {
    expect(reduceNativePendingRequests(pending, frame('form.created', { form }))).toBe(pending);
  }
});

test('a live form with no fields is a notice and removes a card already shown for its id', () => {
  const pending = {
    permissions: [],
    questions: [
      {
        id: 'empty',
        metadata: { kind: 'question' as const },
        fields: [{ type: 'text', key: 'answer' }],
      },
    ],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  const next = reduceNativePendingRequests(
    pending,
    frame('form.created', { form: { id: 'empty', metadata: { kind: 'question' }, fields: [] } })
  );
  expect(next.questions).toEqual([]);
  expect(next.unreadableQuestions).toEqual([{ requestId: 'empty' }]);
});

test('unreadable question notices replace cards, clear on reply and yield to a readable form', () => {
  const readable = (id: string) => ({
    id,
    metadata: { kind: 'question' as const },
    fields: [{ type: 'text', key: 'answer' }],
  });
  const pending = {
    permissions: [],
    questions: [readable('current')],
    unreadableQuestions: [],
    unreadablePermissions: [],
  };
  let next = reduceNativePendingRequests(
    pending,
    frame('form.created', {
      form: { id: 'current', metadata: { kind: 'question' }, fields: 'not an array' },
    })
  );
  // A card must not stand for fields this app cannot read.
  expect(next.questions).toEqual([]);
  expect(next.unreadableQuestions).toEqual([{ requestId: 'current' }]);
  next = reduceNativePendingRequests(
    next,
    frame('form.created', { form: { id: 'question-2', metadata: { kind: 'question' } } })
  );
  expect(next.unreadableQuestions).toEqual([{ requestId: 'current' }, { requestId: 'question-2' }]);
  expect(
    reduceNativePendingRequests(next, frame('form.replied', { id: 'current' })).unreadableQuestions
  ).toEqual([{ requestId: 'question-2' }]);
  expect(
    reduceNativePendingRequests(next, frame('form.cancelled', { id: 'question-2' }))
      .unreadableQuestions
  ).toEqual([{ requestId: 'current' }]);
  // A readable form for the same id supersedes its notice.
  const restored = reduceNativePendingRequests(
    next,
    frame('form.created', { form: readable('current') })
  );
  expect(restored.unreadableQuestions).toEqual([{ requestId: 'question-2' }]);
  expect(restored.questions.map(item => item.id)).toEqual(['current']);
  // A replayed request keeps its place: the list is oldest first.
  expect(
    reduceNativePendingRequests(
      { ...next, questions: [] },
      frame('form.created', {
        form: { id: 'current', metadata: { kind: 'question' }, fields: 3 },
      })
    ).unreadableQuestions
  ).toEqual([{ requestId: 'current' }, { requestId: 'question-2' }]);
});

test('native live reduction shares untouched content, ignores late deltas and flags missing ordinals', () => {
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_answer',
        type: 'assistant',
        time: { created: 1 },
        content: [
          { type: 'text', text: 'untouched' },
          { type: 'tool', id: 'call', name: 'shell', state: { status: 'streaming', input: 'old' } },
        ],
      },
    },
  ];
  const updated = applyNativeEvent(
    messages,
    frame('session.tool.input.delta', {
      assistantMessageID: 'msg_answer',
      id: 'call',
      delta: ' new',
    })
  );
  expect(updated[0]?.message.content?.[0]).toBe(messages[0]?.message.content?.[0]);
  expect(updated[0]?.message.content?.[1]?.state).toMatchObject({
    status: 'streaming',
    input: 'old new',
  });
  expect(messages[0]?.message.content?.[1]?.state?.input).toBe('old');
  const completed = updated.map(item => ({
    ...item,
    message: { ...item.message, time: { ...item.message.time, completed: 10 } },
  }));
  expect(
    applyNativeEvent(
      completed,
      frame('session.text.delta', {
        assistantMessageID: 'msg_answer',
        ordinal: 0,
        delta: 'duplicate',
      })
    )[0]
  ).toBe(completed[0]);
  const missing = applyNativeEvent(
    updated,
    frame('session.text.delta', {
      assistantMessageID: 'msg_answer',
      ordinal: 3,
      delta: 'missing predecessor',
    })
  );
  expect(missing[0]?.incomplete).toBe(true);
  expect(readNativeConversation({ ...state, messages: missing })).toMatchObject({
    recoveryGaps: 1,
    error: undefined,
  });
});

test('a socket handshake is still loading until its native snapshot read completes', () => {
  expect(
    readNativeConversation({ ...state, snapshot: undefined, session: undefined }).loading
  ).toBe(true);
  expect(
    readNativeConversation({ ...state, snapshot: undefined, session: undefined }).error
  ).toBeUndefined();
  // A dropped connection before the first snapshot still owes the reader a progress skeleton.
  expect(
    readNativeConversation({
      ...state,
      connection: 'disconnected',
      runnerConnected: false,
      snapshot: undefined,
      session: undefined,
    }).loading
  ).toBe(true);
  expect(readNativeConversation({ ...state, messages: [] }).loading).toBe(false);
});

test('native inbox files and synthetic messages retain exact payloads and delivery order', () => {
  const files = [
    {
      mime: 'text/plain',
      data: 'ZmlsZQ==',
      name: 'file.txt',
      source: { type: 'inline' },
      metadata: { exact: true },
    },
  ];
  let messages = applyNativeEvent(
    [],
    frame(
      'session.inbox.enqueued',
      {
        inboxID: 'msg_user',
        item: {
          type: 'user',
          payload: { text: 'Original', files, metadata: { nested: 'retained' } },
        },
      },
      1
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.inbox.enqueued',
      {
        inboxID: 'msg_user',
        item: {
          type: 'user',
          payload: { text: 'Authoritative echo', files, metadata: { nested: 'retained' } },
        },
      },
      2
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.inbox.enqueued',
      {
        inboxID: 'msg_synthetic',
        item: {
          type: 'synthetic',
          payload: {
            text: 'Context',
            description: 'Exact description',
            metadata: { source: 'native' },
          },
        },
      },
      3
    )
  );
  expect(messages).toHaveLength(2);
  expect(messages[0]?.message).toMatchObject({
    text: 'Authoritative echo',
    files,
    metadata: { nested: 'retained' },
  });
  messages = applyNativeEvent(
    messages,
    frame('session.inbox.delivered', { inboxID: 'msg_user' }, 4)
  );
  expect(messages.map(item => item.message.id)).toEqual(['msg_synthetic', 'msg_user']);
  expect(messages[1]?.message.time.created).toBe(4);
  messages = applyNativeEvent(
    messages,
    frame('session.inbox.cancelled', { inboxID: 'msg_synthetic' }, 5)
  );
  expect(messages.map(item => item.message.id)).toEqual(['msg_user']);
  expect(readNativeConversation({ ...state, messages }).messages[0]?.parts[1]).toMatchObject({
    type: 'file',
    filename: 'file.txt',
  });
});

test('native session model and metadata changes preserve complete values, replacing removed metadata keys', () => {
  const model = {
    id: 'next',
    providerID: 'vendor',
    variant: 'high',
    native: { exact: ['preserved'] },
  };
  const changed = applyNativeSessionEvent(session, frame('session.model.selected', { model }));
  expect(changed?.model).toEqual(model);
  const initial = applyNativeSessionEvent(
    changed,
    frame('session.metadata.updated', { metadata: { removed: 'old', nested: { exact: true } } })
  );
  const replaced = applyNativeSessionEvent(
    initial,
    frame('session.metadata.updated', { metadata: { nested: { exact: 'new' } } })
  );
  expect(replaced?.['metadata']).toEqual({ nested: { exact: 'new' } });
  const pendingMove = readNativeConversation({ ...state, pendingSnapshotMessageIDs: ['msg_move'] });
  expect(pendingMove.incompleteMessageIDs).toEqual(['msg_move']);
  expect(pendingMove.recoveryGaps).toBe(1);
  expect(pendingMove.error).toBeUndefined();
});

test('unresolved live media stays explicit without hiding other messages or crashing the renderer', () => {
  const uri = `media:${'a'.repeat(64)}`;
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_media',
        type: 'user',
        time: { created: 1 },
        text: 'Image',
        files: [{ uri, mime: 'image/png', source: { type: 'inline' } }],
      },
    },
    {
      seq: 2,
      message: {
        id: 'msg_other',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Other readable content' }],
      },
    },
  ];
  const unresolved = readNativeConversation({ ...state, messages });
  expect(unresolved.incompleteMessageIDs).toEqual(['msg_media']);
  expect(unresolved.recoveryGaps).toBe(1);
  expect(unresolved.error).toBeUndefined();
  expect(unresolved.messages.map(item => item.info.id)).toEqual(['msg_other']);
  const bytes = 'data:image/png;base64,aW1hZ2U=';
  const resolved = readNativeConversation({
    ...state,
    messages,
    assetURLs: { [kilo2AssetKey('msg_media_000001', uri, 'image/png')]: bytes },
  });
  expect(resolved.error).toBeUndefined();
  expect(resolved.messages[0]?.parts[1]).toMatchObject({ type: 'file', url: bytes });
  expect(resolved.nativeMessages[0]?.message.files?.[0]).toEqual({
    uri,
    mime: 'image/png',
    source: { type: 'inline' },
  });
  const changed = messages.map(item =>
    item.message.id !== 'msg_media'
      ? item
      : {
          ...item,
          message: {
            ...item.message,
            files: [
              {
                uri: `media:${'b'.repeat(64)}`,
                mime: 'image/png',
                source: { type: 'inline' as const },
              },
            ],
          },
        }
  );
  expect(
    readNativeConversation({
      ...state,
      messages: changed,
      assetURLs: { [kilo2AssetKey('msg_media_000001', uri, 'image/png')]: bytes },
    }).incompleteMessageIDs
  ).toEqual(['msg_media']);
});

test('a native message whose attachment can never display keeps its text without being reported incomplete', () => {
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_remote_file',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [
          { type: 'text', text: 'Retrieved the report' },
          {
            type: 'tool',
            id: 'call_remote',
            name: 'read',
            state: {
              status: 'completed',
              input: { path: 'report.png' },
              content: [
                { type: 'file', uri: 'https://example.test/report.png', mime: 'image/png' },
              ],
            },
          },
        ],
      },
    },
    {
      seq: 2,
      message: {
        id: 'msg_after',
        type: 'assistant',
        time: { created: 3, completed: 4 },
        content: [{ type: 'text', text: 'All done' }],
      },
    },
  ];
  const conversation = readNativeConversation({ ...state, messages });
  // An absolute `http(s)` reference is never fetched on purpose, so only its file part is
  // withheld: the message still displays and the transcript is NOT reported incomplete,
  // because that reference was never expected from content storage.
  expect(conversation.messages.map(item => item.info.id)).toEqual(['msg_remote_file', 'msg_after']);
  expect(conversation.messages[0]?.parts.map(part => part.type)).toEqual(['text', 'tool']);
  expect(conversation.incompleteMessageIDs).toEqual([]);
  expect(conversation.recoveryGaps).toBe(0);
  expect(conversation.error).toBeUndefined();
  expect(JSON.stringify(conversation.messages)).not.toContain('https://example.test/report.png');
  expect(conversation.nativeMessages).toBe(messages);
});

test('a snapshot-reported unavailable media key displays the message without a recovery signal', () => {
  const uri = `media:${'c'.repeat(64)}`;
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_unavailable_media',
        type: 'user',
        time: { created: 1 },
        text: 'Attached',
        files: [{ uri, mime: 'image/png', source: { type: 'inline' } }],
      },
    },
  ];
  const conversation = readNativeConversation({
    ...state,
    messages,
    // The producer wrote this message without its mapping, so this key never resolves.
    unavailableAssetKeys: [kilo2AssetKey('msg_unavailable_media_000001', uri, 'image/png')],
  });
  expect(conversation.messages.map(item => item.info.id)).toEqual(['msg_unavailable_media']);
  expect(conversation.messages[0]?.parts.map(part => part.type)).toEqual(['text']);
  expect(conversation.incompleteMessageIDs).toEqual(['msg_unavailable_media']);
  expect(conversation.recoveryGaps).toBe(0);
  expect(conversation.error).toBeUndefined();
  expect(JSON.stringify(conversation.messages)).not.toContain(uri);
});

test('a snapshot-reported unavailable remote key displays the message without a recovery signal', () => {
  const uri = 'https://example.test/report.png';
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_unavailable_remote',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [
          { type: 'text', text: 'Retrieved the report' },
          {
            type: 'tool',
            id: 'call_remote',
            name: 'read',
            state: {
              status: 'completed',
              input: { path: 'report.png' },
              content: [{ type: 'file', uri, mime: 'image/png' }],
            },
          },
        ],
      },
    },
  ];
  const conversation = readNativeConversation({
    ...state,
    messages,
    // The snapshot declared this absolute reference unmapped, so it is reported even
    // though an absolute `http(s)` reference is normally never fetched on purpose.
    unavailableAssetKeys: [
      kilo2AssetKey(kilo2ToolFileId('msg_unavailable_remote', 1, 0), uri, 'image/png'),
    ],
  });
  expect(conversation.messages.map(item => item.info.id)).toEqual(['msg_unavailable_remote']);
  expect(conversation.messages[0]?.parts.map(part => part.type)).toEqual(['text', 'tool']);
  expect(conversation.incompleteMessageIDs).toEqual(['msg_unavailable_remote']);
  expect(conversation.recoveryGaps).toBe(0);
  expect(conversation.error).toBeUndefined();
  expect(JSON.stringify(conversation.messages)).not.toContain(uri);
});

test.each<[string, Record<string, unknown>]>([
  ['session.text.delta', { assistantMessageID: 'msg_answer', delta: 12 }],
  ['session.tool.called', { assistantMessageID: 'msg_answer', id: 'call', input: {} }],
  ['session.message.content.updated', { messageID: 'msg_answer', content: 'not an array' }],
  ['session.metadata.updated', { metadata: null }],
])('rejects malformed relevant native %s data at the boundary', (type, data) => {
  expect(() => applyNativeEvent([], frame(type, data))).toThrow();
});

test('malformed native envelopes fail explicitly while unrelated event no-ops remain legitimate', () => {
  const messages = start();
  expect(() =>
    applyNativeEvent(messages, { ...frame('session.text.delta', {}), body: null })
  ).toThrow();
  expect(() =>
    applyNativeSessionEvent(session, {
      ...frame('session.metadata.updated', {}),
      body: { data: 'invalid' },
    })
  ).toThrow();
  expect(applyNativeEvent(messages, { ...frame('remote.state', {}), body: null })).toBe(messages);
  expect(applyNativeSessionEvent(session, { ...frame('session.status', {}), body: null })).toBe(
    session
  );
});

test('unchanged native messages keep projection identity and skip tool file parsing across delta frames', () => {
  const user: NativeSnapshotMessage = {
    seq: 1,
    message: { id: 'msg_cache_user', type: 'user', time: { created: 1 }, text: 'Read this' },
  };
  const stableTool: NativeSnapshotMessage['message'] = {
    id: 'msg_cache_tool',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    content: [
      { type: 'text', text: 'Read the file' },
      {
        type: 'tool',
        id: 'call_cache',
        name: 'read',
        state: {
          status: 'completed',
          input: { path: 'image.png' },
          content: [
            {
              type: 'file',
              uri: 'data:image/png;base64,AQID',
              mime: 'image/png',
              name: 'image.png',
            },
          ],
        },
      },
    ],
  };
  const stable: NativeSnapshotMessage = { seq: 2, message: stableTool };
  const active = (text: string): NativeSnapshotMessage['message'] => ({
    id: 'msg_cache_active',
    type: 'assistant',
    time: { created: 4 },
    content: [{ type: 'text', text }],
  });
  const parse = jest.spyOn(kilo2FileContentSchema, 'safeParse');
  clearNativeConversationProjectionCache();
  try {
    const cold = readNativeConversation({
      ...state,
      messages: [user, stable, { seq: 3, message: active('delta 1') }],
    });
    expect(cold.messages.map(item => item.info.id)).toEqual([
      'msg_cache_user',
      'msg_cache_tool',
      'msg_cache_active',
    ]);
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    const warm = readNativeConversation({
      ...state,
      messages: [user, stable, { seq: 3, message: active('delta 1') }],
    });
    expect(parse).not.toHaveBeenCalled();
    expect(warm.messages[0]).toBe(cold.messages[0]);
    expect(warm.messages[1]).toBe(cold.messages[1]);

    const streamed = readNativeConversation({
      ...state,
      messages: [user, stable, { seq: 3, message: active('delta 2') }],
    });
    expect(parse).not.toHaveBeenCalled();
    expect(streamed.messages[0]).toBe(cold.messages[0]);
    expect(streamed.messages[1]).toBe(cold.messages[1]);
    expect(streamed.messages[2]).not.toBe(cold.messages[2]);
    expect(streamed.messages[2]?.parts[0]).toMatchObject({ type: 'text', text: 'delta 2' });
  } finally {
    parse.mockRestore();
    clearNativeConversationProjectionCache();
  }
});

test('cached message projections validate session, parent, asset, incomplete, clear and TTL inputs', () => {
  clearNativeConversationProjectionCache();
  const uri = `media:${'d'.repeat(64)}`;
  const media: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_cache_media',
      type: 'user',
      time: { created: 1 },
      text: 'Attached',
      files: [{ uri, mime: 'image/png', source: { type: 'inline' } }],
    },
  };
  const key = kilo2AssetKey('msg_cache_media_000001', uri, 'image/png');
  const assetURLs = { [key]: 'data:image/png;base64,AQID' };
  const first = readNativeConversation({ ...state, messages: [media], assetURLs });
  const repeated = readNativeConversation({ ...state, messages: [media], assetURLs });
  expect(repeated.messages[0]).toBe(first.messages[0]);

  const changedModel = { ...session, model: { ...session.model, variant: 'high' } };
  const remodelled = readNativeConversation({
    ...state,
    session: changedModel,
    messages: [media],
    assetURLs,
  });
  expect(remodelled.messages[0]).not.toBe(first.messages[0]);
  expect(remodelled.messages[0]?.info).toMatchObject({ variant: 'high' });

  const nextURL = 'data:image/png;base64,BAUG';
  const remapped = readNativeConversation({
    ...state,
    session: changedModel,
    messages: [media],
    assetURLs: { [key]: nextURL },
  });
  expect(remapped.messages[0]).not.toBe(remodelled.messages[0]);
  expect(remapped.messages[0]?.parts[1]).toMatchObject({ type: 'file', url: nextURL });

  const flipped = readNativeConversation({
    ...state,
    messages: [{ ...media, incomplete: true }],
    assetURLs: { [key]: nextURL },
  });
  expect(flipped.messages).toEqual([]);
  expect(flipped.incompleteMessageIDs).toEqual(['msg_cache_media']);

  const assistant: NativeSnapshotMessage['message'] = {
    id: 'msg_cache_answer',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    content: [{ type: 'text', text: 'Answered' }],
  };
  const userA: NativeSnapshotMessage = {
    seq: 1,
    message: { id: 'msg_cache_parent_a', type: 'user', time: { created: 1 }, text: 'A' },
  };
  const userB: NativeSnapshotMessage = {
    seq: 2,
    message: { id: 'msg_cache_parent_b', type: 'user', time: { created: 2 }, text: 'B' },
  };
  const underA = readNativeConversation({
    ...state,
    messages: [userA, { seq: 3, message: assistant }],
  });
  const underB = readNativeConversation({
    ...state,
    messages: [userB, { seq: 3, message: assistant }],
  });
  expect(underB.messages[1]).not.toBe(underA.messages[1]);
  expect(underB.messages[1]?.info).toMatchObject({ parentID: 'msg_cache_parent_b' });

  clearNativeConversationProjectionCache(session.id);
  const afterClear = readNativeConversation({
    ...state,
    messages: [userB, { seq: 3, message: assistant }],
  });
  expect(afterClear.messages[1]).not.toBe(underB.messages[1]);

  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  try {
    clearNativeConversationProjectionCache();
    const beforeExpiry = readNativeConversation({
      ...state,
      messages: [userB, { seq: 3, message: assistant }],
    });
    now.mockReturnValue(1_000_000 + 60_000);
    const afterExpiry = readNativeConversation({
      ...state,
      messages: [userB, { seq: 3, message: assistant }],
    });
    expect(afterExpiry.messages[1]).not.toBe(beforeExpiry.messages[1]);
  } finally {
    now.mockRestore();
    clearNativeConversationProjectionCache();
  }
});

test('projection caching stays warm across large transcripts without retaining replaced streams', () => {
  clearNativeConversationProjectionCache();
  const messages: NativeSnapshotMessage[] = Array.from(
    { length: 1100 },
    (_, index): NativeSnapshotMessage => ({
      seq: index + 1,
      message: {
        id: `msg_cache_large_${index}`,
        type: 'assistant',
        time: { created: index + 1, completed: index + 1 },
        content: [{ type: 'text', text: `part ${index}` }],
      },
    })
  );
  const first = readNativeConversation({ ...state, messages });
  const repeated = readNativeConversation({ ...state, messages });
  expect(repeated.messages[0]).toBe(first.messages[0]);
  expect(repeated.messages.at(-1)).toBe(first.messages.at(-1));
  expect(repeated.messages.every((message, index) => message === first.messages[index])).toBe(true);

  const streamed = (text: string): NativeSnapshotMessage => ({
    seq: 1101,
    message: {
      id: 'msg_cache_large_stream',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'text', text }],
    },
  });
  const beforeDelta = readNativeConversation({ ...state, messages: [streamed('first')] });
  const afterDelta = readNativeConversation({ ...state, messages: [streamed('second')] });
  expect(afterDelta.messages[0]).not.toBe(beforeDelta.messages[0]);
  expect(afterDelta.messages[0]?.parts[0]).toMatchObject({ type: 'text', text: 'second' });
  clearNativeConversationProjectionCache();
});

test('clearing one session projection cache preserves another session sharing the message', () => {
  clearNativeConversationProjectionCache();
  const message: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_cache_shared',
      type: 'user',
      time: { created: 1 },
      text: 'Shared',
    },
  };
  const otherSession = { ...session, id: 'ses_native_other' };
  const firstSession = readNativeConversation({ ...state, session, messages: [message] });
  const firstOther = readNativeConversation({
    ...state,
    session: otherSession,
    messages: [message],
  });
  expect(firstOther.messages[0]).not.toBe(firstSession.messages[0]);

  clearNativeConversationProjectionCache(session.id);
  const afterClearSession = readNativeConversation({ ...state, session, messages: [message] });
  expect(afterClearSession.messages[0]).not.toBe(firstSession.messages[0]);
  const afterClearOther = readNativeConversation({
    ...state,
    session: otherSession,
    messages: [message],
  });
  expect(afterClearOther.messages[0]).toBe(firstOther.messages[0]);
  clearNativeConversationProjectionCache();
});

test('projection cache bounds sessions, evicts least recently used and handles unset sessions', () => {
  clearNativeConversationProjectionCache();
  const snapshot = (id: string): NativeSnapshotMessage => ({
    seq: 1,
    message: { id, type: 'user', time: { created: 1 }, text: id },
  });
  const read = (sessionID: string | undefined, message: NativeSnapshotMessage) =>
    readNativeConversation({
      ...state,
      session: sessionID === undefined ? undefined : { ...session, id: sessionID },
      messages: [message],
    });
  try {
    // Seed the unset-session cache first; its key precedes every session key.
    read(undefined, snapshot('msg_cache_unset'));
    const firstMessage = snapshot('msg_cache_lru_0');
    const first = read('ses_cache_lru_0', firstMessage);
    const secondMessage = snapshot('msg_cache_lru_1');
    const second = read('ses_cache_lru_1', secondMessage);
    for (let index = 2; index < 63; index += 1) {
      read(`ses_cache_lru_${index}`, snapshot(`msg_cache_lru_${index}`));
    }
    // 1 unset session + 63 sessions fill the cache; refresh the first session to MRU.
    expect(read('ses_cache_lru_0', firstMessage).messages[0]).toBe(first.messages[0]);
    read('ses_cache_lru_63', snapshot('msg_cache_lru_63'));
    read('ses_cache_lru_64', snapshot('msg_cache_lru_64'));
    expect(read('ses_cache_lru_0', firstMessage).messages[0]).toBe(first.messages[0]);
    expect(read('ses_cache_lru_1', secondMessage).messages[0]).not.toBe(second.messages[0]);
  } finally {
    clearNativeConversationProjectionCache();
  }
});

test('projection cache sweeps idle expired sessions on TTL', () => {
  clearNativeConversationProjectionCache();
  const baseline = 2_000_000;
  const now = jest.spyOn(Date, 'now').mockReturnValue(baseline);
  const snapshot = (id: string): NativeSnapshotMessage => ({
    seq: 1,
    message: { id, type: 'user', time: { created: 1 }, text: id },
  });
  const read = (sessionID: string, message: NativeSnapshotMessage) =>
    readNativeConversation({
      ...state,
      session: { ...session, id: sessionID },
      messages: [message],
    });
  try {
    const expiredMessage = snapshot('msg_cache_ttl_expired');
    const expired = read('ses_cache_ttl_expired', expiredMessage);

    now.mockReturnValue(baseline + 30_000);
    const activeMessage = snapshot('msg_cache_ttl_active');
    const active = read('ses_cache_ttl_active', activeMessage);

    now.mockReturnValue(baseline + 60_000);
    // A read at the expired session's deadline eagerly sweeps it from the session map.
    read('ses_cache_ttl_probe', snapshot('msg_cache_ttl_probe'));
    expect(read('ses_cache_ttl_active', activeMessage).messages[0]).toBe(active.messages[0]);

    // Step back before the expired entry's own deadline so a lazy per-entry hit would
    // still succeed unless the idle session was eagerly swept.
    now.mockReturnValue(baseline + 30_000);
    expect(read('ses_cache_ttl_expired', expiredMessage).messages[0]).not.toBe(expired.messages[0]);
  } finally {
    now.mockRestore();
    clearNativeConversationProjectionCache();
  }
});

test('incomplete ids keep category order while recovery gaps exclude incomplete-only references', () => {
  clearNativeConversationProjectionCache();
  const mediaURI = `media:${'e'.repeat(64)}`;
  const remoteURI = 'https://example.test/unavailable.png';
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_order_referenced',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [
          { type: 'text', text: 'Referenced' },
          {
            type: 'tool',
            id: 'call_referenced',
            name: 'read',
            state: {
              status: 'completed',
              input: { path: 'unavailable.png' },
              content: [{ type: 'file', uri: remoteURI, mime: 'image/png' }],
            },
          },
        ],
      },
    },
    {
      seq: 2,
      message: {
        id: 'msg_order_blocked',
        type: 'user',
        time: { created: 2 },
        text: 'Blocked',
        files: [{ uri: mediaURI, mime: 'image/png', source: { type: 'inline' } }],
      },
    },
    {
      seq: 3,
      incomplete: true,
      message: { id: 'msg_order_a', type: 'assistant', time: { created: 3 } },
    },
    {
      seq: 4,
      incomplete: true,
      message: { id: 'msg_order_b', type: 'assistant', time: { created: 4 } },
    },
    {
      seq: 5,
      incomplete: true,
      message: { id: 'msg_order_a', type: 'assistant', time: { created: 5 } },
    },
  ];
  try {
    const conversation = readNativeConversation({
      ...state,
      messages,
      pendingSnapshotMessageIDs: ['msg_order_pending', 'msg_order_blocked', 'msg_order_a'],
      unavailableAssetKeys: [
        kilo2AssetKey(kilo2ToolFileId('msg_order_referenced', 1, 0), remoteURI, 'image/png'),
      ],
    });
    expect(conversation.incompleteMessageIDs).toEqual([
      'msg_order_a',
      'msg_order_b',
      'msg_order_pending',
      'msg_order_blocked',
      'msg_order_referenced',
    ]);
    expect(conversation.recoveryGaps).toBe(4);
    expect(conversation.messages.map(item => item.info.id)).toEqual(['msg_order_referenced']);
  } finally {
    clearNativeConversationProjectionCache();
  }
});

test('a gap-free streamed frame performs one transcript pass and allocates no Sets', () => {
  clearNativeConversationProjectionCache();
  const plain: NativeSnapshotMessage[] = Array.from(
    { length: 32 },
    (_, index): NativeSnapshotMessage => ({
      seq: index + 1,
      message: {
        id: `msg_frame_${index}`,
        type: 'assistant',
        time: { created: index + 1, completed: index + 1 },
        content: [{ type: 'text', text: `part ${index}` }],
      },
    })
  );
  readNativeConversation({ ...state, messages: plain });
  let reads = 0;
  const messages = new Proxy(plain, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const OriginalSet = globalThis.Set;
  let sets = 0;
  class CountingSet<T> extends OriginalSet<T> {
    constructor(iterable?: Iterable<T> | null) {
      super(iterable);
      sets += 1;
    }
  }
  let result: ReturnType<typeof readNativeConversation> | undefined;
  try {
    globalThis.Set = CountingSet as unknown as typeof Set;
    result = readNativeConversation({ ...state, messages });
  } finally {
    globalThis.Set = OriginalSet;
    clearNativeConversationProjectionCache();
  }
  expect(result?.incompleteMessageIDs).toEqual([]);
  expect(result?.recoveryGaps).toBe(0);
  expect(result?.messages).toHaveLength(plain.length);
  expect(sets).toBe(0);
  expect(reads).toBe(plain.length + 1);
});

test('unavailable asset key cache classifies identically and only reuses matching entries', () => {
  clearNativeConversationProjectionCache();
  const mediaURI = `media:${'f'.repeat(64)}`;
  const media: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_asset_cache',
      type: 'user',
      time: { created: 1 },
      text: 'Attached',
      files: [{ uri: mediaURI, mime: 'image/png', source: { type: 'inline' } }],
    },
  };
  const key = kilo2AssetKey('msg_asset_cache_000001', mediaURI, 'image/png');
  const classify = (unavailableAssetKeys: string[] | undefined) =>
    readNativeConversation({
      ...state,
      messages: [media],
      ...(unavailableAssetKeys === undefined ? {} : { unavailableAssetKeys }),
    });
  try {
    const missing = classify(undefined);
    const empty = classify([]);
    expect(empty.messages).toEqual(missing.messages);
    expect(empty.incompleteMessageIDs).toEqual(missing.incompleteMessageIDs);
    expect(empty.recoveryGaps).toBe(missing.recoveryGaps);
    expect(missing.messages).toEqual([]);
    expect(missing.incompleteMessageIDs).toEqual(['msg_asset_cache']);
    expect(missing.recoveryGaps).toBe(1);

    const keys = [key];
    const unavailable = classify(keys);
    expect(unavailable.messages.map(item => item.info.id)).toEqual(['msg_asset_cache']);
    expect(unavailable.incompleteMessageIDs).toEqual(['msg_asset_cache']);
    expect(unavailable.recoveryGaps).toBe(0);

    keys[0] = 'other-key';
    const mutated = classify(keys);
    expect(mutated.messages).toEqual([]);
    expect(mutated.incompleteMessageIDs).toEqual(['msg_asset_cache']);
    expect(mutated.recoveryGaps).toBe(1);
  } finally {
    clearNativeConversationProjectionCache();
  }

  const plain: NativeSnapshotMessage = {
    seq: 1,
    message: { id: 'msg_asset_plain', type: 'user', time: { created: 1 }, text: 'Plain' },
  };
  const OriginalSet = globalThis.Set;
  let sets = 0;
  class CountingSet<T> extends OriginalSet<T> {
    constructor(iterable?: Iterable<T> | null) {
      super(iterable);
      sets += 1;
    }
  }
  const readSets = (keys: string[]) => {
    sets = 0;
    try {
      globalThis.Set = CountingSet as unknown as typeof Set;
      readNativeConversation({
        ...state,
        messages: [plain],
        unavailableAssetKeys: keys,
      });
    } finally {
      globalThis.Set = OriginalSet;
    }
    return sets;
  };
  try {
    const first = [kilo2AssetKey('msg_asset_plain_000001', 'media:a', 'image/png')];
    expect(readSets(first)).toBe(1);
    expect(readSets(first)).toBe(0);
    expect(readSets([...first])).toBe(0);
    first.push('next-key');
    expect(readSets(first)).toBe(1);
    expect(readSets([])).toBe(0);
  } finally {
    clearNativeConversationProjectionCache();
  }
});
