import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./filter-pages-matrix.mjs', import.meta.url));
const matrix = ['services/pages', 'services/other-worker'];

function filter(input, environment, pagesSource, deploySource) {
  return JSON.parse(
    execFileSync('node', [script, JSON.stringify(input), environment, pagesSource, deploySource], {
      encoding: 'utf8',
    })
  );
}

test('removes Pages only for a production matrix with both exact selectors set', () => {
  assert.deepEqual(filter(matrix, 'production', 'sts', 'sts'), ['services/other-worker']);
});

test('keeps Pages when either selector is off, wrong case or not production', () => {
  for (const [environment, pages, deploy] of [
    ['production', '', 'sts'],
    ['production', 'sts', ''],
    ['production', 'secret', 'sts'],
    ['production', 'sts', 'secret'],
    ['production', 'STS', 'sts'],
    ['production', 'sts', 'STS'],
    ['staging', 'sts', 'sts'],
  ]) {
    assert.deepEqual(
      filter(matrix, environment, pages, deploy),
      matrix,
      String([environment, pages, deploy])
    );
  }
});

test('rejects a matrix that is not a JSON array', () => {
  assert.throws(() => filter('{}', 'production', 'sts', 'sts'), /Command failed/);
  assert.throws(() => filter('nope', 'production', 'sts', 'sts'), /Command failed/);
});
