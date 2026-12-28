import { describe, expect, test } from 'vitest';
import { locateFrontmatterBlock } from './frontmatter-block';

function elapsedMs(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe('locateFrontmatterBlock', () => {
  test('returns none when the first line is not a delimiter', () => {
    expect(locateFrontmatterBlock('# Heading\nBody')).toEqual({ status: 'none' });
    expect(locateFrontmatterBlock(' ---\nBody')).toEqual({ status: 'none' });
    expect(locateFrontmatterBlock('----\nBody')).toEqual({ status: 'none' });
    expect(locateFrontmatterBlock('---x\nBody')).toEqual({ status: 'none' });
  });

  test('accepts trailing space and tab characters and at most one carriage return', () => {
    expect(locateFrontmatterBlock('--- \t\nkey: value\n---\r\nBody')).toEqual({
      status: 'ok',
      delimiter: '---',
      block: 'key: value',
      body: 'Body',
    });
    expect(locateFrontmatterBlock('+++\t \r\nkey: value\n+++')).toEqual({
      status: 'ok',
      delimiter: '+++',
      block: 'key: value',
      body: '',
    });
  });

  test('rejects extra carriage returns and non-blank trailing characters', () => {
    expect(locateFrontmatterBlock('---\r\r\nBody')).toEqual({ status: 'none' });
    expect(locateFrontmatterBlock('---  \r\r\nBody')).toEqual({ status: 'none' });
    expect(locateFrontmatterBlock('--- \f\nBody')).toEqual({ status: 'none' });
  });

  test('reports unterminated frontmatter when no matching closing delimiter exists', () => {
    expect(locateFrontmatterBlock('---\nkey: value\n+++\nBody')).toEqual({
      status: 'unterminated',
      delimiter: '---',
    });
    expect(locateFrontmatterBlock('---\nkey: value')).toEqual({
      status: 'unterminated',
      delimiter: '---',
    });
    expect(locateFrontmatterBlock('---')).toEqual({ status: 'none' });
  });

  test('handles LF and CRLF blocks with matching delimiters', () => {
    expect(locateFrontmatterBlock('---\r\nkey: value\r\n---\r\nBody')).toEqual({
      status: 'ok',
      delimiter: '---',
      block: 'key: value\r',
      body: 'Body',
    });
  });

  test('runs in linear time on long trailing whitespace runs', () => {
    const blanks = ' '.repeat(100_000);
    const tabs = '\t'.repeat(100_000);
    const inputs = [`${blanks}x\nBody`, `---${blanks}x\nBody`, `+++${tabs}\tx\nBody`];

    const duration = elapsedMs(() => {
      for (const input of inputs) {
        expect(locateFrontmatterBlock(input)).toEqual({ status: 'none' });
      }
    });

    expect(duration).toBeLessThan(500);
  });
});
