import { expect, it } from 'vitest';
import { ModelError } from '../../core/model.js';
import { sseReader } from './sse.js';

const errorOf = (run: () => void): ModelError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ModelError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the read to fail');
};

it('holds an unfinished event until the rest of it arrives', () => {
  const read = sseReader();
  expect(read('data: {"a":')).toEqual([]);
  expect(read('1}\n\n')).toEqual(['{"a":1}']);
});

it('joins a data field written over two lines', () => {
  expect(sseReader()('data: one\ndata: two\n\n')).toEqual(['one\ntwo']);
});

it('reads two events out of one chunk', () => {
  expect(sseReader()('data: a\n\ndata: b\n\n')).toEqual(['a', 'b']);
});

it('skips a comment and the done marker but keeps the events around them', () => {
  expect(sseReader()('data: a\n\n: ping\n\ndata: [DONE]\n\ndata: b\n\n')).toEqual(['a', 'b']);
});

it('fails a stream whose unterminated line grows past the frame limit', () => {
  const read = sseReader();
  const chunk = 'a'.repeat(1024 * 1024 + 1);
  for (let count = 0; count < 3; count += 1) {
    expect(read(chunk)).toEqual([]);
  }
  expect(errorOf(() => read(chunk))).toMatchObject({ reason: 'stream' });
});

it('fails a stream whose frame grows past the frame limit', () => {
  const read = sseReader();
  const line = `data: ${'x'.repeat(1024 * 1024)}\n`;
  for (let count = 0; count < 3; count += 1) {
    expect(read(line)).toEqual([]);
  }
  expect(errorOf(() => read(line))).toMatchObject({ reason: 'stream' });
});
