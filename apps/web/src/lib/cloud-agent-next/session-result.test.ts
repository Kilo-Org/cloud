import { describe, expect, it } from '@jest/globals';
import type { SessionSnapshot } from '@/lib/session-ingest-client';
import { extractLastAssistantText } from './session-result';

function makeSnapshot(
  messages: Array<{
    role: string;
    parts: Array<{ type: string; text?: string; id?: string }>;
  }>
): SessionSnapshot {
  return {
    info: {},
    messages: messages.map((m, i) => ({
      info: { id: `msg_${i}`, role: m.role },
      parts: m.parts.map((p, j) => ({
        id: p.id ?? `part_${i}_${j}`,
        type: p.type,
        ...(p.text !== undefined ? { text: p.text } : {}),
      })),
    })),
  };
}

describe('extractLastAssistantText', () => {
  it('returns null for empty messages', () => {
    expect(extractLastAssistantText(makeSnapshot([]))).toBeNull();
  });

  it('returns null when no assistant messages exist', () => {
    const snapshot = makeSnapshot([{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }]);
    expect(extractLastAssistantText(snapshot)).toBeNull();
  });

  it('extracts text from a single assistant message', () => {
    const snapshot = makeSnapshot([
      { role: 'user', parts: [{ type: 'text', text: 'analyze this' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'The analysis shows...' }] },
    ]);
    expect(extractLastAssistantText(snapshot)).toBe('The analysis shows...');
  });

  it('returns the last assistant message when multiple exist', () => {
    const snapshot = makeSnapshot([
      { role: 'user', parts: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', parts: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'second answer' }] },
    ]);
    expect(extractLastAssistantText(snapshot)).toBe('second answer');
  });

  it('concatenates multiple text parts', () => {
    const snapshot = makeSnapshot([
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Part one. ' },
          { type: 'text', text: 'Part two.' },
        ],
      },
    ]);
    expect(extractLastAssistantText(snapshot)).toBe('Part one. Part two.');
  });

  it('skips non-text parts (tool calls, step-finish, etc.)', () => {
    const snapshot = makeSnapshot([
      {
        role: 'assistant',
        parts: [
          { type: 'tool', text: undefined },
          { type: 'text', text: 'The result is clear.' },
          { type: 'step-finish' },
        ],
      },
    ]);
    expect(extractLastAssistantText(snapshot)).toBe('The result is clear.');
  });

  it('skips assistant messages with empty text and returns earlier one', () => {
    const snapshot = makeSnapshot([
      { role: 'assistant', parts: [{ type: 'text', text: 'Earlier answer with content.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'followup' }] },
      { role: 'assistant', parts: [{ type: 'tool' }] },
    ]);
    expect(extractLastAssistantText(snapshot)).toBe('Earlier answer with content.');
  });

  it('skips parts where text is not a string', () => {
    const snapshot: SessionSnapshot = {
      info: {},
      messages: [
        {
          info: { id: 'msg_0', role: 'assistant' },
          parts: [
            { id: 'p1', type: 'text', text: undefined as unknown as string },
            { id: 'p2', type: 'text', text: 'valid text' },
          ],
        },
      ],
    };
    expect(extractLastAssistantText(snapshot)).toBe('valid text');
  });
});
