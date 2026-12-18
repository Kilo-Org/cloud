import { kilo2FileContentSchema } from '@kilocode/session-ingest-contracts';
import { kilo2AssetKey, kilo2ToolFileId, readKilo2Messages } from './kilo2-source-messages';
import { applyNativeEvent, applyNativeSessionEvent } from './native-conversation-reducer';
import {
  invalidateNativeConversationCache,
  readNativeConversation,
  reduceNativePendingRequests,
  retryableGapCount,
} from './native-conversation-source';
import {
  NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES,
  NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES,
  NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS,
} from './limits';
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

test('unchanged messages keep projected identity and skip file parsing across streamed frames', () => {
  const liveSession = { ...session, id: 'ses_stream_identity' };
  invalidateNativeConversationCache(liveSession.id);
  const user: NativeSnapshotMessage = {
    seq: 1,
    message: { id: 'msg_stream_user', type: 'user', text: 'Hi', time: { created: 1 } },
  };
  const tool: NativeSnapshotMessage = {
    seq: 2,
    message: {
      id: 'msg_stream_tool',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        {
          type: 'tool',
          id: 'call_stream',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            content: [
              { type: 'text', text: 'output' },
              { type: 'file', uri: 'data:image/png;base64,aW1hZ2U=', mime: 'image/png' },
            ],
          },
        },
      ],
    },
  };
  const tail: NativeSnapshotMessage = {
    seq: 3,
    message: {
      id: 'msg_stream_tail',
      type: 'assistant',
      time: { created: 4 },
      content: [{ type: 'text', text: 'first' }],
    },
  };
  const base = { ...state, session: liveSession, messages: [user, tool, tail] };
  const first = readNativeConversation(base);
  expect(first.messages).toHaveLength(3);
  const parse = jest.spyOn(kilo2FileContentSchema, 'safeParse');
  try {
    const updated: NativeSnapshotMessage[] = [
      user,
      tool,
      {
        ...tail,
        message: { ...tail.message, content: [{ type: 'text', text: 'second' }] },
      },
    ];
    const second = readNativeConversation({ ...base, messages: updated });
    expect(second.messages[0]).toBe(first.messages[0]);
    expect(second.messages[1]).toBe(first.messages[1]);
    expect(second.messages[2]).not.toBe(first.messages[2]);
    expect(parse).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
    invalidateNativeConversationCache(liveSession.id);
  }
});

test('cold projection parses only file tool content items and each at most once', () => {
  const coldSession = { ...session, id: 'ses_stream_cold' };
  invalidateNativeConversationCache(coldSession.id);
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_cold',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [
          {
            type: 'tool',
            id: 'call_cold',
            name: 'read',
            state: {
              status: 'completed',
              input: {},
              content: [
                { type: 'text', text: 'before' },
                { type: 'file', uri: 'data:image/png;base64,aW1hZ2U=', mime: 'image/png' },
                { type: 'text', text: 'after' },
              ],
            },
          },
        ],
      },
    },
  ];
  const parse = jest.spyOn(kilo2FileContentSchema, 'safeParse');
  try {
    expect(
      readNativeConversation({ ...state, session: coldSession, messages }).messages
    ).toHaveLength(1);
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
    invalidateNativeConversationCache(coldSession.id);
  }
});

test('projection cache invalidates on parent, session model and referenced asset changes', () => {
  const cacheSession = { ...session, id: 'ses_stream_invalidations' };
  invalidateNativeConversationCache(cacheSession.id);
  const uri = `media:${'d'.repeat(64)}`;
  const key = kilo2AssetKey('msg_inv_user_000001', uri, 'image/png');
  const bytes = 'data:image/png;base64,aW1hZ2U=';
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_inv_user',
        type: 'user',
        time: { created: 1 },
        text: 'Attached',
        files: [{ uri, mime: 'image/png', source: { type: 'inline' } }],
      },
    },
    {
      seq: 2,
      message: {
        id: 'msg_inv_assistant',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Answer' }],
      },
    },
  ];
  const base = { ...state, session: cacheSession, messages, assetURLs: { [key]: bytes } };
  const first = readNativeConversation(base);
  const second = readNativeConversation(base);
  expect(second.messages[0]).toBe(first.messages[0]);
  expect(second.messages[1]).toBe(first.messages[1]);

  const changedSession = { ...cacheSession, model: { id: 'other', providerID: 'vendor' } };
  const changed = readNativeConversation({ ...base, session: changedSession });
  expect(changed.messages[1]).not.toBe(first.messages[1]);
  expect(changed.messages[1]?.info).toMatchObject({ modelID: 'other' });

  const rewarmed = readNativeConversation(base);
  expect(rewarmed.messages[0]).not.toBe(changed.messages[0]);
  expect(readNativeConversation(base).messages[0]).toBe(rewarmed.messages[0]);

  const unresolved = readNativeConversation({ ...base, assetURLs: {} });
  expect(unresolved.messages.map(item => item.info.id)).toEqual(['msg_inv_assistant']);
  expect(unresolved.messages[0]?.info).toMatchObject({ role: 'assistant', parentID: '' });
  expect(unresolved.incompleteMessageIDs).toEqual(['msg_inv_user']);
  invalidateNativeConversationCache(cacheSession.id);
});

test('projection cache expires at TTL, survives a backward clock check safely and clears explicitly', () => {
  const ttlSession = { ...session, id: 'ses_stream_ttl' };
  invalidateNativeConversationCache(ttlSession.id);
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_ttl',
        type: 'assistant',
        time: { created: 1 },
        content: [{ type: 'text', text: 'value' }],
      },
    },
  ];
  const base = { ...state, session: ttlSession, messages };
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  try {
    const first = readNativeConversation(base);
    now.mockReturnValue(1_000_000 + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS - 1);
    expect(readNativeConversation(base).messages[0]).toBe(first.messages[0]);
    now.mockReturnValue(1_000_000 + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS);
    const expired = readNativeConversation(base);
    expect(expired.messages[0]).not.toBe(first.messages[0]);
    now.mockReturnValue(1_000_000 + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS - 100);
    expect(readNativeConversation(base).messages[0]).not.toBe(expired.messages[0]);
    now.mockReturnValue(1_000_000);
    const manual = readNativeConversation(base);
    expect(readNativeConversation(base).messages[0]).toBe(manual.messages[0]);
    invalidateNativeConversationCache(ttlSession.id);
    expect(readNativeConversation(base).messages[0]).not.toBe(manual.messages[0]);
  } finally {
    now.mockRestore();
    invalidateNativeConversationCache(ttlSession.id);
  }
});

test('projection cache overwrites streamed messages in place and evicts inactive sessions first', () => {
  invalidateNativeConversationCache();
  const boundedSession = { ...session, id: 'ses_stream_bounded_a' };
  const otherSession = { ...session, id: 'ses_stream_bounded_b' };
  const messages: NativeSnapshotMessage[] = [];
  for (let index = 0; index < NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES; index++) {
    const id = `msg_bounded_${index}`;
    messages.push({
      seq: index + 1,
      message:
        index % 2 === 0
          ? { id, type: 'user', text: `user ${index}`, time: { created: index } }
          : {
              id,
              type: 'assistant',
              time: { created: index },
              content: [{ type: 'text', text: `answer ${index}` }],
            },
    });
  }
  const base = { ...state, session: boundedSession, messages };
  const first = readNativeConversation(base);
  const lastIndex = messages.length - 1;
  const updated: NativeSnapshotMessage[] = messages.map((item, index) =>
    index === lastIndex
      ? {
          ...item,
          message: {
            ...item.message,
            time: { ...item.message.time, completed: 50 },
            content: [{ type: 'text', text: 'streamed delta' }],
          },
        }
      : item
  );
  const streamed = readNativeConversation({ ...base, messages: updated });
  expect(streamed.messages[0]).toBe(first.messages[0]);
  expect(streamed.messages[lastIndex]).not.toBe(first.messages[lastIndex]);

  const other: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_bounded_other',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'text', text: 'other' }],
    },
  };
  readNativeConversation({ ...state, session: otherSession, messages: [other] });
  const revisited = readNativeConversation({ ...base, messages: updated });
  expect(revisited.messages[0]).not.toBe(first.messages[0]);
  expect(revisited.messages[1]).toBe(streamed.messages[1]);
  expect(revisited.messages[lastIndex]).toBe(streamed.messages[lastIndex]);
  invalidateNativeConversationCache();
});

test('projection cache invalidates when an inline-source file loses its reference mapping', () => {
  const mediaUri = `media:${'e'.repeat(64)}`;
  const bytes = 'data:image/png;base64,AQID';
  const variants = [
    { messageID: 'msg_inline_absent', data: undefined },
    { messageID: 'msg_inline_empty', data: '' },
  ];
  for (const variant of variants) {
    const cacheSession = { ...session, id: `ses_stream_${variant.messageID}` };
    invalidateNativeConversationCache(cacheSession.id);
    const key = kilo2AssetKey(`${variant.messageID}_000001`, mediaUri, 'image/png');
    const user: NativeSnapshotMessage =
      variant.data === undefined
        ? {
            seq: 1,
            message: {
              id: variant.messageID,
              type: 'user',
              time: { created: 1 },
              text: 'Attached',
              files: [{ uri: mediaUri, mime: 'image/png', source: { type: 'uri', uri: bytes } }],
            },
          }
        : {
            seq: 1,
            message: {
              id: variant.messageID,
              type: 'user',
              time: { created: 1 },
              text: 'Attached',
              files: [
                {
                  uri: mediaUri,
                  mime: 'image/png',
                  data: variant.data,
                  source: { type: 'uri', uri: bytes },
                },
              ],
            },
          };
    const messages: NativeSnapshotMessage[] = [
      user,
      {
        seq: 2,
        message: {
          id: `${variant.messageID}_answer`,
          type: 'assistant',
          time: { created: 2 },
          content: [{ type: 'text', text: 'Answer' }],
        },
      },
    ];
    const base = { ...state, session: cacheSession, messages, assetURLs: { [key]: bytes } };
    const first = readNativeConversation(base);
    expect(first.messages[0]?.parts[1]).toMatchObject({ type: 'file', url: bytes });
    expect(readNativeConversation(base).messages[0]).toBe(first.messages[0]);

    const blocked = readNativeConversation({ ...base, assetURLs: {} });
    expect(blocked.messages.map(item => item.info.id)).toEqual([`${variant.messageID}_answer`]);
    expect(blocked.messages[0]?.info).toMatchObject({ role: 'assistant', parentID: '' });
    expect(blocked.incompleteMessageIDs).toEqual([variant.messageID]);
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('an unresolved duplicate message ID withholds every complete sibling', () => {
  const unresolvedUri = `media:${'f'.repeat(64)}`;
  const resolved: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_dup',
      type: 'user',
      time: { created: 1 },
      text: 'Resolved sibling',
    },
  };
  const unresolved: NativeSnapshotMessage = {
    seq: 2,
    message: {
      id: 'msg_dup',
      type: 'user',
      time: { created: 2 },
      text: 'Unresolved sibling',
      files: [{ uri: unresolvedUri, mime: 'image/png', source: { type: 'inline' } }],
    },
  };
  const answer: NativeSnapshotMessage = {
    seq: 3,
    message: {
      id: 'msg_dup_answer',
      type: 'assistant',
      time: { created: 3 },
      content: [{ type: 'text', text: 'After' }],
    },
  };
  for (const messages of [
    [resolved, unresolved, answer],
    [unresolved, resolved, answer],
  ]) {
    const cacheSession = { ...session, id: 'ses_stream_duplicate' };
    invalidateNativeConversationCache(cacheSession.id);
    const conversation = readNativeConversation({ ...state, session: cacheSession, messages });
    expect(conversation.messages.map(item => item.info.id)).toEqual(['msg_dup_answer']);
    expect(conversation.messages[0]?.info).toMatchObject({ role: 'assistant', parentID: '' });
    expect(conversation.incompleteMessageIDs).toEqual(['msg_dup']);
    expect(conversation.recoveryGaps).toBe(1);
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('projection cache evicts entries when retained payload bytes exceed the budget', () => {
  invalidateNativeConversationCache();
  const large = 'A'.repeat(Math.ceil(NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES / 6));
  const sessionA = { ...session, id: 'ses_stream_bytes_a' };
  const sessionB = { ...session, id: 'ses_stream_bytes_b' };
  const message = (id: string): NativeSnapshotMessage => ({
    seq: 1,
    message: {
      id,
      type: 'user',
      time: { created: 1 },
      text: 'Large attachment',
      files: [{ mime: 'image/png', data: large, source: { type: 'inline' } }],
    },
  });
  const stateA = { ...state, session: sessionA, messages: [message('msg_bytes_a')] };
  const stateB = { ...state, session: sessionB, messages: [message('msg_bytes_b')] };
  try {
    const firstA = readNativeConversation(stateA);
    expect(readNativeConversation(stateA).messages[0]).toBe(firstA.messages[0]);
    const firstB = readNativeConversation(stateB);
    expect(readNativeConversation(stateB).messages[0]).toBe(firstB.messages[0]);
    expect(readNativeConversation(stateA).messages[0]).not.toBe(firstA.messages[0]);
  } finally {
    invalidateNativeConversationCache();
  }
});

test('projection cache prunes removed messages and expired idle sessions', () => {
  invalidateNativeConversationCache();
  const staleSession = { ...session, id: 'ses_stream_stale' };
  const firstMessage: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_stale_first',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'text', text: 'First' }],
    },
  };
  const secondMessage: NativeSnapshotMessage = {
    seq: 2,
    message: {
      id: 'msg_stale_second',
      type: 'assistant',
      time: { created: 2 },
      content: [{ type: 'text', text: 'Second' }],
    },
  };
  const staleBase = { ...state, session: staleSession, messages: [firstMessage, secondMessage] };
  const stale = readNativeConversation(staleBase);
  expect(readNativeConversation(staleBase).messages[1]).toBe(stale.messages[1]);
  const trimmed = readNativeConversation({ ...staleBase, messages: [firstMessage] });
  expect(trimmed.messages[0]).toBe(stale.messages[0]);
  const restored = readNativeConversation(staleBase);
  expect(restored.messages[0]).toBe(stale.messages[0]);
  expect(restored.messages[1]).not.toBe(stale.messages[1]);

  const idleSession = { ...session, id: 'ses_stream_idle' };
  const activeSession = { ...session, id: 'ses_stream_active' };
  const idleMessage: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_idle',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'text', text: 'Idle' }],
    },
  };
  const activeMessage: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_active',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'text', text: 'Active' }],
    },
  };
  const idleBase = { ...state, session: idleSession, messages: [idleMessage] };
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  try {
    const idle = readNativeConversation(idleBase);
    expect(readNativeConversation(idleBase).messages[0]).toBe(idle.messages[0]);
    now.mockReturnValue(1_000_000 + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS);
    readNativeConversation({ ...state, session: activeSession, messages: [activeMessage] });
    now.mockReturnValue(1_001_000);
    expect(readNativeConversation(idleBase).messages[0]).not.toBe(idle.messages[0]);
  } finally {
    now.mockRestore();
    invalidateNativeConversationCache();
  }
});

test('projection cache preserves cached tail across repeated reads of an over-capacity transcript', () => {
  invalidateNativeConversationCache();
  const overflowSession = { ...session, id: 'ses_stream_overflow' };
  const count = NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES + 3;
  const messages: NativeSnapshotMessage[] = [];
  for (let index = 0; index < count; index++) {
    messages.push({
      seq: index + 1,
      message: {
        id: `msg_overflow_${index}`,
        type: 'assistant',
        time: { created: index },
        content: [{ type: 'text', text: `part ${index}` }],
      },
    });
  }
  const base = { ...state, session: overflowSession, messages };
  try {
    const first = readNativeConversation(base);
    expect(first.messages).toHaveLength(count);
    const second = readNativeConversation(base);
    expect(second.messages[3]).toBe(first.messages[3]);
    expect(second.messages[count - 1]).toBe(first.messages[count - 1]);
    expect(second.messages[0]).not.toBe(first.messages[0]);
    const third = readNativeConversation(base);
    expect(third.messages[3]).toBe(first.messages[3]);
    expect(third.messages[count - 1]).toBe(first.messages[count - 1]);
  } finally {
    invalidateNativeConversationCache();
  }
});

test('projection cache validates each cached message once on a warm read', () => {
  const cacheSession = { ...session, id: 'ses_stream_single_lookup' };
  invalidateNativeConversationCache(cacheSession.id);
  const uri = `media:${'1'.repeat(64)}`;
  const messageID = 'msg_single_lookup';
  const key = kilo2AssetKey(`${messageID}_000001`, uri, 'image/png');
  const bytes = 'data:image/png;base64,AQID';
  let reads = 0;
  const assetURLs: Record<string, string> = {};
  Object.defineProperty(assetURLs, key, {
    enumerable: true,
    get() {
      reads++;
      return bytes;
    },
  });
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: messageID,
        type: 'user',
        time: { created: 1 },
        text: 'Attached',
        files: [{ uri, mime: 'image/png', source: { type: 'uri', uri: bytes } }],
      },
    },
  ];
  const base = { ...state, session: cacheSession, messages, assetURLs };
  try {
    const first = readNativeConversation(base);
    expect(first.messages[0]?.parts[1]).toMatchObject({ type: 'file', url: bytes });
    reads = 0;
    const second = readNativeConversation(base);
    expect(second.messages[0]).toBe(first.messages[0]);
    expect(reads).toBe(1);
  } finally {
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('projection cache counts a shared resolved asset URL once', () => {
  const cacheSession = { ...session, id: 'ses_stream_shared_url' };
  invalidateNativeConversationCache(cacheSession.id);
  const uri = `media:${'2'.repeat(64)}`;
  const messageID = 'msg_shared_url';
  const key = kilo2AssetKey(`${messageID}_000001`, uri, 'image/png');
  const base64 = 'A'.repeat(Math.ceil(NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES / 4));
  const bytes = `data:image/png;base64,${base64}`;
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: messageID,
        type: 'user',
        time: { created: 1 },
        text: 'Attached',
        files: [{ uri, mime: 'image/png', source: { type: 'inline' } }],
      },
    },
  ];
  const base = { ...state, session: cacheSession, messages, assetURLs: { [key]: bytes } };
  try {
    const first = readNativeConversation(base);
    expect(first.messages[0]?.parts[1]).toMatchObject({ type: 'file', url: bytes });
    expect(readNativeConversation(base).messages[0]).toBe(first.messages[0]);
  } finally {
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('projection cache keeps small entries cached beside a large trailing entry', () => {
  const cacheSession = { ...session, id: 'ses_stream_large_tail' };
  invalidateNativeConversationCache(cacheSession.id);
  const payload = 'B'.repeat(
    Math.floor((NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES - 8 * 1024) / 4)
  );
  const large: NativeSnapshotMessage = {
    seq: 121,
    message: {
      id: 'msg_large_tail',
      type: 'user',
      time: { created: 120 },
      text: 'Large',
      files: [{ mime: 'image/png', data: payload, source: { type: 'inline' } }],
    },
  };
  const smalls: NativeSnapshotMessage[] = [];
  for (let index = 0; index < 120; index++) {
    smalls.push({
      seq: index + 1,
      message: {
        id: `msg_small_tail_${index}`,
        type: 'assistant',
        time: { created: index },
        content: [{ type: 'text', text: `small ${index}` }],
      },
    });
  }
  const base = { ...state, session: cacheSession, messages: [...smalls, large] };
  try {
    const first = readNativeConversation(base);
    expect(first.messages).toHaveLength(smalls.length + 1);
    const second = readNativeConversation(base);
    expect(second.messages[0]).toBe(first.messages[0]);
    expect(second.messages[smalls.length - 1]).toBe(first.messages[smalls.length - 1]);

    invalidateNativeConversationCache(cacheSession.id);
    const seeded = readNativeConversation({ ...base, messages: [large] });
    expect(readNativeConversation({ ...base, messages: [large] }).messages[0]).toBe(
      seeded.messages[0]
    );
    const warmed = readNativeConversation(base);
    expect(warmed.messages).toHaveLength(smalls.length + 1);
    const again = readNativeConversation(base);
    expect(again.messages[0]).toBe(warmed.messages[0]);
    expect(again.messages[smalls.length - 1]).toBe(warmed.messages[smalls.length - 1]);
  } finally {
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('projection cache admits a larger message when only the entry count is full', () => {
  const cacheSession = { ...session, id: 'ses_stream_count_larger' };
  invalidateNativeConversationCache(cacheSession.id);
  const messages: NativeSnapshotMessage[] = [];
  for (let index = 0; index < NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES; index++) {
    messages.push({
      seq: index + 1,
      message: {
        id: `msg_count_larger_${index}`,
        type: 'assistant',
        time: { created: index },
        content: [{ type: 'text', text: `${index}` }],
      },
    });
  }
  const response: NativeSnapshotMessage = {
    seq: messages.length + 1,
    message: {
      id: 'msg_count_larger_response',
      type: 'assistant',
      time: { created: messages.length },
      content: [{ type: 'text', text: 'R'.repeat(4096) }],
    },
  };
  const base = { ...state, session: cacheSession, messages: [...messages, response] };
  try {
    const first = readNativeConversation(base);
    expect(first.messages).toHaveLength(messages.length + 1);
    const second = readNativeConversation(base);
    expect(second.messages[0]).not.toBe(first.messages[0]);
    expect(second.messages.at(-1)).toBe(first.messages.at(-1));
    const third = readNativeConversation(base);
    expect(third.messages.at(-1)).toBe(first.messages.at(-1));
  } finally {
    invalidateNativeConversationCache(cacheSession.id);
  }
});

test('projection cache admits a message that needs several smaller evictions', () => {
  const cacheSession = { ...session, id: 'ses_stream_byte_batch' };
  invalidateNativeConversationCache(cacheSession.id);
  const filler = 'F'.repeat(200_000);
  const messages: NativeSnapshotMessage[] = [];
  for (let index = 0; index < 100; index++) {
    messages.push({
      seq: index + 1,
      message: {
        id: `msg_byte_batch_${index}`,
        type: 'assistant',
        time: { created: index },
        content: [{ type: 'text', text: filler }],
      },
    });
  }
  const response: NativeSnapshotMessage = {
    seq: messages.length + 1,
    message: {
      id: 'msg_byte_batch_response',
      type: 'assistant',
      time: { created: messages.length },
      content: [{ type: 'text', text: 'G'.repeat(1_000_000) }],
    },
  };
  const base = { ...state, session: cacheSession, messages: [...messages, response] };
  try {
    const first = readNativeConversation(base);
    expect(first.messages).toHaveLength(messages.length + 1);
    const second = readNativeConversation(base);
    expect(second.messages.at(-1)).toBe(first.messages.at(-1));
  } finally {
    invalidateNativeConversationCache(cacheSession.id);
  }
});
