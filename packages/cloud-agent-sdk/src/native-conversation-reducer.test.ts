import v8 from 'node:v8';
import vm from 'node:vm';
import { z } from 'zod';
import { kilo2MessageSchema } from '@kilocode/session-ingest-contracts';
import {
  applyNativeEvent,
  nativeProjectionReads,
  projectNativeEvent,
  resetNativeProjectionReads,
} from './native-conversation-reducer';
import type { NativeEvent } from './native-sync';
import type { NativeSnapshotMessage } from './native-sync-snapshot';

// The validated delta path this projection used to run for every fragment, kept here as the
// oracle: a fast path may skip re-validating stored values, but never change their values.
const recordSchema = z.record(z.string(), z.unknown());
const messageSchema = z.intersection(kilo2MessageSchema, recordSchema);
const contentPartSchema = z.intersection(
  kilo2MessageSchema.shape.content.unwrap().element,
  recordSchema
);

function referenceDelta(
  entry: NativeSnapshotMessage,
  kind: 'text' | 'reasoning',
  ordinal: number,
  delta: string,
  created: number,
  native: unknown
): NativeSnapshotMessage {
  const content = [...(entry.message.content ?? [])];
  let index: number | undefined;
  let seen = 0;
  for (let position = 0; position < content.length; position++) {
    if (content[position]?.type === kind && seen++ === ordinal) {
      index = position;
      break;
    }
  }
  if (index === undefined) {
    if (ordinal !== seen) return { ...entry, incomplete: true };
    index = content.length;
    content.push({
      type: kind,
      text: '',
      ...(kind === 'reasoning' ? { time: { created }, native } : {}),
    });
  }
  const previous = content[index];
  if (!previous) return entry;
  content[index] = contentPartSchema.parse({ ...previous, text: `${previous.text ?? ''}${delta}` });
  const validated = messageSchema.parse({ ...entry.message, content });
  validated.content = content;
  return { ...entry, message: validated };
}

function frame(type: string, data: Record<string, unknown>, seq: number): NativeEvent {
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
        data: { sessionID: 'ses_native', ...data },
      },
    },
  };
}

const tokens = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } };
const other: NativeSnapshotMessage = {
  seq: 1,
  message: { id: 'msg_other', type: 'user', text: 'unrelated', time: { created: 2 } },
};

/** Pseudo-random but reproducible, so a failing sequence stays reportable. */
function random(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1103515245 + 12345) % 2147483648;
    return value / 2147483648;
  };
}

function storedLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value !== 'object' || value === null) return 0;
  let total = 0;
  for (const [key, item] of Object.entries(value)) total += key.length + storedLength(item);
  return total;
}

function startAnswer(messages: NativeSnapshotMessage[], seq: number) {
  const projection = projectNativeEvent(
    messages,
    frame(
      'session.step.started',
      {
        assistantMessageID: 'msg_answer',
        started: seq,
        agent: 'plan',
        model: { providerID: 'vendor', id: 'model', variant: 'high' },
      },
      seq
    )
  );
  expect(projection.changed).toBeUndefined();
  return projection.messages;
}

test('stops growing one part at its text limit', () => {
  let messages = startAnswer([], 1);
  const delta = 'x'.repeat(1024 * 1024 - 1);
  for (let seq = 2; seq < 7; seq += 1)
    messages = applyNativeEvent(
      messages,
      frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta }, seq)
    );
  expect(messages[0]?.message.content?.[0]?.text).toHaveLength(2 * 1024 * 1024);
  expect(messages[0]?.incomplete).toBeUndefined();
});

test('stops growing streamed tool input at its limit', () => {
  let messages = startAnswer([], 1);
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  messages = applyNativeEvent(
    messages,
    frame('session.tool.input.started', { ...ids, name: 'write' }, 2)
  );
  const delta = 'x'.repeat(1024 * 1024);
  for (let seq = 3; seq < 7; seq += 1)
    messages = applyNativeEvent(
      messages,
      frame('session.tool.input.delta', { ...ids, delta }, seq)
    );
  expect(messages[0]?.message.content?.[0]?.state?.input).toHaveLength(2 * 1024 * 1024);
  messages = applyNativeEvent(
    messages,
    frame('session.tool.input.ended', { ...ids, text: 'y'.repeat(3 * 1024 * 1024) }, 7)
  );
  expect(messages[0]?.message.content?.[0]?.state?.input).toHaveLength(2 * 1024 * 1024);
});

test('caps tool-called input and native data at the part limit', () => {
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  const huge = 'x'.repeat(3 * 1024 * 1024);
  let messages = applyNativeEvent(
    startAnswer([], 1),
    frame('session.tool.input.started', { ...ids, name: 'write' }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame('session.tool.called', { ...ids, input: { command: huge }, executed: true }, 3)
  );
  const called = messages[0]?.message.content?.[0];
  const input = called?.state?.input as Record<string, unknown> | undefined;
  const command = typeof input?.['command'] === 'string' ? input['command'] : '';
  expect(command.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(command.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  messages = applyNativeEvent(
    startAnswer([], 1),
    frame('session.tool.input.started', { ...ids, name: 'write' }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.called',
      { ...ids, input: { command: 'pwd' }, executed: true, native: { call: huge } },
      3
    )
  );
  const withNative = messages[0]?.message.content?.[0];
  const native = withNative?.['native'] as Record<string, unknown> | undefined;
  expect(withNative?.state?.input).toEqual({ command: 'pwd' });
  const call = typeof native?.['call'] === 'string' ? native['call'] : '';
  expect(call.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(call.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
});

test('caps ended text and reasoning text and native records at the part limit', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  let messages = startAnswer([], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame('session.text.ended', { assistantMessageID: 'msg_answer', ordinal: 0, text: huge }, 3)
  );
  expect(messages[0]?.message.content?.[0]?.text).toHaveLength(2 * 1024 * 1024);

  messages = startAnswer([], 1);
  messages = applyNativeEvent(
    messages,
    frame(
      'session.reasoning.started',
      { assistantMessageID: 'msg_answer', ordinal: 0, native: { trace: 'kept' } },
      2
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.reasoning.ended',
      { assistantMessageID: 'msg_answer', ordinal: 0, text: 'final', native: { huge } },
      3
    )
  );
  const reasoning = messages[0]?.message.content?.find(part => part.type === 'reasoning');
  expect(reasoning?.text).toBe('final');
  const native = reasoning?.['native'] as Record<string, unknown> | undefined;
  const detail = typeof native?.['huge'] === 'string' ? native['huge'] : '';
  expect(detail.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(detail.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
});

test('bounds a replay-frontier reasoning ending with a huge native record', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const messages = applyNativeEvent(
    startAnswer([], 1),
    frame(
      'session.reasoning.ended',
      { assistantMessageID: 'msg_answer', ordinal: 0, text: 'final', native: { huge } },
      2
    )
  );
  const part = messages[0]?.message.content?.[0];
  expect(part?.type).toBe('reasoning');
  expect(part?.text).toBe('final');
  const native = part?.['native'] as Record<string, unknown> | undefined;
  const detail = typeof native?.['huge'] === 'string' ? native['huge'] : '';
  expect(detail.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(detail.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
  expect(storedLength(part)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test('bounds a replay-frontier reasoning start with a huge native record', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const messages = applyNativeEvent(
    startAnswer([], 1),
    frame(
      'session.reasoning.started',
      { assistantMessageID: 'msg_answer', ordinal: 0, native: { huge } },
      2
    )
  );
  const part = messages[0]?.message.content?.[0];
  expect(part?.type).toBe('reasoning');
  const native = part?.['native'] as Record<string, unknown> | undefined;
  const detail = typeof native?.['huge'] === 'string' ? native['huge'] : '';
  expect(detail.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(detail.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
  expect(storedLength(part)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test('bounds a replay-frontier reasoning delta with a huge native record', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const messages = applyNativeEvent(
    startAnswer([], 1),
    frame(
      'session.reasoning.delta',
      { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'thinking', native: { huge } },
      2
    )
  );
  const part = messages[0]?.message.content?.[0];
  expect(part?.type).toBe('reasoning');
  expect(part?.text).toBe('thinking');
  const native = part?.['native'] as Record<string, unknown> | undefined;
  const detail = typeof native?.['huge'] === 'string' ? native['huge'] : '';
  expect(detail.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(detail.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
  expect(storedLength(part)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test('caps tool progress metadata, terminal tool fields, and content update parts', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  const begin = () => {
    let messages = startAnswer([], 1);
    messages = applyNativeEvent(
      messages,
      frame('session.tool.input.started', { ...ids, name: 'shell' }, 2)
    );
    return applyNativeEvent(
      messages,
      frame('session.tool.called', { ...ids, input: { command: 'pwd' }, executed: true }, 3)
    );
  };

  let messages = begin();
  messages = applyNativeEvent(
    messages,
    frame('session.tool.progress', { ...ids, metadata: { note: huge } }, 4)
  );
  let state = messages[0]?.message.content?.[0]?.state;
  let metadata = state?.metadata as Record<string, unknown> | undefined;
  let text = typeof metadata?.['note'] === 'string' ? metadata['note'] : '';
  expect(text.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(text.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  messages = begin();
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.success',
      { ...ids, executed: true, content: [{ type: 'text', text: huge }] },
      4
    )
  );
  state = messages[0]?.message.content?.[0]?.state;
  const content = state?.content as Array<Record<string, unknown>> | undefined;
  text = typeof content?.[0]?.['text'] === 'string' ? (content[0]?.['text'] as string) : '';
  expect(text.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(text.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  messages = begin();
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.success',
      { ...ids, executed: true, content: [], metadata: { note: huge } },
      4
    )
  );
  state = messages[0]?.message.content?.[0]?.state;
  metadata = state?.metadata as Record<string, unknown> | undefined;
  text = typeof metadata?.['note'] === 'string' ? metadata['note'] : '';
  expect(text.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(text.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  messages = begin();
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.failed',
      { ...ids, executed: true, error: { type: 'provider', message: huge } },
      4
    )
  );
  state = messages[0]?.message.content?.[0]?.state;
  const failure = state?.error as Record<string, unknown> | undefined;
  expect(failure?.['type']).toBe('provider');
  text = typeof failure?.['message'] === 'string' ? failure['message'] : '';
  expect(text.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(text.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  messages = begin();
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.success',
      { ...ids, executed: true, content: [], native: { call: huge } },
      4
    )
  );
  const part = messages[0]?.message.content?.[0];
  const native = part?.['native'] as Record<string, unknown> | undefined;
  text = typeof native?.['call'] === 'string' ? native['call'] : '';
  expect(text.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(text.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);

  const updated = applyNativeEvent(
    startAnswer([], 1),
    frame(
      'session.message.content.updated',
      {
        messageID: 'msg_answer',
        content: [
          { type: 'text', text: huge },
          {
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            time: { created: 1 },
            state: { status: 'running', input: { command: huge }, metadata: {} },
          },
        ],
      },
      2
    )
  );
  const parts = updated[0]?.message.content;
  expect(parts).toHaveLength(2);
  const partText = parts?.[0]?.text ?? '';
  expect(partText.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(partText.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
  const input = parts?.[1]?.state?.input as Record<string, unknown> | undefined;
  const command = typeof input?.['command'] === 'string' ? input['command'] : '';
  expect(command.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(command.length).toBeGreaterThan(2 * 1024 * 1024 - 1024);
});

test('drops an oversized terminal file entry but keeps earlier tool text', () => {
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  let messages = startAnswer([], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.tool.input.started', { ...ids, name: 'read' }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame('session.tool.called', { ...ids, input: {}, executed: true }, 3)
  );
  const uri = `data:image/png;base64,${'a'.repeat(3_000_000)}`;
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.success',
      {
        ...ids,
        executed: true,
        content: [
          { type: 'text', text: 'summary' },
          { type: 'file', uri, mime: 'image/png' },
        ],
      },
      4
    )
  );
  expect(messages[0]?.message.content?.[0]?.state?.content).toEqual([
    { type: 'text', text: 'summary' },
  ]);
});

test('bounds oversized error and non-record native fields in content update tool parts', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const messages = startAnswer([], 1);
  const withError = applyNativeEvent(
    messages,
    frame(
      'session.message.content.updated',
      {
        messageID: 'msg_answer',
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'read',
            time: { created: 1 },
            state: {
              status: 'error',
              input: {},
              metadata: { note: huge },
              content: [{ type: 'text', text: huge }],
              error: { type: 'provider', message: huge },
            },
          },
        ],
      },
      2
    )
  );
  const errored = withError[0]?.message.content?.[0];
  expect(storedLength(errored)).toBeLessThanOrEqual(2 * 1024 * 1024);
  const state = errored?.state;
  const error = state?.error as Record<string, unknown> | undefined;
  expect(error?.['type']).toBe('provider');
  const errorMessage = typeof error?.['message'] === 'string' ? error['message'] : '';
  expect(errorMessage.length).toBeLessThanOrEqual(2 * 1024 * 1024);

  for (const native of [huge, [huge]]) {
    const updated = applyNativeEvent(
      messages,
      frame(
        'session.message.content.updated',
        {
          messageID: 'msg_answer',
          content: [
            {
              type: 'tool',
              id: 'call_1',
              name: 'read',
              time: { created: 1 },
              native,
              state: { status: 'completed', input: {} },
            },
          ],
        },
        3
      )
    );
    const part = updated[0]?.message.content?.[0];
    expect(storedLength(part)).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(part?.['native']).toBeDefined();
  }
});

test('keeps later content update parts after an oversized file tool part', () => {
  const uri = `data:image/png;base64,${'a'.repeat(3_000_000)}`;
  const updated = applyNativeEvent(
    startAnswer([], 1),
    frame(
      'session.message.content.updated',
      {
        messageID: 'msg_answer',
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'read',
            time: { created: 1 },
            state: {
              status: 'completed',
              input: {},
              content: [{ type: 'file', uri, mime: 'image/png' }],
            },
          },
          { type: 'text', text: 'final answer' },
        ],
      },
      2
    )
  );
  const parts = updated[0]?.message.content;
  expect(parts?.map(part => part.type)).toEqual(['tool', 'text']);
  expect(parts?.[0]?.state?.content).toEqual([]);
  expect(parts?.[1]?.text).toBe('final answer');
});

test('keeps a bounded terminal tool error when metadata is huge', () => {
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  let messages = startAnswer([], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.tool.input.started', { ...ids, name: 'read' }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame('session.tool.called', { ...ids, input: {}, executed: true }, 3)
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.failed',
      {
        ...ids,
        executed: true,
        metadata: { note: huge },
        error: { type: 'provider', message: 'failed upstream' },
      },
      4
    )
  );
  const state = messages[0]?.message.content?.[0]?.state;
  expect(state?.status).toBe('error');
  const error = state?.error as Record<string, unknown> | undefined;
  expect(error?.['type']).toBe('provider');
  expect(error?.['message']).toBe('failed upstream');
  expect(storedLength(messages[0]?.message.content?.[0])).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test('ignores content updates past the part limit and trims the transcript budget', () => {
  const messages = startAnswer([], 1);
  const tooMany = Array.from({ length: 4097 }, () => ({ type: 'text' as const, text: 'x' }));
  const rejected = projectNativeEvent(
    messages,
    frame('session.message.content.updated', { messageID: 'msg_answer', content: tooMany }, 2)
  );
  expect(rejected.messages).toBe(messages);
  expect(rejected.changed).toEqual([]);

  const full = tooMany.slice(0, 4096);
  const accepted = applyNativeEvent(
    messages,
    frame('session.message.content.updated', { messageID: 'msg_answer', content: full }, 3)
  );
  expect(accepted[0]?.message.content).toHaveLength(4096);

  const large = 'x'.repeat(20 * 1024 * 1024);
  let held: NativeSnapshotMessage[] = [];
  for (let seq = 1; seq <= 3; seq += 1)
    held = applyNativeEvent(held, frame('session.synthetic', { text: large }, seq));
  const withAnswer = startAnswer(held, 4);
  const trimmed = projectNativeEvent(
    withAnswer,
    frame(
      'session.message.content.updated',
      {
        messageID: 'msg_answer',
        content: Array.from({ length: 4 }, () => ({
          type: 'text' as const,
          text: 'y'.repeat(2 * 1024 * 1024),
        })),
      },
      5
    )
  );
  expect(trimmed.messages.map(item => item.seq)).toEqual([2, 3, 4]);
  expect(trimmed.messages.at(-1)?.message.content).toHaveLength(4);
  expect(trimmed.changed).toBeUndefined();
});

test('trims the oldest messages when deltas grow existing messages past the transcript budget', () => {
  const answers = [1, 2, 3, 4, 5].map((index): NativeSnapshotMessage => ({
    seq: index,
    message: {
      id: `msg_${index}`,
      type: 'assistant',
      time: { created: index },
      content: [],
    },
  }));
  let messages = answers;
  const full = 'x'.repeat(2 * 1024 * 1024);
  const partial = 'y'.repeat(1024 * 1024);
  let seq = 10;
  let trimmed = false;
  for (const answer of answers) {
    const assistantMessageID = answer.message.id;
    for (let ordinal = 0; ordinal < 8; ordinal += 1) {
      const before = messages.length;
      const projection = projectNativeEvent(
        messages,
        frame(
          'session.text.delta',
          {
            assistantMessageID,
            ordinal,
            delta: ordinal === 7 ? partial : full,
          },
          seq++
        )
      );
      messages = projection.messages;
      if (messages.length < before) {
        trimmed = true;
        expect(projection.changed).toBeUndefined();
      }
    }
  }
  expect(trimmed).toBe(true);
  expect(messages.map(item => item.message.id)).toEqual(['msg_2', 'msg_3', 'msg_4', 'msg_5']);
});

test('trims the oldest messages when shell endings grow retained entries past the budget', () => {
  const huge = 'x'.repeat(15 * 1024 * 1024);
  let messages: NativeSnapshotMessage[] = [];
  for (let index = 1; index <= 5; index += 1)
    messages = applyNativeEvent(
      messages,
      frame(
        'session.shell.started',
        { shell: { id: `sh_${index}`, command: 'cat', status: 'running', metadata: {} } },
        index
      )
    );
  expect(messages).toHaveLength(5);
  let seq = 10;
  let trimmed = false;
  for (let index = 1; index <= 5; index += 1) {
    const before = messages.length;
    const projection = projectNativeEvent(
      messages,
      frame(
        'session.shell.ended',
        {
          shell: {
            id: `sh_${index}`,
            command: 'cat',
            status: 'exited',
            exit: 0,
            metadata: {},
          },
          output: { text: huge },
        },
        seq++
      )
    );
    messages = projection.messages;
    if (messages.length < before) trimmed = true;
  }
  expect(trimmed).toBe(true);
  expect(messages.map(item => item.message['shellID'])).toEqual(['sh_2', 'sh_3', 'sh_4', 'sh_5']);
});

test('drops content parts past the limit without reporting a gap', () => {
  const started = startAnswer([], 1)[0];
  if (!started) throw new Error('Expected an answer');
  const full: NativeSnapshotMessage = {
    ...started,
    message: {
      ...started.message,
      content: Array.from({ length: 4096 }, () => ({ type: 'text' as const, text: 'x' })),
    },
  };
  const ids = { assistantMessageID: 'msg_answer', id: 'call_1' };
  for (const event of [
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 4096 }, 2),
    frame('session.tool.input.started', { ...ids, name: 'write' }, 3),
    frame('session.tool.input.ended', { ...ids, text: '{}' }, 4),
  ])
    expect(applyNativeEvent([full], event)).toEqual([full]);
});

test('stops growing one message at its content limit across parts', () => {
  let messages = startAnswer([], 1);
  const delta = 'x'.repeat(2 * 1024 * 1024);
  for (let ordinal = 0; ordinal < 10; ordinal += 1)
    messages = applyNativeEvent(
      messages,
      frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal, delta }, ordinal + 2)
    );
  const held = (messages[0]?.message.content ?? []).reduce(
    (total, part) => total + (part.text?.length ?? 0),
    0
  );
  expect(held).toBeLessThanOrEqual(16 * 1024 * 1024);
  expect(held).toBeGreaterThan(15 * 1024 * 1024);
});

test('keeps the newest messages when live events exceed the transcript budget', () => {
  // One shared string: the budget counts it per message.
  const text = 'x'.repeat(20 * 1024 * 1024);
  let held: NativeSnapshotMessage[] = [];
  for (let seq = 1; seq <= 4; seq += 1)
    held = applyNativeEvent(held, frame('session.synthetic', { text }, seq));
  const messages = applyNativeEvent(held, frame('session.synthetic', { text: 'newest' }, 9));
  expect(messages.map(item => item.seq)).toEqual([2, 3, 4, 9]);
});

test('every delta entry equals the validated reference over a randomized text, reasoning and tool sequence', () => {
  const next = random(20261122);
  const chunks = ['a', 'b', ' ', 'word', '\n', '…', '].', ''];
  let messages = startAnswer([other], 10);
  expect(messages).toHaveLength(2);
  expect(messages[1]?.message.id).toBe('msg_answer');
  let seq = 11;
  messages = applyNativeEvent(
    messages,
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, seq++)
  );
  messages = applyNativeEvent(
    messages,
    frame('session.reasoning.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, seq++)
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.input.started',
      { assistantMessageID: 'msg_answer', id: 'call', name: 'shell' },
      seq++
    )
  );
  let deltas = 0;
  for (let step = 0; step < 240; step++) {
    const previous = messages[1];
    if (!previous) throw new Error('Missing projected answer');
    const roll = next();
    let event: NativeEvent;
    let expected: NativeSnapshotMessage | undefined;
    if (roll < 0.55) {
      const delta = chunks[Math.floor(next() * chunks.length)] ?? 'x';
      const created = seq++;
      event = frame(
        'session.text.delta',
        { assistantMessageID: 'msg_answer', ordinal: 0, delta },
        created
      );
      expected = referenceDelta(previous, 'text', 0, delta, created, undefined);
    } else if (roll < 0.8) {
      const delta = chunks[Math.floor(next() * chunks.length)] ?? 'y';
      const created = seq++;
      event = frame(
        'session.reasoning.delta',
        { assistantMessageID: 'msg_answer', ordinal: 0, delta },
        created
      );
      expected = referenceDelta(previous, 'reasoning', 0, delta, created, undefined);
    } else if (roll < 0.9) {
      const delta = chunks[Math.floor(next() * chunks.length)] ?? 'z';
      event = frame(
        'session.tool.input.delta',
        { assistantMessageID: 'msg_answer', id: 'call', delta },
        seq++
      );
    } else {
      event = frame(
        'session.text.ended',
        { assistantMessageID: 'msg_answer', ordinal: 0, text: 'final text' },
        seq++
      );
    }
    const projection = projectNativeEvent(messages, event);
    if (expected) {
      deltas++;
      expect(projection.changed).toHaveLength(1);
      expect(projection.changed?.[0]).toEqual(expected);
      expect(projection.messages[1]).toBe(projection.changed?.[0]);
    }
    // The unrelated message never moves, whichever frame runs.
    expect(projection.messages[0]).toBe(other);
    messages = projection.messages;
  }
  expect(deltas).toBeGreaterThan(40);
});

test('a long accumulated part keeps the delta entry equal to the reference', () => {
  let messages = startAnswer([other], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, 2)
  );
  let seq = 3;
  let long = '';
  for (let index = 0; index < 40; index++) {
    const delta = `chunk-${index};`.repeat(4);
    long += delta;
    const previous = messages[1];
    if (!previous) throw new Error('Missing projected answer');
    const created = seq++;
    const projection = projectNativeEvent(
      messages,
      frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta }, created)
    );
    expect(projection.changed?.[0]).toEqual(
      referenceDelta(previous, 'text', 0, delta, created, undefined)
    );
    messages = projection.messages;
  }
  expect(messages[1]?.message.content).toEqual([{ type: 'text', text: long }]);
});

test('a text delta at the replay frontier creates the first part the reference builds', () => {
  const messages = startAnswer([other], 1);
  const previous = messages[1];
  if (!previous) throw new Error('Missing projected answer');
  expect(previous.message.content).toEqual([]);
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'first' }, 2)
  );
  expect(projection.changed).toHaveLength(1);
  expect(projection.changed?.[0]).toEqual(
    referenceDelta(previous, 'text', 0, 'first', 2, undefined)
  );
  expect(projection.changed?.[0]?.message.content).toEqual([{ type: 'text', text: 'first' }]);
  expect(projection.messages[1]).toBe(projection.changed?.[0]);
  expect(projection.messages[0]).toBe(other);
});

test('a reasoning delta at the replay frontier creates the part with the frame time and native', () => {
  const messages = startAnswer([other], 1);
  const previous = messages[1];
  if (!previous) throw new Error('Missing projected answer');
  expect(previous.message.content).toEqual([]);
  const native = { trace: 'trace_1', attempt: 2 };
  const projection = projectNativeEvent(
    messages,
    frame(
      'session.reasoning.delta',
      { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'thinking', native },
      2
    )
  );
  expect(projection.changed).toHaveLength(1);
  expect(projection.changed?.[0]).toEqual(
    referenceDelta(previous, 'reasoning', 0, 'thinking', 2, native)
  );
  expect(projection.changed?.[0]?.message.content?.[0]).toEqual({
    type: 'reasoning',
    text: 'thinking',
    time: { created: 2 },
    native,
  });
  expect(projection.messages[0]).toBe(other);
});

test('a delta past the replay frontier of empty content returns the incomplete marker', () => {
  const messages = startAnswer([other], 1);
  const previous = messages[1];
  if (!previous) throw new Error('Missing projected answer');
  expect(previous.message.content).toEqual([]);
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 2, delta: 'x' }, 2)
  );
  expect(projection.changed).toHaveLength(1);
  expect(projection.changed?.[0]).toEqual(referenceDelta(previous, 'text', 2, 'x', 2, undefined));
  expect(projection.changed?.[0]?.incomplete).toBe(true);
  expect(projection.messages[1]?.message).toBe(previous.message);
  expect(projection.messages[0]).toBe(other);
});

test('a randomized frontier delta sequence keeps every entry equal to the reference', () => {
  const next = random(20261123);
  const chunks = ['a', 'bb', ' ', '\n', '…', ''];
  let messages = startAnswer([other], 10);
  const answer = messages[1];
  if (!answer) throw new Error('Missing projected answer');
  expect(answer.message.content).toEqual([]);
  let seq = 11;
  let createdParts = 0;
  let incompleteMarkers = 0;
  for (let step = 0; step < 120; step++) {
    const previous = messages[1];
    if (!previous) throw new Error('Missing projected answer');
    const kind = next() < 0.55 ? 'text' : 'reasoning';
    const ordinal = Math.floor(next() * 3);
    const delta = chunks[Math.floor(next() * chunks.length)] ?? 'x';
    const created = seq++;
    const native = kind === 'reasoning' && next() < 0.5 ? { trace: `trace_${created}` } : undefined;
    const projection = projectNativeEvent(
      messages,
      frame(
        `session.${kind}.delta`,
        { assistantMessageID: 'msg_answer', ordinal, delta, ...(native ? { native } : {}) },
        created
      )
    );
    const expected = referenceDelta(previous, kind, ordinal, delta, created, native);
    if (expected.incomplete) incompleteMarkers++;
    if ((expected.message.content?.length ?? 0) > (previous.message.content?.length ?? 0))
      createdParts++;
    expect(projection.changed).toHaveLength(1);
    expect(projection.changed?.[0]).toEqual(expected);
    expect(projection.messages[1]).toBe(projection.changed?.[0]);
    // The unrelated message never moves, whichever frame runs.
    expect(projection.messages[0]).toBe(other);
    messages = projection.messages;
  }
  expect(createdParts).toBeGreaterThan(0);
  expect(incompleteMarkers).toBeGreaterThan(0);
  expect(messages[1]?.message.content?.length).toBeGreaterThan(1);
});

test('a delta on a completed message returns the input array and reports no change', () => {
  let messages = startAnswer([other], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.step.ended',
      { assistantMessageID: 'msg_answer', finish: 'stop', cost: 1, tokens },
      3
    )
  );
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'late' }, 4)
  );
  expect(projection.messages).toBe(messages);
  expect(projection.changed).toEqual([]);
});

test('a delta whose ordinal is past the stored content marks only that entry incomplete', () => {
  const messages = startAnswer([other], 1);
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 3, delta: 'x' }, 2)
  );
  expect(projection.changed).toHaveLength(1);
  expect(projection.changed?.[0]).toEqual({ ...messages[1], incomplete: true });
  expect(projection.messages[1]?.message).toBe(messages[1]?.message);
  expect(projection.messages[0]).toBe(other);
});

test('the reported entries are the replaced ones for the single-message frame families', () => {
  let messages = startAnswer([other], 1);
  messages = applyNativeEvent(
    messages,
    frame('session.text.started', { assistantMessageID: 'msg_answer', ordinal: 0 }, 2)
  );

  const delta = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'hi' }, 3)
  );
  expect(delta.changed?.map(item => item.message.id)).toEqual(['msg_answer']);
  expect(delta.changed?.[0]?.message.content).toEqual([{ type: 'text', text: 'hi' }]);
  expect(delta.messages[1]).toBe(delta.changed?.[0]);

  const started = projectNativeEvent(
    messages,
    frame(
      'session.step.started',
      {
        assistantMessageID: 'msg_answer',
        started: 6,
        agent: 'build',
        model: { providerID: 'vendor', id: 'model' },
      },
      4
    )
  );
  expect(started.changed?.map(item => item.message.id)).toEqual(['msg_answer']);
  expect(started.changed?.[0]?.message.agent).toBe('build');

  const ended = projectNativeEvent(
    messages,
    frame(
      'session.step.ended',
      { assistantMessageID: 'msg_answer', finish: 'stop', cost: 2, tokens },
      5
    )
  );
  expect(ended.changed?.map(item => item.message.id)).toEqual(['msg_answer']);
  expect(ended.changed?.[0]?.message.time.completed).toBe(5);

  const streaming = projectNativeEvent(
    messages,
    frame(
      'session.tool.input.started',
      { assistantMessageID: 'msg_answer', id: 'call', name: 'shell' },
      6
    )
  );
  expect(streaming.changed?.map(item => item.message.id)).toEqual(['msg_answer']);
  const called = projectNativeEvent(
    streaming.messages,
    frame(
      'session.tool.called',
      { assistantMessageID: 'msg_answer', id: 'call', input: { command: 'true' }, executed: true },
      7
    )
  );
  expect(
    called.changed?.[0]?.message.content?.find(part => part.type === 'tool')?.state?.status
  ).toBe('running');
  const tool = projectNativeEvent(
    called.messages,
    frame(
      'session.tool.success',
      { assistantMessageID: 'msg_answer', id: 'call', executed: true, content: [] },
      8
    )
  );
  expect(tool.changed?.map(item => item.message.id)).toEqual(['msg_answer']);
  expect(
    tool.changed?.[0]?.message.content?.find(part => part.type === 'tool')?.state?.status
  ).toBe('completed');
});

test('a step start for an unseen id reports no entry list because it also clears a prior retry', () => {
  const withRetry = applyNativeEvent(
    startAnswer([other], 1),
    frame(
      'session.retry.scheduled',
      { assistantMessageID: 'msg_answer', attempt: 1, at: 5, error: { type: 'a', message: 'b' } },
      2
    )
  );
  expect(withRetry[1]?.message.retry).toBeDefined();
  const projection = projectNativeEvent(
    withRetry,
    frame(
      'session.step.started',
      {
        assistantMessageID: 'msg_fresh',
        started: 6,
        agent: 'build',
        model: { providerID: 'vendor', id: 'model' },
      },
      3
    )
  );
  expect(projection.changed).toBeUndefined();
  expect(projection.messages).toHaveLength(3);
  expect(projection.messages[1]?.message.retry).toBeUndefined();
  expect(projection.messages[2]?.message.id).toBe('msg_fresh');
});

test('frames that touch the transcript outside one entry report no entry list', () => {
  const messages: NativeSnapshotMessage[] = [other];
  const enqueued = projectNativeEvent(
    messages,
    frame(
      'session.inbox.enqueued',
      {
        inboxID: 'msg_inbox',
        item: { type: 'user', payload: { text: 'queued', type: 'user' } },
      },
      2
    )
  );
  expect(enqueued.changed).toBeUndefined();
  expect(enqueued.messages).toHaveLength(2);

  const cancelled = projectNativeEvent(
    enqueued.messages,
    frame('session.inbox.cancelled', { inboxID: 'msg_inbox' }, 3)
  );
  expect(cancelled.changed).toBeUndefined();
  expect(cancelled.messages.map(item => item.message.id)).toEqual(['msg_other']);

  const settled = projectNativeEvent(messages, frame('session.execution.succeeded', {}, 4));
  expect(settled.changed).toBeUndefined();
  expect(settled.messages.at(-1)?.message.type).toBe('idle');

  const renamed = projectNativeEvent(messages, frame('session.renamed', { title: 'Renamed' }, 5));
  expect(renamed.changed).toEqual([]);
  expect(renamed.messages).toBe(messages);

  const unknown = projectNativeEvent(messages, frame('session.unknown.frame', {}, 6));
  expect(unknown.changed).toEqual([]);
  expect(unknown.messages).toBe(messages);
});

test('a delta for an id the transcript does not hold returns the input array unchanged', () => {
  const messages: NativeSnapshotMessage[] = [other];
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_absent', ordinal: 0, delta: 'x' }, 2)
  );
  expect(projection.messages).toBe(messages);
  expect(projection.changed).toEqual([]);
});

type ContentPart = NonNullable<NativeSnapshotMessage['message']['content']>[number];

function trackedPart(part: ContentPart, reads: string[]): ContentPart {
  return new Proxy(part, {
    get(target, key, receiver) {
      if (typeof key === 'string') reads.push(key);
      return Reflect.get(target, key, receiver);
    },
  });
}

function trackedAnswer(
  reads: string[],
  toolStatus: 'streaming' | 'running' = 'streaming'
): NativeSnapshotMessage {
  return {
    seq: 1,
    message: {
      id: 'msg_answer',
      type: 'assistant',
      agent: 'plan',
      model: { providerID: 'vendor', id: 'model' },
      time: { created: 1 },
      content: [
        { type: 'text', text: 'answer' },
        { type: 'reasoning', text: 'thought' },
        trackedPart({ type: 'text', text: 'untouched text' }, reads),
        trackedPart({ type: 'reasoning', text: 'untouched reasoning' }, reads),
        {
          type: 'tool',
          id: 'call',
          name: 'shell',
          time: { created: 1 },
          state:
            toolStatus === 'running'
              ? { status: 'running', input: {}, metadata: {} }
              : { status: 'streaming', input: '' },
        },
      ],
    },
  };
}

test('content-only frames preserve untouched part references without reading them', () => {
  const cases: Array<[string, Record<string, unknown>, 'streaming' | 'running']> = [
    ['session.text.started', { ordinal: 0 }, 'streaming'],
    ['session.text.delta', { ordinal: 0, delta: '!' }, 'streaming'],
    ['session.text.ended', { ordinal: 0, text: 'final' }, 'streaming'],
    ['session.reasoning.started', { ordinal: 0 }, 'streaming'],
    ['session.reasoning.delta', { ordinal: 0, delta: '?' }, 'streaming'],
    ['session.reasoning.ended', { ordinal: 0, text: 'final' }, 'streaming'],
    ['session.tool.input.started', { id: 'call', name: 'shell' }, 'streaming'],
    ['session.tool.input.delta', { id: 'call', delta: 'x' }, 'streaming'],
    ['session.tool.input.ended', { id: 'call', text: '{}' }, 'streaming'],
    ['session.tool.called', { id: 'call', input: {}, executed: true }, 'streaming'],
    ['session.tool.progress', { id: 'call', metadata: { progress: 1 } }, 'running'],
    ['session.tool.success', { id: 'call', executed: true, content: [] }, 'running'],
    [
      'session.tool.failed',
      { id: 'call', executed: true, error: { type: 'a', message: 'b' } },
      'streaming',
    ],
  ];
  for (const [type, payload, toolStatus] of cases) {
    const reads: string[] = [];
    const messages = [trackedAnswer(reads, toolStatus)];
    const originalContent = messages[0]?.message.content;
    const projection = projectNativeEvent(
      messages,
      frame(type, { assistantMessageID: 'msg_answer', ...payload }, 2)
    );
    expect(reads).toEqual([]);
    expect(projection.changed).toHaveLength(1);
    const nextContent = projection.changed?.[0]?.message.content;
    expect(nextContent?.[2]).toBe(originalContent?.[2]);
    expect(nextContent?.[3]).toBe(originalContent?.[3]);
  }
});

test('top-level step frames keep the content array reference without reading its parts', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      'session.step.started',
      {
        assistantMessageID: 'msg_answer',
        started: 5,
        agent: 'build',
        model: { providerID: 'vendor', id: 'model' },
      },
    ],
    ['session.step.streamed', { assistantMessageID: 'msg_answer' }],
    ['session.step.ended', { assistantMessageID: 'msg_answer', finish: 'stop', cost: 1, tokens }],
    [
      'session.step.failed',
      {
        assistantMessageID: 'msg_answer',
        finish: 'error',
        error: { type: 'a', message: 'b' },
      },
    ],
    [
      'session.retry.scheduled',
      {
        assistantMessageID: 'msg_answer',
        attempt: 1,
        at: 5,
        error: { type: 'a', message: 'b' },
      },
    ],
  ];
  for (const [type, payload] of cases) {
    const reads: string[] = [];
    const messages = [trackedAnswer(reads)];
    const originalContent = messages[0]?.message.content;
    const projection = projectNativeEvent(messages, frame(type, payload, 2));
    expect(reads).toEqual([]);
    expect(projection.changed).toHaveLength(1);
    expect(projection.changed?.[0]?.message.content).toBe(originalContent);
  }
});

test('starting a new step closes the prior assistant without reading its content parts', () => {
  const reads: string[] = [];
  const messages = [trackedAnswer(reads)];
  const originalContent = messages[0]?.message.content;
  const projection = projectNativeEvent(
    messages,
    frame(
      'session.step.started',
      {
        assistantMessageID: 'msg_new',
        started: 9,
        agent: 'build',
        model: { providerID: 'vendor', id: 'model' },
      },
      2
    )
  );
  expect(reads).toEqual([]);
  expect(projection.messages[0]?.message.content).toBe(originalContent);
  expect(projection.messages[1]?.message.id).toBe('msg_new');
});

test('tool progress and lifecycle frames update only the targeted part', () => {
  const reads: string[] = [];
  const running = [trackedAnswer(reads, 'running')];
  const progressed = projectNativeEvent(
    running,
    frame(
      'session.tool.progress',
      { assistantMessageID: 'msg_answer', id: 'call', metadata: { progress: 2 } },
      2
    )
  );
  expect(progressed.changed?.[0]?.message.content?.[4]?.state).toEqual({
    status: 'running',
    input: {},
    metadata: { progress: 2 },
  });
  expect(progressed.changed?.[0]?.message.content?.[2]).toBe(running[0]?.message.content?.[2]);

  const completed = projectNativeEvent(
    progressed.messages,
    frame(
      'session.tool.success',
      { assistantMessageID: 'msg_answer', id: 'call', executed: true, content: [] },
      3
    )
  );
  expect(completed.changed?.[0]?.message.content?.[4]).toEqual({
    type: 'tool',
    id: 'call',
    name: 'shell',
    executed: true,
    time: { created: 1, completed: 3 },
    state: { status: 'completed', input: {}, content: [] },
  });
});

test('late and out-of-state tool frames preserve no-op, incomplete, and error behavior', () => {
  const reads: string[] = [];
  const messages = [trackedAnswer(reads)];
  const completed = applyNativeEvent(
    messages,
    frame(
      'session.step.ended',
      { assistantMessageID: 'msg_answer', finish: 'stop', cost: 1, tokens },
      2
    )
  );
  const lateProgress = projectNativeEvent(
    completed,
    frame(
      'session.tool.progress',
      { assistantMessageID: 'msg_answer', id: 'call', metadata: { progress: 1 } },
      3
    )
  );
  expect(lateProgress.messages).toBe(completed);
  expect(lateProgress.changed).toEqual([]);

  const lateDelta = projectNativeEvent(
    completed,
    frame(
      'session.tool.input.delta',
      { assistantMessageID: 'msg_answer', id: 'call', delta: 'late' },
      4
    )
  );
  expect(lateDelta.messages).toBe(completed);
  expect(lateDelta.changed).toEqual([]);

  const missing = projectNativeEvent(
    messages,
    frame(
      'session.tool.success',
      { assistantMessageID: 'msg_answer', id: 'absent', executed: true, content: [] },
      5
    )
  );
  expect(missing.changed).toHaveLength(1);
  expect(missing.changed?.[0]).toEqual({ ...messages[0], incomplete: true });
  expect(missing.messages[0]?.message).toBe(messages[0]?.message);

  const outOfState = projectNativeEvent(
    messages,
    frame(
      'session.tool.success',
      { assistantMessageID: 'msg_answer', id: 'call', executed: true, content: [] },
      6
    )
  );
  expect(outOfState.changed?.[0]).toEqual(messages[0]);
  expect(outOfState.messages[0]).not.toBe(messages[0]);
});

test('a tail assistant delta exits the tail-first scan without reading earlier messages', () => {
  const reads: number[] = [];
  const guarded = Array.from({ length: 200 }, (_, index): NativeSnapshotMessage => {
    const message = {
      id: `msg_guard_${index}`,
      type: 'user' as const,
      text: 'unrelated',
      time: { created: index },
    };
    return {
      seq: index,
      get message() {
        reads.push(index);
        return message;
      },
    } as NativeSnapshotMessage;
  });
  const answer = startAnswer([other], 1)[1];
  if (!answer) throw new Error('Missing projected answer');
  const messages = [...guarded, answer];
  reads.length = 0;
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'x' }, 2)
  );
  expect(projection.changed).toHaveLength(1);
  expect(reads).toEqual([]);
});

test('mutable projection updates the owned array in place only after validation succeeds', () => {
  const messages = startAnswer([other], 1);
  const projection = projectNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'x' }, 2),
    undefined,
    { mutable: true }
  );
  expect(projection.messages).toBe(messages);
  expect(messages[1]).toBe(projection.changed?.[0]);
  expect(messages[1]?.message.content).toEqual([{ type: 'text', text: 'x' }]);

  const immutable = startAnswer([other], 1);
  const immutableContent = immutable[1]?.message.content;
  const immutableProjection = projectNativeEvent(
    immutable,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'y' }, 2)
  );
  expect(immutableProjection.messages).not.toBe(immutable);
  expect(immutable[1]?.message.content).toBe(immutableContent);

  const malformed = startAnswer([other], 1);
  const before = malformed[1];
  expect(() =>
    projectNativeEvent(
      malformed,
      frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 5 }, 2),
      undefined,
      { mutable: true }
    )
  ).toThrow();
  expect(malformed[1]).toBe(before);
  expect(malformed[1]?.message.content).toEqual(before?.message.content);
});

test('validates each native event payload field once per frame', () => {
  const messages = startAnswer([other], 1);
  let deltaReads = 0;
  const data: Record<string, unknown> = {
    sessionID: 'ses_native',
    assistantMessageID: 'msg_answer',
    ordinal: 0,
  };
  Object.defineProperty(data, 'delta', {
    enumerable: true,
    get() {
      deltaReads++;
      return 'x';
    },
  });
  const event = frame('session.text.delta', {}, 2);
  const body = event.body as { data: { data: Record<string, unknown> } };
  body.data.data = data;
  const projection = projectNativeEvent(messages, event);
  expect(projection.changed?.[0]?.message.content).toEqual([{ type: 'text', text: 'x' }]);
  expect(deltaReads).toBe(1);
});

test('native event schemas reject invalid ordinals and retain unknown message fields', () => {
  const messages = startAnswer([other], 1);
  for (const ordinal of ['0', -1, 1.5]) {
    expect(() =>
      projectNativeEvent(
        messages,
        frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal, delta: 'x' }, 2)
      )
    ).toThrow();
  }
  const model = { providerID: 'vendor', id: 'model', variant: 'high', metadata: { raw: true } };
  let projected = applyNativeEvent(
    messages,
    frame(
      'session.step.started',
      { assistantMessageID: 'msg_answer', started: 3, agent: 'plan', model },
      3
    )
  );
  expect(projected[1]?.message['model']).toEqual(model);
  expect(projected[1]?.message['metadata']).toEqual({ trace: { retained: true } });
  const extendedTokens = {
    ...tokens,
    total: 15,
    cache: { ...tokens.cache, retained: true },
  };
  projected = applyNativeEvent(
    projected,
    frame(
      'session.step.ended',
      { assistantMessageID: 'msg_answer', finish: 'stop', cost: 1, tokens: extendedTokens },
      4
    )
  );
  expect(projected[1]?.message['tokens']).toEqual(extendedTokens);
});

function largeAnswerTranscript(trailingCount: number) {
  const partReads = { count: 0 };
  const tracked = (part: ContentPart): ContentPart =>
    new Proxy(part, {
      get(target, key, receiver) {
        if (typeof key === 'string') partReads.count++;
        return Reflect.get(target, key, receiver);
      },
    });
  const content: ContentPart[] = [
    {
      type: 'tool',
      id: 'call_target',
      name: 'shell',
      time: { created: 1 },
      state: { status: 'streaming', input: '' },
    },
  ];
  for (let index = 1; index <= 100; index++)
    content.push(tracked({ type: index % 2 === 1 ? 'text' : 'reasoning', text: `part_${index}` }));
  for (let index = 0; index < 60; index++)
    content.push(
      tracked({
        type: 'tool',
        id: `call_other_${index}`,
        name: 'shell',
        time: { created: 1 },
        state: { status: 'streaming', input: '' },
      })
    );
  const trailingReads = { count: 0 };
  const trailing: NativeSnapshotMessage[] = Array.from({ length: trailingCount }, (_, index) => {
    const message = {
      id: `msg_trail_${index}`,
      type: 'user' as const,
      text: 'later',
      time: { created: index + 2 },
    };
    return {
      seq: index + 2,
      get message() {
        trailingReads.count++;
        return message;
      },
    } as NativeSnapshotMessage;
  });
  const answer: NativeSnapshotMessage = {
    seq: 1,
    message: {
      id: 'msg_answer',
      type: 'assistant',
      agent: 'plan',
      model: { providerID: 'vendor', id: 'model' },
      time: { created: 1 },
      content,
    },
  };
  return { messages: [answer, ...trailing], partReads, trailingReads };
}

test('repeated streamed deltas avoid transcript copies and part scans on warmed projections', () => {
  const { messages: initial, partReads, trailingReads } = largeAnswerTranscript(80);
  const originalContent = initial[0]?.message.content;
  const originalFirstPart = originalContent?.[0];
  let messages = initial;

  // Warm every targeted lookup once, then measure only the steady-state deltas.
  messages = applyNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 49, delta: 't' }, 2)
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.reasoning.delta',
      { assistantMessageID: 'msg_answer', ordinal: 49, delta: 'r' },
      3
    )
  );
  messages = applyNativeEvent(
    messages,
    frame(
      'session.tool.input.delta',
      { assistantMessageID: 'msg_answer', id: 'call_target', delta: 'i' },
      4
    )
  );
  const retained = messages;
  const retainedText = retained[0]?.message.content?.[99]?.text;
  partReads.count = 0;
  trailingReads.count = 0;
  resetNativeProjectionReads();
  for (let step = 0; step < 6; step++) {
    messages = applyNativeEvent(
      messages,
      frame(
        'session.text.delta',
        { assistantMessageID: 'msg_answer', ordinal: 49, delta: 't' },
        5 + step * 3
      )
    );
    messages = applyNativeEvent(
      messages,
      frame(
        'session.reasoning.delta',
        { assistantMessageID: 'msg_answer', ordinal: 49, delta: 'r' },
        6 + step * 3
      )
    );
    messages = applyNativeEvent(
      messages,
      frame(
        'session.tool.input.delta',
        { assistantMessageID: 'msg_answer', id: 'call_target', delta: 'i' },
        7 + step * 3
      )
    );
  }
  const reads = nativeProjectionReads();
  expect(reads).toBeLessThan(240);
  expect(partReads.count).toBe(0);
  expect(trailingReads.count).toBe(0);
  expect(messages[0]?.message.content?.[0]?.state?.input).toBe('iiiiiii');
  expect(messages[0]?.message.content?.[99]?.text).toBe('part_99ttttttt');
  expect(messages[0]?.message.content?.[100]?.text).toBe('part_100rrrrrrr');
  expect(initial[0]?.message.content).toBe(originalContent);
  expect(initial[0]?.message.content?.[0]).toBe(originalFirstPart);
  expect(retained[0]?.message.content?.[99]?.text).toBe(retainedText);
  expect(retained).toHaveLength(81);
});

test('mutable replay keeps transcript identity without scanning trailing entries or parts', () => {
  const { messages, partReads, trailingReads } = largeAnswerTranscript(80);
  const apply = (event: NativeEvent) => {
    const projection = projectNativeEvent(messages, event, undefined, { mutable: true });
    expect(projection.messages).toBe(messages);
    return projection;
  };
  apply(
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 49, delta: 't' }, 2)
  );
  apply(
    frame(
      'session.reasoning.delta',
      { assistantMessageID: 'msg_answer', ordinal: 49, delta: 'r' },
      3
    )
  );
  apply(
    frame(
      'session.tool.input.delta',
      { assistantMessageID: 'msg_answer', id: 'call_target', delta: 'i' },
      4
    )
  );
  const retainedEntry = messages[0];
  const retainedContent = retainedEntry?.message.content;
  partReads.count = 0;
  trailingReads.count = 0;
  resetNativeProjectionReads();
  for (let step = 0; step < 5; step++) {
    apply(
      frame(
        'session.text.delta',
        { assistantMessageID: 'msg_answer', ordinal: 49, delta: 't' },
        5 + step * 3
      )
    );
    apply(
      frame(
        'session.reasoning.delta',
        { assistantMessageID: 'msg_answer', ordinal: 49, delta: 'r' },
        6 + step * 3
      )
    );
    apply(
      frame(
        'session.tool.input.delta',
        { assistantMessageID: 'msg_answer', id: 'call_target', delta: 'i' },
        7 + step * 3
      )
    );
  }
  expect(nativeProjectionReads()).toBeLessThan(240);
  expect(partReads.count).toBe(0);
  expect(trailingReads.count).toBe(0);
  expect(messages[0]).not.toBe(retainedEntry);
  expect(retainedEntry?.message.content).toBe(retainedContent);
  expect(retainedEntry?.message.content?.[99]?.text).toBe('part_99t');
  expect(messages[0]?.message.content?.[99]?.text).toBe('part_99tttttt');
  expect(messages[0]?.message.content?.[100]?.text).toBe('part_100rrrrrr');
  expect(messages[0]?.message.content?.[0]?.state?.input).toBe('iiiiii');
});

test('content replacement invalidates cached part indexes and external mutation is handled', () => {
  let messages = startAnswer([other], 1);
  const initialContent = [
    { type: 'reasoning' as const, text: 'thought' },
    { type: 'text' as const, text: 'before' },
  ];
  messages = applyNativeEvent(
    messages,
    frame(
      'session.message.content.updated',
      { messageID: 'msg_answer', content: initialContent },
      2
    )
  );
  const answer = messages[1];
  if (answer) messages[1] = { ...answer, partOrdinals: [0, 1] };
  messages = applyNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: '!' }, 3)
  );
  const retainedContent = messages[1]?.message.content;
  const replacement = [
    { type: 'text' as const, text: 'new' },
    { type: 'reasoning' as const, text: 'why' },
  ];
  const replaced = projectNativeEvent(
    messages,
    frame('session.message.content.updated', { messageID: 'msg_answer', content: replacement }, 4)
  );
  expect(replaced.messages[1]?.message.content).toEqual(replacement);
  expect(replaced.messages[1]?.partOrdinals).toBeUndefined();
  expect(messages[1]?.message.content).toBe(retainedContent);
  expect(messages[1]?.message.content?.[1]).toEqual({ type: 'text', text: 'before!' });
  const afterReplacement = applyNativeEvent(
    replaced.messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'z' }, 5)
  );
  expect(afterReplacement[1]?.message.content).toEqual([
    { type: 'text', text: 'newz' },
    { type: 'reasoning', text: 'why' },
  ]);

  const content = afterReplacement[1]?.message.content as ContentPart[] | undefined;
  if (!content) throw new Error('Missing projected content');
  content[1] = { type: 'reasoning', text: 'mutated' };
  const afterMutation = applyNativeEvent(
    afterReplacement,
    frame(
      'session.reasoning.delta',
      { assistantMessageID: 'msg_answer', ordinal: 0, delta: '?' },
      6
    )
  );
  expect(afterMutation[1]?.message.content).toEqual([
    { type: 'text', text: 'newz' },
    { type: 'reasoning', text: 'mutated?' },
  ]);
});

test('missing ordinals reuse scanned indexes across repeated incomplete deltas', () => {
  const content: ContentPart[] = [];
  const reads = { count: 0 };
  for (let index = 0; index < 120; index++)
    content.push(
      new Proxy(
        { type: index % 2 === 0 ? ('text' as const) : ('reasoning' as const), text: `p${index}` },
        {
          get(target, key, receiver) {
            if (typeof key === 'string') reads.count++;
            return Reflect.get(target, key, receiver);
          },
        }
      )
    );
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_answer',
        type: 'assistant',
        time: { created: 1 },
        content,
      },
    },
  ];
  let projected = applyNativeEvent(
    messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'warm' }, 2)
  );
  const missingFirst = projectNativeEvent(
    projected,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 999, delta: 'gap' }, 3)
  );
  expect(missingFirst.changed?.[0]?.incomplete).toBe(true);
  projected = missingFirst.messages;
  reads.count = 0;
  resetNativeProjectionReads();
  for (let step = 0; step < 4; step++) {
    const projection = projectNativeEvent(
      projected,
      frame(
        'session.text.delta',
        { assistantMessageID: 'msg_answer', ordinal: 999, delta: 'gap' },
        4 + step
      )
    );
    expect(projection.changed?.[0]?.incomplete).toBe(true);
    projected = projection.messages;
  }
  expect(nativeProjectionReads()).toBeLessThan(100);
  expect(reads.count).toBe(0);
});

test('duplicate tool ids target the last matching part through started and deltas', () => {
  const toolPart = (id: string, name: string): ContentPart => ({
    type: 'tool',
    id,
    name,
    time: { created: 1 },
    state: { status: 'streaming', input: '' },
  });
  const messages: NativeSnapshotMessage[] = [
    {
      seq: 1,
      message: {
        id: 'msg_answer',
        type: 'assistant',
        time: { created: 1 },
        content: [
          toolPart('dup', 'first'),
          { type: 'text', text: 'between' },
          toolPart('dup', 'last'),
        ],
      },
    },
  ];
  let projected = applyNativeEvent(
    messages,
    frame(
      'session.tool.input.delta',
      { assistantMessageID: 'msg_answer', id: 'dup', delta: 'a' },
      2
    )
  );
  expect(projected[0]?.message.content?.[0]?.state?.input).toBe('');
  expect(projected[0]?.message.content?.[2]?.state?.input).toBe('a');
  projected = applyNativeEvent(
    projected,
    frame(
      'session.tool.input.started',
      { assistantMessageID: 'msg_answer', id: 'dup', name: 'third' },
      3
    )
  );
  expect(projected[0]?.message.content).toHaveLength(4);
  expect(projected[0]?.message.content?.[2]?.state?.input).toBe('a');
  expect(projected[0]?.message.content?.[3]?.state?.input).toBe('');
  projected = applyNativeEvent(
    projected,
    frame(
      'session.tool.input.delta',
      { assistantMessageID: 'msg_answer', id: 'dup', delta: 'b' },
      4
    )
  );
  expect(projected[0]?.message.content?.[0]?.state?.input).toBe('');
  expect(projected[0]?.message.content?.[2]?.state?.input).toBe('a');
  expect(projected[0]?.message.content?.[3]?.state?.input).toBe('b');
});

test('budget trimming invalidates transcript indexes and preserves retained history', () => {
  const large = 'x'.repeat(20 * 1024 * 1024);
  let held: NativeSnapshotMessage[] = [];
  for (let seq = 1; seq <= 3; seq++)
    held = applyNativeEvent(held, frame('session.synthetic', { text: large }, seq));
  const withAnswer = startAnswer(held, 4);
  const warmed = projectNativeEvent(
    withAnswer,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'a' }, 5)
  );
  expect(warmed.messages).toHaveLength(4);
  const beforeTrim = warmed.messages;
  const replacedText = 'y'.repeat(2 * 1024 * 1024 - 64);
  const replacedContent = Array.from({ length: 4 }, () => ({
    type: 'text' as const,
    text: replacedText,
  }));
  const trimmed = projectNativeEvent(
    beforeTrim,
    frame(
      'session.message.content.updated',
      { messageID: 'msg_answer', content: replacedContent },
      6
    )
  );
  expect(trimmed.changed).toBeUndefined();
  expect(trimmed.messages.map(item => item.seq)).toEqual([2, 3, 4]);
  expect(beforeTrim.map(item => item.seq)).toEqual([1, 2, 3, 4]);
  expect(beforeTrim.at(-1)?.message.content?.[0]?.text).toBe('a');
  const after = applyNativeEvent(
    trimmed.messages,
    frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'b' }, 7)
  );
  expect(after.at(-1)?.message.content?.[0]?.text).toHaveLength(replacedText.length + 1);
  expect(after.at(-1)?.message.content?.[0]?.text?.endsWith('yb')).toBe(true);
});

test('native event schemas retain nested unknown fields', () => {
  const error = {
    type: 'provider',
    message: 'failed',
    response: { body: 'quota', headers: { requestID: 'req_1' } },
    metadata: { retained: true },
  };
  let projected = applyNativeEvent(
    startAnswer([other], 1),
    frame('session.step.failed', { assistantMessageID: 'msg_answer', error }, 2)
  );
  expect(projected[1]?.message['error']).toEqual(error);

  const content = [
    {
      type: 'reasoning',
      text: 'reasoned',
      time: { created: 1, completed: 2, extra: 'kept' },
      extra: 'part',
    },
  ];
  projected = applyNativeEvent(
    projected,
    frame('session.message.content.updated', { messageID: 'msg_answer', content }, 3)
  );
  expect(projected[1]?.message['content']).toEqual(content);

  const mediaUri = `media:${'a'.repeat(64)}`;
  const files = [
    {
      mime: 'image/png',
      name: 'inline.png',
      data: 'AA==',
      extra: 'attachment',
      source: { type: 'inline', extra: 'source' },
    },
    {
      mime: 'image/png',
      uri: mediaUri,
      extra: 'attachment',
      source: { type: 'uri', uri: mediaUri, extra: 'source' },
    },
  ];
  projected = applyNativeEvent(
    projected,
    frame(
      'session.inbox.enqueued',
      { inboxID: 'msg_inbox', item: { type: 'user', payload: { text: 'hello', files } } },
      4
    )
  );
  expect(projected.at(-1)?.message['files']).toEqual(files);
});

test('index caches do not retain projected arrays after callers release them', async () => {
  const prime = () => {
    let messages = startAnswer([], 1);
    messages = applyNativeEvent(
      messages,
      frame('session.text.delta', { assistantMessageID: 'msg_answer', ordinal: 0, delta: 'a' }, 2)
    );
    const content = messages[0]?.message.content;
    if (!content) throw new Error('Missing projected content');
    return { transcript: new WeakRef<object>(messages), content: new WeakRef<object>(content) };
  };
  const { transcript, content } = prime();
  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc') as () => void;
  for (let attempt = 0; attempt < 20; attempt++) {
    gc();
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(transcript.deref()).toBeUndefined();
  expect(content.deref()).toBeUndefined();
});
