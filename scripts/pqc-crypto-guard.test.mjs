import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './pqc-crypto-guard.mjs';

test('tracked production sources match the exact PQC waiver inventory', () => {
  assert.deepEqual(violations(trackedSources()), []);
});

test('reports every new occurrence, including createHmac, SQL MD5(), non-PQ ALB, EC agree/sign, and RSA <3072 keys', () => {
  const source = `createHash('md5'); createHmac("md5", k);
    crypto.subtle.digest(
      'SHA-1', bytes);
    createHash('sha1'); createHmac('sha1', k);
    ELBSecurityPolicy-TLS13-1-2-2021-06
    ELBSecurityPolicy-TLS13-1-2-PQ-2025-09
    ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07
    ec_paramgen_curve:P-256
    KeyGenParameterSpec.Builder(a, PURPOSE_ENCRYPT).setKeySize(128).build()
    KeyGenParameterSpec.Builder(b, PURPOSE_ENCRYPT).setKeySize(256).build()
    KeyGenParameterSpec.Builder(c, PURPOSE_SIGN).setKeySize(256).build()
    KeyGenParameterSpec.Builder(d, PURPOSE_SIGN).setAlgorithmParameterSpec(ECGenParameterSpec("secp384r1")).build()
    KeyGenParameterSpec.Builder(e, PURPOSE_AGREE_KEY).setKeySize(256).build()
    KeyGenParameterSpec.Builder(f, PURPOSE_AGREE_KEY).setKeySize(384).build()
    KeyGenParameterSpec.Builder(g, PURPOSE_SIGN).setSignaturePaddings(SIGNATURE_PADDING_RSA_PSS).setKeySize(2048).build()
    KeyGenParameterSpec.Builder(h, PURPOSE_SIGN).setSignaturePaddings(SIGNATURE_PADDING_RSA_PSS).setKeySize(3072).build()
    KeyGenParameterSpec.Builder(i, PURPOSE_SIGN).setAlgorithmParameterSpec(RSAKeyGenParameterSpec(2048, F4)).build()
    KeyGenParameterSpec.Builder(j, PURPOSE_SIGN).setAlgorithmParameterSpec(RSAKeyGenParameterSpec(3072, F4)).build()
    SELECT MD5
    (col)`;
  assert.deepEqual(violations([['new.ts', source]], ['PQC-031 MD5 new.ts']), [
    'Unwaived MD5 new.ts:1',
    'Unwaived MD5 new.ts:19',
    'Unwaived SHA-1 new.ts:2',
    'Unwaived SHA-1 new.ts:4',
    'Unwaived SHA-1 new.ts:4',
    'Unwaived ALB new.ts:5',
    'Unwaived P-256 new.ts:8',
    'Unwaived key-size new.ts:9',
    'Unwaived key-size new.ts:11',
    'Unwaived key-size new.ts:13',
    'Unwaived key-size new.ts:15',
    'Unwaived key-size new.ts:17',
  ]);
});

test('moving a legacy use requires removing the old waiver and fixing the new site', () => {
  assert.deepEqual(violations([['new.ts', "createHash('md5')"]], ['PQC-031 MD5 old.ts']), [
    'Unwaived MD5 new.ts:1',
    'Remove stale waiver: PQC-031 MD5 old.ts',
  ]);
});
