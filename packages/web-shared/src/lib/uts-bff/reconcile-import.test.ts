import { decideReceipt } from './reconcile-import';

const digest = 'a'.repeat(64);

it('settles only an applied receipt with the exact snapshot digest', () => {
  expect(decideReceipt(null, digest)).toBe('retry');
  expect(decideReceipt({ applied: false, snapshotDigest: digest }, digest)).toBe('retry');
  expect(decideReceipt({ applied: true, snapshotDigest: digest }, digest)).toBe('completed');
  expect(decideReceipt({ applied: true, snapshotDigest: 'b'.repeat(64) }, digest)).toBe('mismatch');
  expect(decideReceipt({ applied: true, snapshotDigest: null }, digest)).toBe('mismatch');
});
