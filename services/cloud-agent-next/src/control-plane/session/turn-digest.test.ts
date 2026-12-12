import type { Kilo2Message } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';
import { buildTurnDigest, decodeToolRef, encodeToolRef } from './turn-digest.js';

function answer(id: string, content: NonNullable<Kilo2Message['content']>): Kilo2Message {
  return { id, type: 'assistant', time: { created: 1 }, content };
}

const text = (value: string) => ({ type: 'text', text: value });
const tool = (
  id: string,
  status: 'running' | 'completed' | 'error',
  output: string,
  error?: string
) => ({
  type: 'tool',
  id,
  name: 'bash',
  state: {
    status,
    input: { command: 'ls' },
    content: [{ type: 'text', text: output }],
    ...(error === undefined ? {} : { error: { type: 'tool', message: error } }),
  },
});

const digest = (answersNewestFirst: Kilo2Message[], max = 6000) =>
  buildTurnDigest({
    userText: 'fix the build',
    answersNewestFirst,
    failure: null,
    answeredWithLaterMessage: false,
    max,
  });

describe('tool refs', () => {
  it('round-trips ids that hold slashes, colons and non-ASCII text', () => {
    const ref = encodeToolRef('msg_1', 'call/a:b-é');
    expect(ref).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeToolRef(ref)).toEqual({ assistantMessageId: 'msg_1', callId: 'call/a:b-é' });
  });

  it.each([
    ['an empty ref', ''],
    ['a ref with path characters', 'a/b'],
    ['a ref without the part prefix', btoa('message/msg_1/call').replace(/=+$/, '')],
    ['a ref without a call id', btoa('part/msg_1/').replace(/=+$/, '')],
    ['a ref with invalid UTF-8', btoa('part/\xff/x').replace(/=+$/, '')],
    ['a ref that is too long', 'A'.repeat(1025)],
  ])('refuses %s', (_name, ref) => {
    expect(decodeToolRef(ref)).toBeNull();
  });
});

describe('buildTurnDigest', () => {
  it('lists the user message, then answers oldest first with tool lines', () => {
    const result = digest([
      answer('msg_2', [text('done')]),
      answer('msg_1', [text('looking'), tool('call_1', 'completed', 'ok')]),
    ]);
    expect(result.truncated).toBe(false);
    expect(result.text.split('\n')).toEqual([
      'user: fix the build',
      'agent: looking',
      'tool bash {"command":"ls"}',
      '  output: ok',
      'agent: done',
    ]);
  });

  it('names a ref for a clipped output, an error and a running tool', () => {
    const long = `${'x'.repeat(2000)} tail`;
    const result = digest([
      answer('msg_1', [
        tool('call_1', 'completed', long),
        tool('call_2', 'error', '', 'denied'),
        tool('call_3', 'running', ''),
      ]),
    ]);
    const lines = result.text.split('\n');
    expect(lines[2]).toMatch(/^ {2}output: …x+ tail \[full output: ref=/);
    expect(lines[2]).toContain(encodeToolRef('msg_1', 'call_1'));
    expect(lines[4]).toBe(`  error: denied [ref=${encodeToolRef('msg_1', 'call_2')}]`);
    expect(lines[6]).toBe(`  status: running [ref=${encodeToolRef('msg_1', 'call_3')}]`);
  });

  it('keeps the newest lines within the budget and marks the cut', () => {
    const answers = Array.from({ length: 40 }, (_, index) =>
      answer(`msg_${index}`, [text(`step ${index} ${'y'.repeat(80)}`)])
    ).reverse();
    const result = digest(answers, 1000);
    const lines = result.text.split('\n');
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(1000);
    expect(lines[0]).toBe('user: fix the build');
    expect(lines[1]).toBe('… earlier lines left out');
    expect(lines.at(-1)).toContain('step 39');
    expect(result.text).not.toContain('step 0 ');
  });

  it('fits part of the oldest line instead of dropping it', () => {
    const result = digest(
      [answer('msg_1', [text('a'.repeat(900)), text('b'.repeat(500)), text('c'.repeat(100))])],
      1000
    );
    const lines = result.text.split('\n');
    expect(result.truncated).toBe(true);
    expect(lines[1]).toMatch(/^agent: a+…$/);
    expect(lines.slice(2)).toEqual([`agent: ${'b'.repeat(500)}`, `agent: ${'c'.repeat(100)}`]);
    expect(result.text.length).toBeLessThanOrEqual(1000);
  });

  it('keeps part of a newest answer that alone exceeds the budget', () => {
    const result = digest([answer('msg_1', [text('z'.repeat(5000))])], 1000);
    const lines = result.text.split('\n');
    expect(result.truncated).toBe(true);
    expect(lines[1]).toMatch(/^agent: z+…$/);
    expect(result.text.length).toBeLessThanOrEqual(1000);
  });

  it('reports a line clipped below the budget as truncated', () => {
    const result = digest([answer('msg_1', [text('q'.repeat(5000))])], 6000);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(6000);
  });

  it('notes a batch answer and the failure', () => {
    const result = buildTurnDigest({
      userText: null,
      answersNewestFirst: [answer('msg_9', [text('both done')])],
      failure: 'interrupted',
      answeredWithLaterMessage: true,
      max: 6000,
    });
    expect(result.text.split('\n')).toEqual([
      'user: (not stored yet)',
      'agent: both done',
      'note: answered together with a later message',
      'failed: interrupted',
    ]);
  });

  it('reports a clipped user prompt or failure as truncated', () => {
    const clippedPrompt = buildTurnDigest({
      userText: 'u'.repeat(301),
      answersNewestFirst: [],
      failure: null,
      answeredWithLaterMessage: false,
      max: 6000,
    });
    expect(clippedPrompt.truncated).toBe(true);
    expect(clippedPrompt.text.split('\n')[0]).toMatch(/…$/);
    const clippedFailure = buildTurnDigest({
      userText: 'fix the build',
      answersNewestFirst: [],
      failure: 'f'.repeat(301),
      answeredWithLaterMessage: false,
      max: 6000,
    });
    expect(clippedFailure.truncated).toBe(true);
  });

  it('reads no answers once the budget is full', () => {
    let read = 0;
    function* answers() {
      for (let index = 0; index < 1000; index += 1) {
        read += 1;
        yield answer(`msg_${index}`, [text('z'.repeat(200))]);
      }
    }
    buildTurnDigest({
      userText: 'u',
      answersNewestFirst: answers(),
      failure: null,
      answeredWithLaterMessage: false,
      max: 1000,
    });
    expect(read).toBeLessThan(10);
  });
});
