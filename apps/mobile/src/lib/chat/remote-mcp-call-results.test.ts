import { beforeEach, describe, expect, it } from 'vitest';

import { forgetCallResults, mcpCallResultOf, rememberCallResult } from './remote-mcp-call-results';

/**
 * The answers kept for the rows that draw them: the newest is what a row asks
 * for, and nothing keeps a server's payload after its row is long gone.
 */

const answered = (callId: string, text: string) => ({
  tool: 'chart',
  callId,
  content: [{ type: 'text' as const, text }],
  structuredContent: undefined,
});

beforeEach(() => {
  forgetCallResults();
});

describe('the answers kept for a view', () => {
  it('keeps what a row asks for and drops the rest', () => {
    rememberCallResult(answered('call_1', 'one'));
    rememberCallResult(answered('call_2', 'two'));

    expect(mcpCallResultOf('call_2')?.callId).toBe('call_2');
    expect(mcpCallResultOf('call_1')?.callId).toBe('call_1');

    forgetCallResults();
    expect(mcpCallResultOf('call_1')).toBeUndefined();
  });

  it('keeps the newest answers, not an unbounded history', () => {
    for (let index = 0; index < 60; index += 1) {
      rememberCallResult(answered(`call_${String(index)}`, 'answer'));
    }

    expect(mcpCallResultOf('call_59')).toBeDefined();
    expect(mcpCallResultOf('call_0')).toBeUndefined();
  });

  it('keeps what fits and drops the oldest, so the size bound holds', () => {
    rememberCallResult(answered('call_old', 'x'.repeat(900_000)));
    rememberCallResult(answered('call_new', 'y'.repeat(900_000)));

    expect(mcpCallResultOf('call_new')).toBeDefined();
    expect(mcpCallResultOf('call_old')).toBeUndefined();
  });

  it('does not keep an answer that is over the bound on its own', () => {
    rememberCallResult(answered('call_kept', 'small'));
    rememberCallResult(answered('call_huge', 'x'.repeat(1_200_000)));

    expect(mcpCallResultOf('call_huge')).toBeUndefined();
    expect(mcpCallResultOf('call_kept')).toBeDefined();
  });

  it('keeps an answer whose serialized length is exactly the bound and drops one character more', () => {
    const exactId = 'call_exact';
    const exactBase = JSON.stringify(answered(exactId, '')).length;
    const exact = answered(exactId, 'x'.repeat(1_000_000 - exactBase));
    expect(JSON.stringify(exact).length).toBe(1_000_000);

    const overId = 'call_over_';
    const overBase = JSON.stringify(answered(overId, '')).length;
    const over = answered(overId, 'x'.repeat(1_000_001 - overBase));
    expect(JSON.stringify(over).length).toBe(1_000_001);

    rememberCallResult(exact);
    rememberCallResult(over);

    expect(mcpCallResultOf(exactId)).toBe(exact);
    expect(mcpCallResultOf(overId)).toBeUndefined();
  });

  it('drops an answer that fits raw but exceeds the bound once escaped', () => {
    const raw = '"'.repeat(600_000);
    expect(raw.length).toBeLessThan(1_000_000);

    rememberCallResult(answered('call_escaped', raw));

    expect(mcpCallResultOf('call_escaped')).toBeUndefined();
  });

  it('keeps an answer with many omitted properties that fits', () => {
    const structuredContent: Record<string, unknown> = { text: 'small' };
    for (let index = 0; index < 20_000; index += 1) {
      structuredContent[`${'u'.repeat(80)}_${String(index)}`] = undefined;
    }
    const answer = { ...answered('call_omitted', 'small'), structuredContent };

    rememberCallResult(answer);

    expect(mcpCallResultOf('call_omitted')).toBe(answer);
  });

  it('stops reading an answer once its lower bound is over the cap', () => {
    let readLater = false;
    const later: { type: 'text'; text: string } = { type: 'text', text: '' };
    Object.defineProperty(later, 'text', {
      enumerable: true,
      get() {
        readLater = true;
        return 'small';
      },
    });
    const answer = {
      ...answered('call_early', 'x'.repeat(1_200_000)),
      content: [{ type: 'text' as const, text: 'x'.repeat(1_200_000) }, later],
    };

    rememberCallResult(answer);

    expect(mcpCallResultOf('call_early')).toBeUndefined();
    expect(readLater).toBe(false);
  });
});
