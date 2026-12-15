import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveBaseSha } from './resolve-base-sha.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);

function fakeGit(map) {
  return args => map[args.join(' ')] ?? '';
}

test('pull_request prefers HEAD^1 when HEAD is the PR merge commit', () => {
  const git = fakeGit({
    'rev-list --parents -n 1 HEAD': `${D} ${B} ${C}`,
    [`rev-parse --verify ${B}^{commit}`]: B,
    [`rev-parse --verify ${A}^{commit}`]: A,
  });
  assert.equal(
    resolveBaseSha({ eventName: 'pull_request', prBaseSha: A, prHeadSha: C }, git),
    B
  );
});

test('pull_request falls back to merge-base when HEAD is not a PR merge commit', () => {
  const git = fakeGit({
    'rev-list --parents -n 1 HEAD': `${C} ${A}`,
    [`rev-parse --verify ${B}^{commit}`]: B,
    [`merge-base ${B} HEAD`]: A,
    [`rev-parse --verify ${A}^{commit}`]: A,
  });
  assert.equal(
    resolveBaseSha({ eventName: 'pull_request', prBaseSha: B, prHeadSha: C }, git),
    A
  );
});

test('merge_group uses mergeGroupBaseSha when valid and fails closed when absent', () => {
  const git = fakeGit({ [`rev-parse --verify ${A}^{commit}`]: A });
  assert.equal(resolveBaseSha({ eventName: 'merge_group', mergeGroupBaseSha: A }, git), A);
  assert.equal(resolveBaseSha({ eventName: 'merge_group', mergeGroupBaseSha: B }, git), '');
});

test('push uses pushBeforeSha and rejects all-zeros or missing commit', () => {
  const git = fakeGit({ [`rev-parse --verify ${A}^{commit}`]: A });
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: A }, git), A);
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: '0'.repeat(40) }, git), '');
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: B }, git), '');
});
