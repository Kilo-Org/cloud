import { describe, expect, it, vi } from 'vitest';

import { createSshTestDatabase } from '../database.test-helpers';
import { trustHostKey } from '../known-hosts';
import { judgeHostKey } from './host-key';

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `host-key-test-id-${next}`;
    },
  };
});

// `known-hosts` mints ids through `expo-crypto`, whose module load pulls the
// expo runtime into this project; the store's own suites mock it the same way.
vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));

const OFFERED = {
  hostPattern: '[web-1.kilo.test]:2222',
  algorithm: 'ssh-ed25519',
  fingerprintSha256: 'SHA256:offeredFingerprint',
};

describe('judgeHostKey', () => {
  it('calls an unstored host unknown', () => {
    const db = createSshTestDatabase();
    expect(judgeHostKey(db, OFFERED)).toEqual({ kind: 'unknown' });
  });

  it('trusts the stored key of the same algorithm', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: OFFERED.fingerprintSha256,
    });
    expect(judgeHostKey(db, OFFERED)).toEqual({ kind: 'trusted' });
  });

  it('reports the trusted fingerprint when the offered key differs', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:storedFingerprint',
    });
    expect(judgeHostKey(db, OFFERED)).toEqual({
      kind: 'mismatch',
      knownAlgorithm: OFFERED.algorithm,
      knownFingerprintSha256: 'SHA256:storedFingerprint',
    });
  });

  it('reports a mismatch when another algorithm is already pinned for the host', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'AAAAB3NzaC1yc2EAAAADAQABAAABAQStored',
      fingerprintSha256: 'SHA256:rsaFingerprint',
    });
    expect(judgeHostKey(db, OFFERED)).toEqual({
      kind: 'mismatch',
      knownAlgorithm: 'ssh-rsa',
      knownFingerprintSha256: 'SHA256:rsaFingerprint',
    });
  });

  it('trusts any pinned algorithm and reports the same-algorithm fingerprint on mismatch', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'AAAAB3NzaC1yc2EAAAADAQABAAABAQStored',
      fingerprintSha256: 'SHA256:rsaFingerprint',
    });
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: OFFERED.fingerprintSha256,
    });

    expect(judgeHostKey(db, OFFERED)).toEqual({ kind: 'trusted' });
    expect(
      judgeHostKey(db, { ...OFFERED, fingerprintSha256: 'SHA256:newEd25519Fingerprint' })
    ).toEqual({
      kind: 'mismatch',
      knownAlgorithm: OFFERED.algorithm,
      knownFingerprintSha256: OFFERED.fingerprintSha256,
    });
  });

  it('reports the algorithm-ordered fingerprint on a multi-key host', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'AAAAB3NzaC1yc2EAAAADAQABAAABAQStored',
      fingerprintSha256: 'SHA256:rsaFingerprint',
    });
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:ed25519Fingerprint',
    });

    expect(judgeHostKey(db, { ...OFFERED, algorithm: 'ecdsa-sha2-nistp256' })).toEqual({
      kind: 'mismatch',
      knownAlgorithm: 'ssh-ed25519',
      knownFingerprintSha256: 'SHA256:ed25519Fingerprint',
    });
  });

  it('trusts a pinned key when the offered pattern differs only by letter case', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: OFFERED.fingerprintSha256,
    });

    expect(judgeHostKey(db, { ...OFFERED, hostPattern: '[WEB-1.KILO.TEST]:2222' })).toEqual({
      kind: 'trusted',
    });
  });

  it('reports a mismatch when the offered pattern differs only by letter case', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern.toUpperCase(),
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:storedFingerprint',
    });

    expect(
      judgeHostKey(db, { ...OFFERED, hostPattern: OFFERED.hostPattern.toLowerCase() })
    ).toEqual({
      kind: 'mismatch',
      knownAlgorithm: OFFERED.algorithm,
      knownFingerprintSha256: 'SHA256:storedFingerprint',
    });
  });

  it('does not trust an offered key while a conflicting same-algorithm pin exists', () => {
    const db = createSshTestDatabase();
    db.runSync('drop trigger ssh_known_hosts_host_key_insert', []);
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:firstPin',
    });
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern.toUpperCase(),
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:secondPin',
    });

    expect(judgeHostKey(db, { ...OFFERED, fingerprintSha256: 'SHA256:secondPin' })).toEqual({
      kind: 'mismatch',
      knownAlgorithm: OFFERED.algorithm,
      knownFingerprintSha256: 'SHA256:firstPin',
    });
  });

  it('reports the earliest stored pin when no conflicting pin matches', () => {
    const db = createSshTestDatabase();
    db.runSync('drop trigger ssh_known_hosts_host_key_insert', []);
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:firstPin',
    });
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern.toUpperCase(),
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: 'SHA256:secondPin',
    });

    expect(judgeHostKey(db, { ...OFFERED, fingerprintSha256: 'SHA256:otherFingerprint' })).toEqual({
      kind: 'mismatch',
      knownAlgorithm: OFFERED.algorithm,
      knownFingerprintSha256: 'SHA256:firstPin',
    });
  });

  it('trusts an offered key only when every same-algorithm pin matches', () => {
    const db = createSshTestDatabase();
    db.runSync('drop trigger ssh_known_hosts_host_key_insert', []);
    for (const hostPattern of [OFFERED.hostPattern, OFFERED.hostPattern.toUpperCase()]) {
      trustHostKey(db, {
        hostPattern,
        keyAlgorithm: OFFERED.algorithm,
        publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
        fingerprintSha256: OFFERED.fingerprintSha256,
      });
    }

    expect(judgeHostKey(db, OFFERED)).toEqual({ kind: 'trusted' });
  });

  it('keeps pinning scoped to the host pattern and port', () => {
    const db = createSshTestDatabase();
    trustHostKey(db, {
      hostPattern: OFFERED.hostPattern,
      keyAlgorithm: OFFERED.algorithm,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIStored',
      fingerprintSha256: OFFERED.fingerprintSha256,
    });

    expect(judgeHostKey(db, { ...OFFERED, hostPattern: 'web-1.kilo.test' })).toEqual({
      kind: 'unknown',
    });
    expect(judgeHostKey(db, { ...OFFERED, hostPattern: '[web-1.kilo.test]:2200' })).toEqual({
      kind: 'unknown',
    });
  });
});
