import { describe, expect, it } from 'vitest';
import {
  SshSigningError,
  generateOpenSshEd25519KeyPair,
  parseOpenSshEd25519PrivateKey,
  signGitCommitSshSig,
  signGitCommitSshSigWithP384Key,
  sshP384PublicKeyFromSpkiDer,
  validateGitCommitForSigning,
  verifyGitCommitSshSig,
} from '../../src/ssh-signing';
import {
  TEST_COMMIT_BYTES,
  TEST_COMMIT_EMAIL,
  TEST_COMMIT_TIMESTAMP,
  TEST_EXPECTED_SSHSIG,
  TEST_SIGNING_PRIVATE_KEY_PEM,
  TEST_SIGNING_PUBLIC_KEY,
} from '../../src/ssh-signing.fixtures';

/**
 * Runs in real `workerd`. Byte equality with the fixture is the proof that
 * matters: the Node test runs real `ssh-keygen -Y verify` on that exact
 * fixture, and Ed25519 signatures are deterministic, so a matching signature
 * here is one ssh-keygen accepts from this runtime too.
 */
describe('SSH signing in workerd', () => {
  it('derives the public key from the seed', async () => {
    const parsed = await parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM);
    expect(parsed.publicKey).toBe(TEST_SIGNING_PUBLIC_KEY);
  });

  it('produces the ssh-keygen-verified fixture signature', async () => {
    const parsed = await parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM);
    const signature = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    expect(signature).toBe(TEST_EXPECTED_SSHSIG);
  });

  it('generates a key pair that round-trips', async () => {
    const generated = await generateOpenSshEd25519KeyPair();
    const parsed = await parseOpenSshEd25519PrivateKey(generated.privateKeyPem);
    expect(parsed.publicKey).toBe(generated.publicKey);
    const signature = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    expect(signature).toContain('-----BEGIN SSH SIGNATURE-----');
  });

  it('round-trips an ECDSA P-384 SSHSIG and rejects changed commit bytes', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, [
      'sign',
      'verify',
    ]);
    if (!('privateKey' in pair)) throw new Error('expected a key pair');
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
    if (!(spki instanceof ArrayBuffer)) throw new Error('expected SPKI');
    const publicKey = await sshP384PublicKeyFromSpkiDer(new Uint8Array(spki));
    const armor = await signGitCommitSshSigWithP384Key(
      publicKey,
      TEST_COMMIT_BYTES,
      pair.privateKey
    );
    expect(await verifyGitCommitSshSig(publicKey, TEST_COMMIT_BYTES, armor)).toBe(true);
    expect(await verifyGitCommitSshSig(publicKey, TEST_COMMIT_BYTES.subarray(1), armor)).toBe(
      false
    );
  });

  it('rejects a tampered key', async () => {
    const generated = await generateOpenSshEd25519KeyPair();
    const tampered = generated.privateKeyPem.replace(/[A-Za-z0-9+/]{20}/, 'AAAAAAAAAAAAAAAAAAAA');
    await expect(parseOpenSshEd25519PrivateKey(tampered)).rejects.toBeInstanceOf(SshSigningError);
  });

  it('validates raw commit bytes and rejects an existing signature', () => {
    expect(
      validateGitCommitForSigning(TEST_COMMIT_BYTES, {
        expectedEmail: TEST_COMMIT_EMAIL,
        nowMs: TEST_COMMIT_TIMESTAMP * 1000,
      })
    ).toEqual({ ok: true });
    const signed = new TextEncoder().encode(
      'tree 0123456789abcdef0123456789abcdef01234567\n' +
        'author Example Person <person@example.com> 1765200000 +0000\n' +
        'committer Example Person <1+octocat@users.noreply.github.com> 1765200000 +0000\n' +
        'gpgsig -----BEGIN PGP SIGNATURE-----\n abc\n\nmessage\n'
    );
    expect(validateGitCommitForSigning(signed)).toEqual({
      ok: false,
      reason: 'already_signed',
    });
  });
});
