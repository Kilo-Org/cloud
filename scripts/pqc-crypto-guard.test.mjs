import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './pqc-crypto-guard.mjs';

test('tracked production sources match the exact PQC waiver inventory', () => {
  assert.deepEqual(violations(trackedSources()), []);
});

test('reports every new occurrence, including Node sha1, non-PQ ALB, and EC P-256 keystore keys', () => {
  const source = `createHash('md5'); createHash("md5");
    crypto.subtle.digest(
      'SHA-1', bytes);
    createHash('sha1');
    ELBSecurityPolicy-TLS13-1-2-2021-06
    ELBSecurityPolicy-TLS13-1-2-PQ-2025-09
    ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07
    ec_paramgen_curve:P-256
    KeyGenParameterSpec.Builder(a, PURPOSE_ENCRYPT).setKeySize(128).build()
    KeyGenParameterSpec.Builder(b, PURPOSE_ENCRYPT).setKeySize(256).build()
    KeyGenParameterSpec.Builder(c, PURPOSE_SIGN).setKeySize(256).build()
    KeyGenParameterSpec.Builder(d, PURPOSE_SIGN).setAlgorithmParameterSpec(ECGenParameterSpec("secp384r1")).build()`;
  assert.deepEqual(violations([['new.ts', source]], ['PQC-031 MD5 new.ts']), [
    'Unwaived MD5 new.ts:1',
    'Unwaived SHA-1 new.ts:2',
    'Unwaived SHA-1 new.ts:4',
    'Unwaived ALB new.ts:5',
    'Unwaived P-256 new.ts:8',
    'Unwaived key-size new.ts:9',
    'Unwaived key-size new.ts:11',
  ]);
});

test('moving a legacy use requires removing the old waiver and fixing the new site', () => {
  assert.deepEqual(violations([['new.ts', "createHash('md5')"]], ['PQC-031 MD5 old.ts']), [
    'Unwaived MD5 new.ts:1',
    'Remove stale waiver: PQC-031 MD5 old.ts',
  ]);
});
