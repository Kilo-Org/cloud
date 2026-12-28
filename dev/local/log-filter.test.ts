import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import test from 'node:test';

const filterPath = path.join(import.meta.dirname, 'log-filter.awk');

/**
 * Runs the real pipe-pane filter over one stream. `LC_ALL=C` makes awk work on
 * bytes, so UTF-8 multibyte characters pass through unchanged; a UTF-8 locale
 * makes macOS awk abort on the first non-ASCII character.
 */
function runFilter(input: string): string {
  return execFileSync('awk', ['-f', filterPath], {
    input,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
}

test('strips CSI color sequences', () => {
  assert.equal(runFilter('plain \x1b[31mred\x1b[0m\n'), 'plain red\n');
});

test('strips OSC sequences terminated by BEL or ST', () => {
  assert.equal(runFilter('a\x1b]0;window title\x07b\n'), 'ab\n');
  assert.equal(runFilter('a\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\b\n'), 'alinkb\n');
});

test('strips DCS, SOS, PM and APC control strings', () => {
  for (const introducer of ['P', 'X', '^', '_']) {
    assert.equal(runFilter(`a\x1b${introducer}payload\x1b\\b\n`), 'ab\n');
  }
});

test('strips two-character escape sequences', () => {
  assert.equal(runFilter('a\x1b(Bb\n'), 'ab\n');
  assert.equal(runFilter('a\x1b#8b\n'), 'ab\n');
  assert.equal(runFilter('a\x1b=b\n'), 'ab\n');
});

test('carriage return overwrites the pending line', () => {
  assert.equal(runFilter('first\rsecond\n'), 'second\n');
  assert.equal(runFilter('first\r\x1b[Ksecond\n'), 'second\n');
  // Two carriage returns: the second resets the already-empty line.
  assert.equal(runFilter('a\r\r\n'), '\n');
});

test('CRLF keeps the line instead of overwriting it', () => {
  assert.equal(runFilter('first\r\n'), 'first\n');
});

test('backspace deletes the previous character and cannot underflow', () => {
  assert.equal(runFilter('abc\bX\n'), 'abX\n');
  assert.equal(runFilter('\bX\n'), 'X\n');
});

test('keeps tab and drops other control characters', () => {
  assert.equal(runFilter('a\tb\x01\x1f\x7fc\n'), 'a\tbc\n');
});

test('flushes a trailing partial line at EOF', () => {
  assert.equal(runFilter('partial'), 'partial\n');
  assert.equal(runFilter('done\n'), 'done\n');
  assert.equal(runFilter(''), '');
});

test('drops an escape sequence left open at EOF', () => {
  assert.equal(runFilter('kept\x1b[12'), 'kept\n');
});

test('continues a control sequence across a newline', () => {
  // The Node filter was stateful across reads; tmux pane output can split a
  // sequence at a line boundary and the continuation must stay swallowed.
  assert.equal(runFilter('a\x1b[3\n1mb\n'), 'ab\n');
});

test('passes UTF-8 bytes through unchanged', () => {
  assert.equal(runFilter('héllo ✓ 日本\n'), 'héllo ✓ 日本\n');
});
