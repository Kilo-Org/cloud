import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SshSigningError,
  generateOpenSshEd25519KeyPair,
  parseOpenSshEd25519PrivateKey,
  signGitCommitSshSig,
  validateGitCommitForSigning,
} from './ssh-signing';
const OPENSSH_PRIVATE_KEY_ARMOR_BEGIN = ['-----BEGIN OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const OPENSSH_PRIVATE_KEY_ARMOR_END = ['-----END OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');

import {
  TEST_COMMIT_BYTES,
  TEST_COMMIT_EMAIL,
  TEST_COMMIT_TIMESTAMP,
  TEST_EXPECTED_SSHSIG,
  TEST_SIGNING_PRIVATE_KEY_PEM,
  TEST_SIGNING_PUBLIC_KEY,
} from './ssh-signing.fixtures';

function withTempDirectory<T>(run: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'kilo-ssh-signing-'));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    const result = run(directory);
    if (result instanceof Promise) return result.finally(cleanup) as T;
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function generateSshKey(directory: string, args: string[]): string {
  const path = join(directory, `key-${args.join('-').replace(/[^a-z0-9-]/gi, '')}`);
  try {
    execFileSync('ssh-keygen', [...args, '-C', '', '-f', path], { stdio: 'pipe' });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? '';
    throw new Error(`ssh-keygen ${args.join(' ')} failed: ${stderr}`);
  }
  return readFileSync(path, 'utf8');
}

/** Real `ssh-keygen -Y verify` over the exact raw message bytes. */
function verifyWithSshKeygen(signature: string, message: Uint8Array): void {
  withTempDirectory(directory => {
    const signaturePath = join(directory, 'commit.sig');
    const allowedPath = join(directory, 'allowed_signers');
    writeFileSync(signaturePath, signature);
    writeFileSync(allowedPath, `${TEST_COMMIT_EMAIL} ${TEST_SIGNING_PUBLIC_KEY}\n`);
    execFileSync(
      'ssh-keygen',
      [
        '-Y',
        'verify',
        '-f',
        allowedPath,
        '-I',
        TEST_COMMIT_EMAIL,
        '-n',
        'git',
        '-s',
        signaturePath,
      ],
      { input: Buffer.from(message), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  });
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodePem(pem: string): Uint8Array {
  const body = pem
    .split('\n')
    .filter(line => !line.startsWith('-----') && line.length > 0)
    .join('');
  return Uint8Array.from(Buffer.from(body, 'base64'));
}

function encodePem(bytes: Uint8Array): string {
  const encoded = Buffer.from(bytes).toString('base64');
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += 70)
    lines.push(encoded.slice(index, index + 70));
  return `${OPENSSH_PRIVATE_KEY_ARMOR_BEGIN}\n${lines.join('\n')}\n${OPENSSH_PRIVATE_KEY_ARMOR_END}\n`;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
}

/** Returns the byte range of the 32-byte seed inside an OpenSSH ed25519 key blob. */
function seedRange(bytes: Uint8Array): { start: number; end: number } {
  let offset = 0;
  const take = (length: number) => {
    const start = offset;
    offset += length;
    return { start, end: offset };
  };
  const readString = () => {
    const length = readU32(bytes, offset);
    offset += 4;
    return take(length);
  };
  take(15);
  readString();
  readString();
  readString();
  take(4);
  readString();
  const section = readString();
  offset = section.start;
  take(8);
  readString();
  readString();
  const privateKeyLength = readU32(bytes, offset);
  offset += 4;
  if (privateKeyLength !== 64) throw new Error('unexpected private key length');
  return take(32);
}

describe('parseOpenSshEd25519PrivateKey', () => {
  it('accepts an unencrypted ed25519 key and derives the embedded public key', async () => {
    const parsed = await parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM);
    expect(parsed.publicKey).toBe(TEST_SIGNING_PUBLIC_KEY);
    expect(parsed.seed32).toHaveLength(32);
    expect(parsed.pub32).toHaveLength(32);
  });

  it('round-trips a generated key pair', async () => {
    const generated = await generateOpenSshEd25519KeyPair();
    expect(generated.privateKeyPem).toContain(OPENSSH_PRIVATE_KEY_ARMOR_BEGIN);
    expect(generated.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/);
    await expect(parseOpenSshEd25519PrivateKey(generated.privateKeyPem)).resolves.toMatchObject({
      publicKey: generated.publicKey,
    });
  });

  it('rejects a key whose seed does not produce its embedded public key', async () => {
    const bytes = decodePem(TEST_SIGNING_PRIVATE_KEY_PEM);
    const { start, end } = seedRange(bytes);
    const other = await generateOpenSshEd25519KeyPair();
    const otherSeed = (await parseOpenSshEd25519PrivateKey(other.privateKeyPem)).seed32;
    bytes.set(otherSeed, start);
    expect(end - start).toBe(32);
    await expect(parseOpenSshEd25519PrivateKey(encodePem(bytes))).rejects.toBeInstanceOf(
      SshSigningError
    );
  });

  it('rejects a passphrase-protected key', () =>
    withTempDirectory(async directory => {
      const pem = generateSshKey(directory, ['-t', 'ed25519', '-N', 'secret']);
      await expect(parseOpenSshEd25519PrivateKey(pem)).rejects.toHaveProperty(
        'reason',
        'invalid_private_key'
      );
    }));

  it('rejects an RSA key and an ECDSA key', () =>
    withTempDirectory(async directory => {
      const rsa = generateSshKey(directory, ['-t', 'rsa', '-b', '2048', '-N', '']);
      await expect(parseOpenSshEd25519PrivateKey(rsa)).rejects.toBeInstanceOf(SshSigningError);
      const ecdsa = generateSshKey(directory, ['-t', 'ecdsa', '-N', '']);
      await expect(parseOpenSshEd25519PrivateKey(ecdsa)).rejects.toBeInstanceOf(SshSigningError);
    }));

  it('rejects oversized input, wrong armor, and trailing garbage', async () => {
    await expect(parseOpenSshEd25519PrivateKey('x'.repeat(4097))).rejects.toBeInstanceOf(
      SshSigningError
    );
    await expect(
      parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM.replace('OPENSSH', 'RSA'))
    ).rejects.toBeInstanceOf(SshSigningError);
    const withTrailing = TEST_SIGNING_PRIVATE_KEY_PEM.replace(
      `\n${OPENSSH_PRIVATE_KEY_ARMOR_END}`,
      `\nZXh0cmE=\n${OPENSSH_PRIVATE_KEY_ARMOR_END}`
    );
    await expect(parseOpenSshEd25519PrivateKey(withTrailing)).rejects.toBeInstanceOf(
      SshSigningError
    );
  });

  it('rejects invalid private-section padding', async () => {
    const bytes = decodePem(TEST_SIGNING_PRIVATE_KEY_PEM);
    bytes[bytes.length - 1] = 0xff;
    await expect(parseOpenSshEd25519PrivateKey(encodePem(bytes))).rejects.toBeInstanceOf(
      SshSigningError
    );
  });

  it('never includes key bytes in an error', async () => {
    const marker = 'MARKER_PADDING';
    try {
      await parseOpenSshEd25519PrivateKey(
        TEST_SIGNING_PRIVATE_KEY_PEM.replace('-----END', `${marker}\n-----END`)
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(SshSigningError);
      expect((error as Error).message).not.toContain(marker);
      expect((error as Error).message).not.toContain(BASE64.slice(0, 20));
    }
  });
});

describe('signGitCommitSshSig', () => {
  it('produces the verified fixture signature over non-UTF-8 commit bytes', async () => {
    const parsed = await parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM);
    const signature = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    expect(signature).toBe(TEST_EXPECTED_SSHSIG);
    verifyWithSshKeygen(signature, TEST_COMMIT_BYTES);
  });

  it('signs a freshly generated key in a format real ssh-keygen accepts', async () => {
    const generated = await generateOpenSshEd25519KeyPair();
    const parsed = await parseOpenSshEd25519PrivateKey(generated.privateKeyPem);
    const signature = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    withTempDirectory(directory => {
      const signaturePath = join(directory, 'commit.sig');
      const allowedPath = join(directory, 'allowed_signers');
      writeFileSync(signaturePath, signature);
      writeFileSync(allowedPath, `${TEST_COMMIT_EMAIL} ${generated.publicKey}\n`);
      execFileSync(
        'ssh-keygen',
        [
          '-Y',
          'verify',
          '-f',
          allowedPath,
          '-I',
          TEST_COMMIT_EMAIL,
          '-n',
          'git',
          '-s',
          signaturePath,
        ],
        { input: Buffer.from(TEST_COMMIT_BYTES), stdio: ['pipe', 'pipe', 'pipe'] }
      );
    });
  });

  it('is deterministic for the same key and bytes', async () => {
    const parsed = await parseOpenSshEd25519PrivateKey(TEST_SIGNING_PRIVATE_KEY_PEM);
    const first = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    const second = await signGitCommitSshSig(parsed, TEST_COMMIT_BYTES);
    expect(second).toBe(first);
  });
});

function commit(lines: string[], body = 'message\n'): Uint8Array {
  const text = `${lines.join('\n')}\n\n${body}`;
  return new TextEncoder().encode(text);
}

const TREE = 'tree 0123456789abcdef0123456789abcdef01234567';
const PARENT = 'parent 89abcdef0123456789abcdef0123456789abcdef';
const AUTHOR = 'author Example Person <person@example.com> 1765200000 +0000';
const COMMITTER = `committer Example Person <${TEST_COMMIT_EMAIL}> ${TEST_COMMIT_TIMESTAMP} +0000`;
const NOW = TEST_COMMIT_TIMESTAMP * 1000;
const VALID_OPTIONS = { expectedEmail: TEST_COMMIT_EMAIL, nowMs: NOW };

describe('validateGitCommitForSigning', () => {
  it('accepts a commit whose body is not valid UTF-8', () => {
    expect(validateGitCommitForSigning(TEST_COMMIT_BYTES, VALID_OPTIONS)).toEqual({ ok: true });
  });

  it('accepts a mergetag continuation and rejects it on committer', () => {
    expect(
      validateGitCommitForSigning(
        commit([
          TREE,
          PARENT,
          AUTHOR,
          COMMITTER,
          'mergetag object 1111111111111111111111111111111111111111',
          ' type commit',
        ]),
        VALID_OPTIONS
      )
    ).toEqual({ ok: true });
    expect(
      validateGitCommitForSigning(commit([TREE, AUTHOR, COMMITTER, ' continuation']), VALID_OPTIONS)
    ).toEqual({ ok: false, reason: 'invalid_header_continuation' });
  });

  it('matches the committer email case-insensitively and rejects a different one', () => {
    expect(
      validateGitCommitForSigning(commit([TREE, AUTHOR, COMMITTER]), {
        expectedEmail: TEST_COMMIT_EMAIL.toUpperCase(),
        nowMs: NOW,
      })
    ).toEqual({ ok: true });
    expect(
      validateGitCommitForSigning(commit([TREE, AUTHOR, COMMITTER]), {
        expectedEmail: '2+octocat@users.noreply.github.com',
        nowMs: NOW,
      })
    ).toEqual({ ok: false, reason: 'committer_email_mismatch' });
  });

  it('requires the author before exactly one committer', () => {
    expect(validateGitCommitForSigning(commit([TREE, COMMITTER, AUTHOR]), VALID_OPTIONS)).toEqual({
      ok: false,
      reason: 'author_missing_or_order_invalid',
    });
    expect(validateGitCommitForSigning(commit([TREE, AUTHOR]), VALID_OPTIONS)).toEqual({
      ok: false,
      reason: 'committer_count_invalid',
    });
    expect(
      validateGitCommitForSigning(commit([TREE, AUTHOR, COMMITTER, COMMITTER]), VALID_OPTIONS)
    ).toEqual({ ok: false, reason: 'committer_count_invalid' });
  });

  it('rejects a malformed committer timezone', () => {
    const committer = `committer Example Person <${TEST_COMMIT_EMAIL}> ${TEST_COMMIT_TIMESTAMP} +2460`;
    expect(validateGitCommitForSigning(commit([TREE, AUTHOR, committer]), VALID_OPTIONS)).toEqual({
      ok: false,
      reason: 'committer_malformed',
    });
  });

  it('rejects timestamps outside ten minutes', () => {
    expect(
      validateGitCommitForSigning(commit([TREE, AUTHOR, COMMITTER]), {
        expectedEmail: TEST_COMMIT_EMAIL,
        nowMs: NOW + 601_000,
      })
    ).toEqual({ ok: false, reason: 'committer_timestamp_skew' });
  });

  it('rejects tags, SHA-256 trees, and existing signatures', () => {
    expect(
      validateGitCommitForSigning(
        commit(['object 1111111111111111111111111111111111111111', 'type commit', 'tag v1']),
        VALID_OPTIONS
      )
    ).toEqual({ ok: false, reason: 'malformed_commit' });
    expect(
      validateGitCommitForSigning(
        commit([`tree ${'a'.repeat(64)}`, AUTHOR, COMMITTER]),
        VALID_OPTIONS
      )
    ).toEqual({ ok: false, reason: 'not_a_sha1_commit' });
    expect(
      validateGitCommitForSigning(
        commit([TREE, AUTHOR, COMMITTER, 'gpgsig -----BEGIN PGP SIGNATURE-----', ' abc']),
        VALID_OPTIONS
      )
    ).toEqual({ ok: false, reason: 'already_signed' });
  });

  it('rejects an empty payload, a missing separator, and more than 1 MiB', () => {
    expect(validateGitCommitForSigning(new Uint8Array(), VALID_OPTIONS)).toEqual({
      ok: false,
      reason: 'malformed_commit',
    });
    expect(
      validateGitCommitForSigning(new TextEncoder().encode(`${TREE}\n${AUTHOR}`), VALID_OPTIONS)
    ).toEqual({ ok: false, reason: 'malformed_commit' });
    expect(validateGitCommitForSigning(new Uint8Array(1_048_577), VALID_OPTIONS)).toEqual({
      ok: false,
      reason: 'payload_too_large',
    });
  });
});
