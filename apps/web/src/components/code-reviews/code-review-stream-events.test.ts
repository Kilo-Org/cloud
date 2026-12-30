import {
  appendCodeReviewDisplayEvent,
  applyIncrementalTranscriptEntries,
  createCodeReviewEventBuffer,
  createPersistentTranscriptEntries,
  formatCodeReviewTimestamp,
  getTranscriptEntriesChange,
  toCodeReviewDisplayEvent,
} from './code-review-stream-events';
import type { CloudAgentEvent } from '@/lib/cloud-agent-next/event-types';

function event(streamEventType: string, data: unknown): CloudAgentEvent {
  return {
    eventId: 1,
    executionId: 'exec-1',
    sessionId: 'ses-1',
    streamEventType,
    timestamp: '2026-08-18T12:00:00.000Z',
    data,
  };
}

function kilocode(type: string, properties: unknown): CloudAgentEvent {
  return event('kilocode', { type, properties });
}

describe('toCodeReviewDisplayEvent', () => {
  it('shows started and complete stream events', () => {
    expect(toCodeReviewDisplayEvent(event('started', {}))).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Execution started',
      eventType: 'started',
    });
    expect(toCodeReviewDisplayEvent(event('complete', {}))).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Review completed',
      eventType: 'complete',
    });
  });

  it('shows live tool parts that use object state and part.tool', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_read',
            type: 'tool',
            tool: 'read',
            state: { status: 'running', input: { path: '/src/bug.ts' } },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Tool: read',
      content: '/src/bug.ts',
      eventType: 'tool',
      key: 'prt_read',
    });
  });

  it('shows completed tool parts so mid-run reconnects still render progress', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_bash',
            type: 'tool',
            name: 'bash',
            state: { status: 'completed', input: { command: 'ls src' } },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Tool: bash',
      content: 'ls src',
      eventType: 'tool',
      key: 'prt_bash',
    });
  });

  it('drops running tool ticks that have no part id', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            type: 'tool',
            tool: 'bash',
            state: { status: 'running', input: { command: 'sleep 10' } },
          },
        })
      )
    ).toBeNull();
  });

  it('skips pending tool parts', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            type: 'tool',
            tool: 'read',
            state: { status: 'pending', input: {} },
          },
        })
      )
    ).toBeNull();
  });

  it('shows canonical text parts while the review is running', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_text',
            sessionID: 'ses-1',
            messageID: 'msg-1',
            type: 'text',
            text: 'Looking at the diff now.',
            time: { start: 1787054400000 },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Looking at the diff now.',
      eventType: 'text',
      key: 'prt_text',
    });
  });

  it('preserves the full multiline text of long live responses', () => {
    const text = `${'Reviewing the changed files. '.repeat(20)}\nFinal finding after the preview limit.`;

    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: { id: 'prt_text', type: 'text', text },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: text,
      eventType: 'text',
      key: 'prt_text',
    });
  });

  it('preserves long tool commands without dropping their arguments', () => {
    const command = `pnpm test ${'src/components/code-reviews/review.test.ts '.repeat(5)}--runInBand`;

    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_bash',
            type: 'tool',
            tool: 'bash',
            state: { status: 'completed', input: { command } },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Tool: bash',
      content: command,
      eventType: 'tool',
      key: 'prt_bash',
    });
  });

  it('shows completed canonical text parts without a tool state', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_text',
            sessionID: 'ses-1',
            messageID: 'msg-1',
            type: 'text',
            text: 'Review summary',
            time: { start: 1787054400000, end: 1787054401000 },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Review summary',
      eventType: 'text',
      key: 'prt_text',
    });
  });

  it.each(['', '   '])('skips empty text parts: %j', text => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: { id: 'prt_text', type: 'text', text },
        })
      )
    ).toBeNull();
  });

  it('updates a text part in place as new text arrives', () => {
    const partial = toCodeReviewDisplayEvent(
      kilocode('message.part.updated', {
        part: { id: 'prt_text', type: 'text', text: 'Looking at' },
      })
    );
    const updated = toCodeReviewDisplayEvent(
      kilocode('message.part.updated', {
        part: { id: 'prt_text', type: 'text', text: 'Looking at the diff now.' },
      })
    );
    expect(partial).not.toBeNull();
    expect(updated).not.toBeNull();
    if (!partial || !updated) return;
    expect(appendCodeReviewDisplayEvent([partial], updated)).toEqual([updated]);
  });

  it('shows session.status when status is an object', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Agent working...',
      eventType: 'status',
    });
  });

  it('still accepts legacy string tool state and session status', () => {
    expect(
      toCodeReviewDisplayEvent(
        kilocode('message.part.updated', {
          part: {
            id: 'prt_grep',
            type: 'tool',
            name: 'grep',
            state: 'running',
            input: { query: 'TODO' },
          },
        })
      )
    ).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Tool: grep',
      content: 'TODO',
      eventType: 'tool',
      key: 'prt_grep',
    });
    expect(toCodeReviewDisplayEvent(kilocode('session.status', { status: 'idle' }))).toEqual({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'Agent idle',
      eventType: 'status',
    });
  });

  it('formats timestamps as 24-hour HH:MM:SS once per timestamp value', () => {
    const timestamp = '2026-08-18T12:34:56.000Z';
    const expected = new Date(timestamp).toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    expect(formatCodeReviewTimestamp(timestamp)).toBe(expected);
    expect(formatCodeReviewTimestamp('')).toBe('');
    expect(formatCodeReviewTimestamp('not-a-date')).toBe('Invalid Date');
  });

  it('updates keyed buffered events in place while preserving untouched entry references', () => {
    const first = {
      timestamp: '2026-08-18T12:00:00.000Z',
      message: 'First',
      eventType: 'text',
      key: 'part-1',
    };
    const second = {
      timestamp: '2026-08-18T12:00:01.000Z',
      message: 'Second',
      eventType: 'text',
      key: 'part-2',
    };
    const third = { timestamp: '2026-08-18T12:00:02.000Z', message: 'Third', eventType: 'text' };
    const updatedFirst = { ...first, message: 'First updated' };
    const buffer = createCodeReviewEventBuffer([first, second]);

    buffer.append(updatedFirst);
    buffer.append(third);
    const snapshot = buffer.snapshot();

    expect(buffer.size).toBe(3);
    expect(snapshot).toEqual([updatedFirst, second, third]);
    expect(snapshot[1]).toBe(second);
    expect(snapshot[2]).toBe(third);
    expect(buffer.snapshot()).not.toBe(snapshot);
  });

  it('batches many keyed updates without losing ordering', () => {
    const buffer = createCodeReviewEventBuffer();
    for (let index = 0; index < 100; index += 1) {
      buffer.append({
        timestamp: '2026-08-18T12:00:00.000Z',
        message: `row ${index}`,
        eventType: 'text',
        key: `part-${index}`,
      });
    }
    for (let index = 0; index < 100; index += 1) {
      buffer.append({
        timestamp: '2026-08-18T12:00:01.000Z',
        message: `row ${index} updated`,
        eventType: 'text',
        key: `part-${index}`,
      });
    }

    const snapshot = buffer.snapshot();
    expect(snapshot).toHaveLength(100);
    expect(snapshot[0].message).toBe('row 0 updated');
    expect(snapshot[99].message).toBe('row 99 updated');
  });

  it('replaces a keyed live event instead of appending another row', () => {
    const running = toCodeReviewDisplayEvent(
      kilocode('message.part.updated', {
        part: {
          id: 'prt_bash',
          type: 'tool',
          tool: 'bash',
          state: { status: 'running', input: { command: 'sleep 10' } },
        },
      })
    );
    const completed = toCodeReviewDisplayEvent(
      kilocode('message.part.updated', {
        part: {
          id: 'prt_bash',
          type: 'tool',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'sleep 10' } },
        },
      })
    );
    expect(running).not.toBeNull();
    expect(completed).not.toBeNull();
    if (!running || !completed) return;
    expect(appendCodeReviewDisplayEvent([running], completed)).toEqual([completed]);
  });

  it('updates keyed entries without copying or re-indexing the full transcript', () => {
    const entries = Array.from({ length: 4000 }, (_, index) => ({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: `row ${index}`,
      eventType: 'text',
      key: `part-${index}`,
    }));
    const buffer = createCodeReviewEventBuffer(entries);
    const before = buffer.snapshot();
    const updated = { ...entries[1200], message: 'row 1200 updated' };

    buffer.append(updated);
    const after = buffer.snapshot();

    expect(buffer.size).toBe(4000);
    expect(before[1200]?.message).toBe('row 1200');
    expect(after[1200]?.message).toBe('row 1200 updated');
    expect(after[1199]).toBe(entries[1199]);
    expect(after[1201]).toBe(entries[1201]);
    expect(before).not.toBe(after);
    expect(getTranscriptEntriesChange(before, after)).toEqual({
      full: false,
      start: 1200,
      removed: 1,
      added: 1,
      suffix: 2799,
    });
  });

  it('appends and truncates persistent transcript suffixes without snapshot copies', () => {
    const entries = Array.from({ length: 5000 }, (_, index) => ({
      timestamp: '2026-08-18T12:00:00.000Z',
      message: `row ${index}`,
      eventType: 'text',
      key: `part-${index}`,
    }));
    const persistent = createPersistentTranscriptEntries(entries);
    const appendedEntry = {
      timestamp: '2026-08-18T12:00:01.000Z',
      message: 'appended',
      eventType: 'text',
      key: 'appended',
    };
    const appended = applyIncrementalTranscriptEntries(persistent, 5000, [appendedEntry]);
    expect(appended).toHaveLength(5001);
    expect(appended[4999]).toBe(entries[4999]);
    expect(appended[5000]).toBe(appendedEntry);
    expect(getTranscriptEntriesChange(persistent, appended)).toEqual({
      full: false,
      start: 5000,
      removed: 0,
      added: 1,
      suffix: 0,
    });

    const replacement = {
      timestamp: '2026-08-18T12:00:02.000Z',
      message: 'replacement',
      eventType: 'text',
      key: 'replacement',
    };
    const truncated = applyIncrementalTranscriptEntries(persistent, 1200, [replacement]);
    expect(truncated).toHaveLength(1201);
    expect(truncated[1199]).toBe(entries[1199]);
    expect(truncated[1200]).toBe(replacement);
    expect(persistent[1200]).toBe(entries[1200]);
    expect(getTranscriptEntriesChange(persistent, truncated)).toEqual({
      full: false,
      start: 1200,
      removed: 3800,
      added: 1,
      suffix: 0,
    });
  });

  it('preserves ordering and duplicate unkeyed entries across persistent replacements', () => {
    const duplicateA = { timestamp: '', message: 'duplicate', eventType: 'status' };
    const duplicateB = { timestamp: '', message: 'duplicate', eventType: 'status' };
    const persistent = createPersistentTranscriptEntries([duplicateA, duplicateB]);
    const appended = applyIncrementalTranscriptEntries(persistent, 2, [duplicateA]);
    expect(appended).toHaveLength(3);
    expect(appended[0]).toBe(duplicateA);
    expect(appended[1]).toBe(duplicateB);
    expect(appended[2]).toBe(duplicateA);
    const full = createPersistentTranscriptEntries([duplicateB, duplicateA]);
    expect(getTranscriptEntriesChange(persistent, full).full).toBe(false);
    expect(full[0]).toBe(duplicateB);
    expect(full[1]).toBe(duplicateA);
  });

  it('keeps small-delta work bounded as transcript length grows', () => {
    for (const length of [500, 5000]) {
      const entries = Array.from({ length }, (_, index) => ({
        timestamp: '2026-08-18T12:00:00.000Z',
        message: `row ${index}`,
        eventType: 'text',
        key: `part-${index}`,
      }));
      const persistent = createPersistentTranscriptEntries(entries);
      const updated = createPersistentTranscriptEntries([
        ...entries.slice(0, 200),
        { ...entries[200], message: 'updated row' },
        ...entries.slice(201),
      ]);
      const change = getTranscriptEntriesChange(persistent, updated);
      expect(change.full).toBe(false);
      expect(change.start).toBe(200);
      expect(change.removed).toBe(1);
      expect(change.added).toBe(1);
    }
  });
});
