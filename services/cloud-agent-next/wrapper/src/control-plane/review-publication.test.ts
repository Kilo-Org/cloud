import { describe, expect, it } from 'bun:test';
import type { HarnessActivity } from './harness-activity.js';
import { createReviewPublication } from './review-publication.js';

const SESSION = 'ses_review';
const NOTICE_SOURCES = new Set(['no actionable output', '(?:output|token) limit']);

function createPublication() {
  return createReviewPublication({
    submit: async () => {},
    abortAndResume: () => {},
    warn: () => {},
    report: () => {},
    scheduler: {
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
    },
  });
}

function assistantMessage(id = 'msg_assistant', created = 1): HarnessActivity {
  return {
    type: 'message',
    message: { sessionId: SESSION, id, role: 'assistant', time: { created } },
  };
}

function textPart(messageId: string, id: string, text: string): HarnessActivity {
  return {
    type: 'part',
    part: { sessionId: SESSION, messageId, id, kind: 'text', text },
  };
}

function delta(messageId: string, partId: string, text: string): HarnessActivity {
  return { type: 'delta', sessionId: SESSION, messageId, partId, text };
}

function measureNoticeRegexCharacters(action: () => void): number {
  const originalTest = RegExp.prototype.test;
  let characters = 0;
  RegExp.prototype.test = function (this: RegExp, value: string) {
    if (typeof value === 'string' && NOTICE_SOURCES.has(this.source)) {
      characters += value.length;
    }
    return originalTest.call(this, value);
  };
  try {
    action();
  } finally {
    RegExp.prototype.test = originalTest;
  }
  return characters;
}

describe('review publication output-limit notices', () => {
  it('detects the two fragments when they arrive on different parts', () => {
    const publication = createPublication();
    publication.observeActivity(assistantMessage());
    publication.observeActivity(
      textPart('msg_assistant', 'output', 'The model reached its output limit. ')
    );
    expect(publication.failure()).toBeUndefined();
    publication.observeActivity(
      textPart('msg_assistant', 'actionable', 'No actionable output was produced.')
    );
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });
  });

  it('requires both fragments and keeps the bounded window per part', () => {
    const publication = createPublication();
    publication.observeActivity(assistantMessage());
    publication.observeActivity(textPart('msg_assistant', 'only', 'no actionable output'));
    expect(publication.failure()).toBeUndefined();
    publication.observeActivity(
      delta('msg_assistant', 'truncated', `${'a'.repeat(8192)}output limit`)
    );
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });

    const other = createPublication();
    other.observeActivity(assistantMessage());
    other.observeActivity(
      textPart('msg_assistant', 'truncated', `no actionable output${'a'.repeat(8192)}`)
    );
    other.observeActivity(textPart('msg_assistant', 'limit', 'output limit'));
    expect(other.failure()).toBeUndefined();
  });

  it('evicts the oldest part and its fragment flags at the 32-part bound', () => {
    const publication = createPublication();
    publication.observeActivity(assistantMessage());
    publication.observeActivity(textPart('msg_assistant', 'part-0', 'no actionable output'));
    for (let index = 1; index < 32; index++) {
      publication.observeActivity(textPart('msg_assistant', `part-${index}`, 'filler'));
    }
    publication.observeActivity(textPart('msg_assistant', 'part-32', 'output limit'));
    expect(publication.failure()).toBeUndefined();

    publication.observeActivity(textPart('msg_assistant', 'part-33', 'no actionable output'));
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });
  });

  it('clears buffered fragments and failure for a newer assistant message', () => {
    const publication = createPublication();
    publication.observeActivity(assistantMessage('msg_old', 1));
    publication.observeActivity(
      textPart('msg_old', 'part', 'The model reached its output limit. No actionable output.')
    );
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });

    publication.observeActivity(assistantMessage('msg_new', 2));
    expect(publication.failure()).toBeUndefined();
    publication.observeActivity(textPart('msg_new', 'part', 'output limit'));
    expect(publication.failure()).toBeUndefined();
    publication.observeActivity(textPart('msg_new', 'other', 'no actionable output'));
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });

    publication.observeActivity(assistantMessage('msg_older', 0));
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });
    publication.observeActivity(assistantMessage('msg_new', 2));
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });
  });

  it('matches only the changed part window and stops after recording failure', () => {
    const publication = createPublication();
    publication.observeActivity(assistantMessage());
    for (let index = 0; index < 32; index++) {
      publication.observeActivity(textPart('msg_assistant', `part-${index}`, 'a'.repeat(8192)));
    }

    const oneDeltaWork = measureNoticeRegexCharacters(() => {
      publication.observeActivity(delta('msg_assistant', 'part-0', 'b'));
    });
    expect(oneDeltaWork).toBeLessThanOrEqual(2 * 8192);
    expect(publication.failure()).toBeUndefined();

    measureNoticeRegexCharacters(() => {
      publication.observeActivity(
        delta(
          'msg_assistant',
          'part-1',
          'The model reached its output limit. No actionable output.'
        )
      );
    });
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });

    const postFailureWork = measureNoticeRegexCharacters(() => {
      publication.observeActivity(delta('msg_assistant', 'part-2', 'no actionable output'));
      publication.observeActivity(delta('msg_assistant', 'part-3', 'output limit'));
    });
    expect(postFailureWork).toBe(0);
    expect(publication.failure()).toEqual({ name: 'MessageOutputLengthError' });
  });
});
