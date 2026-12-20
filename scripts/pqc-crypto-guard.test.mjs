import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './pqc-crypto-guard.mjs';

test('tracked production sources match the exact PQC waiver inventory', () => {
  assert.deepEqual(violations(trackedSources()), []);
});

test('reports every new occurrence, including a second use in a waived file', () => {
  const source = `createHash('md5'); createHash("md5");
    crypto.subtle.digest(
      'SHA-1', bytes);
    ELBSecurityPolicy-TLS13-1-2-2021-06
    ec_paramgen_curve:P-256
    KeyGenParameterSpec.Builder(a).setKeySize(128).build()
    KeyGenParameterSpec.Builder(b).setKeySize(256).build()`;
  assert.deepEqual(violations([['new.ts', source]], ['PQC-031 MD5 new.ts']), [
    'Unwaived MD5 new.ts:1',
    'Unwaived SHA-1 new.ts:2',
    'Unwaived ALB new.ts:4',
    'Unwaived P-256 new.ts:5',
    'Unwaived key-size new.ts:6',
  ]);
});

test('moving a legacy use requires removing the old waiver and fixing the new site', () => {
  assert.deepEqual(violations([['new.ts', "createHash('md5')"]], ['PQC-031 MD5 old.ts']), [
    'Unwaived MD5 new.ts:1',
    'Remove stale waiver: PQC-031 MD5 old.ts',
  ]);
});
