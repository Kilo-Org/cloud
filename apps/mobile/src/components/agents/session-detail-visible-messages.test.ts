import { describe, expect, it } from 'vitest';
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { restoreCanceledQueuedMessages } from './session-detail-content-helpers';
import { mergeSessionTranscript } from './session-transcript';
import { assistantMessage, userMessage } from './message-bubble-test-utils';

describe('restoreCanceledQueuedMessages', () => {
  it('keeps parent-before-reply order when it restores a canceled queued row', () => {
    const prompt = userMessage('z-prompt');
    const reply = assistantMessage('a-reply');
    const continuation = assistantMessage('b-continuation');
    reply.parts = userMessage(reply.info.id).parts;
    continuation.parts = userMessage(continuation.info.id).parts;
    const queued = userMessage('y-queued');
    const messages = [prompt, reply, continuation];
    const merged = restoreCanceledQueuedMessages(messages, new Map([[queued.info.id, queued]]));
    expect(merged.filter(message => message !== queued)).toEqual(messages);
    expect(
      mergeSessionTranscript(merged, [])
        .filter(item => item.type === 'message')
        .map(item => item.message.info.id)
    ).toEqual(['y-queued', 'z-prompt', 'a-reply', 'b-continuation']);
    expect(messages).toEqual([prompt, reply, continuation]);
  });

  it('restores an available parent before a reply that arrived after cancellation', () => {
    const prompt = userMessage('z-prompt');
    const reply = assistantMessage('a-reply');
    if (reply.info.role !== 'assistant') {
      throw new Error('expected assistant fixture');
    }
    reply.info.parentID = prompt.info.id;
    reply.info.sessionID = prompt.info.sessionID;
    expect(
      restoreCanceledQueuedMessages([reply], new Map([[prompt.info.id, prompt]])).map(
        message => message.info.id
      )
    ).toEqual(['z-prompt', 'a-reply']);
  });

  it('does not duplicate a canonical queued row or allocate when nothing needs restoring', () => {
    const prompt = userMessage('a-prompt');
    const messages = [prompt];
    expect(restoreCanceledQueuedMessages(messages, new Map([[prompt.info.id, prompt]]))).toBe(
      messages
    );
  });

  it('preserves the ID order of canceled rows and an already ordered transcript', () => {
    const first = userMessage('b-queued');
    const second = userMessage('d-queued');
    const messages = [userMessage('a-prompt'), assistantMessage('c-reply')];
    expect(
      restoreCanceledQueuedMessages(
        messages,
        new Map([
          [second.info.id, second],
          [first.info.id, first],
        ])
      ).map(message => message.info.id)
    ).toEqual(['a-prompt', 'b-queued', 'c-reply', 'd-queued']);
  });

  it('ignores duplicate canceled ids and lets an existing transcript row win', () => {
    const canonical = userMessage('b-row');
    const duplicate = userMessage('b-row');
    const queued = userMessage('c-queued');
    const messages = [userMessage('a-prompt'), canonical];
    const restored = restoreCanceledQueuedMessages(
      messages,
      new Map([
        [canonical.info.id, duplicate],
        [queued.info.id, queued],
      ])
    );
    expect(restored).toEqual([messages[0], canonical, queued]);
    expect(restored[1]).toBe(canonical);
    expect(restored[2]).toBe(queued);
  });

  it('inserts restored rows at their boundary in ID order regardless of map order', () => {
    const late = userMessage('e-queued');
    const early = userMessage('b-queued');
    const reply = assistantMessage('d-reply');
    if (reply.info.role === 'assistant') {
      reply.info.parentID = late.info.id;
      reply.info.sessionID = late.info.sessionID;
    }
    const prompt = userMessage('a-prompt');
    const messages = [prompt, reply];
    const restored = restoreCanceledQueuedMessages(
      messages,
      new Map([
        [late.info.id, late],
        [early.info.id, early],
      ])
    );
    expect(restored).toEqual([prompt, early, late, reply]);
    expect(restored[0]).toBe(prompt);
    expect(restored[1]).toBe(early);
    expect(restored[2]).toBe(late);
    expect(restored[3]).toBe(reply);
  });

  it('reads message ids a linear number of times when restoring many rows', () => {
    let idReads = 0;
    const counted = (message: StoredMessage): StoredMessage => ({
      ...message,
      info: Object.defineProperty({ ...message.info }, 'id', {
        enumerable: true,
        get() {
          idReads += 1;
          return message.info.id;
        },
      }),
    });
    const messages = Array.from({ length: 400 }, (_, index) =>
      counted(userMessage(`m${String(index * 2).padStart(4, '0')}`))
    );
    const canceled = new Map<string, StoredMessage>();
    for (let index = 0; index < 20; index += 1) {
      const message = counted(userMessage(`m${String(index * 2 + 1).padStart(4, '0')}`));
      canceled.set(message.info.id, message);
    }
    const readCountStart = idReads;
    const restored = restoreCanceledQueuedMessages(messages, canceled);
    const reads = idReads - readCountStart;
    expect(restored).toHaveLength(messages.length + canceled.size);
    expect(reads).toBeLessThanOrEqual(messages.length * 2 + canceled.size * 2 + 10);
  });
});
