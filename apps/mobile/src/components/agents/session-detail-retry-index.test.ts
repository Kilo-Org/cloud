import { describe, expect, it } from 'vitest';

import { type StoredMessage } from '@kilocode/cloud-agent-sdk';

import {
  indexMessagesById,
  resolveRetryPrompt,
  resolveRetryTarget,
} from './session-detail-content-helpers';
import { assistantMessage, userMessage } from './message-bubble-test-utils';

/** The assistant row that answers `parentID`, as server data links them. */
function withParent(message: StoredMessage, parentID: string): StoredMessage {
  if (message.info.role !== 'assistant') {
    return message;
  }
  return { ...message, info: { ...message.info, parentID } };
}

/** Counts map reads so the lookup cost is deterministic, not wall-clock. */
class CountingMap extends Map<string, StoredMessage> {
  work = 0;

  override get(key: string): StoredMessage | undefined {
    this.work += 1;
    return super.get(key);
  }

  override values(): MapIterator<StoredMessage> {
    this.work += this.size;
    return super.values();
  }

  override entries(): MapIterator<[string, StoredMessage]> {
    this.work += this.size;
    return super.entries();
  }

  override keys(): MapIterator<string> {
    this.work += this.size;
    return super.keys();
  }

  override forEach(
    callbackfn: (value: StoredMessage, key: string, map: Map<string, StoredMessage>) => void
  ): void {
    this.work += this.size;
    for (const [key, value] of super.entries()) {
      callbackfn(value, key, this);
    }
  }

  override [Symbol.iterator](): MapIterator<[string, StoredMessage]> {
    this.work += this.size;
    return super[Symbol.iterator]();
  }
}

describe('indexMessagesById', () => {
  it('indexes every message by its info id', () => {
    const user = userMessage('m1');
    const assistant = withParent(assistantMessage('m2'), 'm1');
    const byId = indexMessagesById([user, assistant]);

    expect(byId.size).toBe(2);
    expect(byId.get('m1')).toBe(user);
    expect(byId.get('m2')).toBe(assistant);
  });

  it('keeps the first row when an id repeats, matching Array.prototype.find', () => {
    const first = userMessage('m-dup');
    first.parts = [
      { id: 'first-text', sessionID: 'ses_1', messageID: 'm-dup', type: 'text', text: 'first' },
    ] as typeof first.parts;
    const second = userMessage('m-dup');
    second.parts = [
      { id: 'second-text', sessionID: 'ses_1', messageID: 'm-dup', type: 'text', text: 'second' },
    ] as typeof second.parts;
    const assistant = withParent(assistantMessage('m-asst'), 'm-dup');
    const rows = [first, second, assistant];

    const byId = indexMessagesById(rows);
    expect(byId.get('m-dup')).toBe(first);
    expect(resolveRetryTarget(assistant, byId)).toEqual(resolveRetryTarget(assistant, rows));
    expect(resolveRetryPrompt(assistant, byId)).toBe('first');
  });
});

describe('map-backed retry resolution', () => {
  it('matches array lookups for a matched user row', () => {
    const user = userMessage('m-user');
    const assistant = withParent(assistantMessage('m-asst'), 'm-user');
    const rows = [user, assistant];
    const byId = indexMessagesById(rows);

    expect(resolveRetryTarget(assistant, byId)).toEqual({
      prompt: 'hi',
      replacedMessageIds: ['m-asst', 'm-user'],
    });
    expect(resolveRetryTarget(assistant, byId)).toEqual(resolveRetryTarget(assistant, rows));
  });

  it('keeps a user row that carries extra content when looked up through the index', () => {
    const user = userMessage('m-user');
    user.parts = [
      ...user.parts,
      {
        id: 'm-user-file',
        sessionID: 'ses_1',
        messageID: 'm-user',
        type: 'file',
        mime: 'text/plain',
        url: 'x',
      },
    ] as typeof user.parts;
    const assistant = withParent(assistantMessage('m-asst'), 'm-user');
    const byId = indexMessagesById([user, assistant]);

    expect(resolveRetryTarget(assistant, byId)).toEqual({
      prompt: 'hi',
      replacedMessageIds: ['m-asst'],
    });
  });

  it('returns null for a missing or non-user parent looked up through the index', () => {
    const other = assistantMessage('m-other');
    const missingParent = withParent(assistantMessage('m-missing'), 'm-absent');
    const nonUserParent = withParent(assistantMessage('m-non-user'), 'm-other');
    const rows = [other, missingParent, nonUserParent];
    const byId = indexMessagesById(rows);

    expect(resolveRetryTarget(missingParent, byId)).toBeNull();
    expect(resolveRetryTarget(nonUserParent, byId)).toBeNull();
    expect(resolveRetryTarget(missingParent, byId)).toEqual(
      resolveRetryTarget(missingParent, rows)
    );
    expect(resolveRetryTarget(nonUserParent, byId)).toEqual(
      resolveRetryTarget(nonUserParent, rows)
    );
  });

  it('performs one map lookup per assistant row instead of scanning the transcript', () => {
    const rows: StoredMessage[] = [];
    const assistants: StoredMessage[] = [];
    for (let index = 0; index < 100; index += 1) {
      const user = userMessage(`u-${index}`);
      const assistant = withParent(assistantMessage(`a-${index}`), `u-${index}`);
      rows.push(user, assistant);
      assistants.push(assistant);
    }

    const byId = new CountingMap(indexMessagesById(rows));
    for (const assistant of assistants) {
      expect(resolveRetryPrompt(assistant, byId)).toBe('hi');
    }

    expect(byId.work).toBe(assistants.length);
  });
});
