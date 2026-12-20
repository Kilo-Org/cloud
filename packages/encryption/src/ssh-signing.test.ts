import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SshSigningError,
  buildGitCommitSshSigPreimage,
  generateOpenSshEd25519KeyPair,
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  parseOpenSshP384PublicKey,
  p384SshSignatureFromDer,
  signGitCommitSshSig,
  signGitCommitSshSigWithP384Key,
  signGitCommitSshSigWithRawSigner,
  sshEd25519PublicKeyFromSpkiDer,
  sshP384PublicKeyFromSpkiDer,
  validateGitCommitForSigning,
  verifyGitCommitSshSig,
  verifyGitCommitSshSigRawSignature,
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
function verifyWithSshKeygenFor(
  signature: string,
  message: Uint8Array,
  publicKey: string,
  email: string
): void {
  withTempDirectory(directory => {
    const signaturePath = join(directory, 'commit.sig');
    const allowedPath = join(directory, 'allowed_signers');
    writeFileSync(signaturePath, signature);
    writeFileSync(allowedPath, `${email} ${publicKey}\n`);
    execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', allowedPath, '-I', email, '-n', 'git', '-s', signaturePath],
      { input: Buffer.from(message), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  });
}

function verifyWithSshKeygen(signature: string, message: Uint8Array): void {
  verifyWithSshKeygenFor(signature, message, TEST_SIGNING_PUBLIC_KEY, TEST_COMMIT_EMAIL);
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
    expect(await verifyGitCommitSshSig(TEST_SIGNING_PUBLIC_KEY, TEST_COMMIT_BYTES, signature)).toBe(
      true
    );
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

describe('P-384 OpenSSH keys and Git SSHSIG', () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
  const pkcs8 = pair.privateKey.export({ type: 'pkcs8', format: 'der' });

  it('exports the exact uncompressed SEC1 point and rejects other curves and invalid keys', async () => {
    const publicKey = await sshP384PublicKeyFromSpkiDer(spki);
    const parsed = await parseOpenSshP384PublicKey(publicKey);
    const jwk = pair.publicKey.export({ format: 'jwk' });
    expect(parsed.point[0]).toBe(4);
    expect(Buffer.from(parsed.point.subarray(1, 49)).toString('base64url')).toBe(jwk.x);
    expect(Buffer.from(parsed.point.subarray(49)).toString('base64url')).toBe(jwk.y);
    const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await expect(
      sshP384PublicKeyFromSpkiDer(p256.publicKey.export({ type: 'spki', format: 'der' }))
    ).rejects.toHaveProperty('reason', 'invalid_public_key');
    const blob = Buffer.from(parsed.publicKeyBlob);
    const point = blob.length - 97;
    const curve = blob.indexOf('nistp384', blob.indexOf('nistp384') + 1);
    const line = (bytes: Buffer) => `ecdsa-sha2-nistp384 ${bytes.toString('base64')}`;
    for (const invalid of [
      TEST_SIGNING_PUBLIC_KEY,
      `${publicKey} comment`,
      line(Buffer.from(blob).fill(0, 4, 5)),
      line(Buffer.from(blob).fill(0, curve, curve + 1)),
      line(Buffer.from(blob).fill(2, point, point + 1)),
      line(Buffer.from(blob).fill(0, point + 1)),
      line(blob.subarray(0, -1)),
      line(Buffer.concat([blob, Buffer.from([0])])),
    ]) {
      await expect(parseOpenSshP384PublicKey(invalid)).rejects.toHaveProperty(
        'reason',
        'invalid_public_key'
      );
    }
  });

  it('signs with WebCrypto and verifies in OpenSSH, binding the key, namespace and commit', async () => {
    const key = await crypto.subtle.importKey(
      'pkcs8',
      Uint8Array.from(pkcs8),
      { name: 'ECDSA', namedCurve: 'P-384' },
      false,
      ['sign']
    );
    const publicKey = await sshP384PublicKeyFromSpkiDer(spki);
    const signature = await signGitCommitSshSigWithP384Key(publicKey, TEST_COMMIT_BYTES, key);
    verifyWithSshKeygenFor(signature, TEST_COMMIT_BYTES, publicKey, TEST_COMMIT_EMAIL);
    expect(await verifyGitCommitSshSig(publicKey, TEST_COMMIT_BYTES, signature)).toBe(true);
    const changed = TEST_COMMIT_BYTES.slice();
    changed[changed.length - 1] ^= 1;
    expect(await verifyGitCommitSshSig(publicKey, changed, signature)).toBe(false);
    const blob = Buffer.from(decodePem(signature));
    const namespace = blob.indexOf('git', 14 + readU32(blob, 10));
    blob.write('tag', namespace);
    const tampered = `-----BEGIN SSH SIGNATURE-----\n${blob.toString('base64')}\n-----END SSH SIGNATURE-----\n`;
    expect(await verifyGitCommitSshSig(publicKey, TEST_COMMIT_BYTES, tampered)).toBe(false);
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const wrongKey = await sshP384PublicKeyFromSpkiDer(
      other.publicKey.export({ type: 'spki', format: 'der' })
    );
    expect(await verifyGitCommitSshSig(wrongKey, TEST_COMMIT_BYTES, signature)).toBe(false);
    await expect(
      signGitCommitSshSigWithP384Key(wrongKey, TEST_COMMIT_BYTES, key)
    ).rejects.toHaveProperty('reason', 'key_mismatch');
    await expect(
      signGitCommitSshSigWithRawSigner(publicKey, TEST_COMMIT_BYTES, async message =>
        nodeSign('sha384', message, other.privateKey)
      )
    ).rejects.toHaveProperty('reason', 'key_mismatch');
  });

  it('preserves required sign padding and minimal short integers in SSH mpints', () => {
    const padded = `00ff${'11'.repeat(47)}`;
    const der = Buffer.from(`30360231${padded}02017f`, 'hex');
    expect(Buffer.from(p384SshSignatureFromDer(der)).toString('hex')).toBe(
      `00000031${padded}000000017f`
    );
    expect(Buffer.from(p384SshSignatureFromDer(Buffer.from('300702010102020080', 'hex')))).toEqual(
      Buffer.from('0000000101000000020080', 'hex')
    );
  });

  it.each([
    ['negative r', '3006020180020101'],
    ['negative s', '30060201010201ff'],
    ['redundant sign byte', '30070202007f020101'],
    ['zero', '3006020101020100'],
    ['empty', '30050200020101'],
    ['too wide', `30360231${'01'.repeat(49)}020101`],
    ['non-minimal length', '308106020101020101'],
    ['wrong tag', '3006020101030101'],
    ['truncated integer', '3006020101020201'],
    ['trailing field', '3009020101020101020101'],
    ['trailing data', '300602010102010100'],
  ])('refuses malformed DER: %s', (_label, hex) => {
    expect(() => p384SshSignatureFromDer(Buffer.from(hex, 'hex'))).toThrow(
      'ssh signing failed: signing_failed'
    );
  });
});

describe('raw signer interface (simulated KMS)', () => {
  it('builds the 95-byte SSHSIG preimage and converts a KMS SPKI public key', async () => {
    const preimage = await buildGitCommitSshSigPreimage(TEST_COMMIT_BYTES);
    expect(preimage).toHaveLength(95);
    expect(Buffer.from(preimage.subarray(0, 6)).toString()).toBe('SSHSIG');
    const changed = await buildGitCommitSshSigPreimage(
      new TextEncoder().encode(`${Buffer.from(TEST_COMMIT_BYTES).toString()}x`)
    );
    expect(Buffer.from(changed).equals(Buffer.from(preimage))).toBe(false);

    const pair = generateKeyPairSync('ed25519');
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    const sshPublicKey = await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(spki));
    const parsed = parseOpenSshEd25519PublicKey(sshPublicKey);
    expect(parsed.pub32).toHaveLength(32);
    expect(() => parseOpenSshEd25519PublicKey(`${sshPublicKey} comment`)).toThrowError(
      'ssh signing failed: invalid_public_key'
    );
  });

  it.each(['ed25519', 'p384'])('real git verify-commit accepts %s signatures', async type => {
    const p384 = type === 'p384';
    const pair = p384
      ? generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
      : generateKeyPairSync('ed25519');
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
    const convert = p384 ? sshP384PublicKeyFromSpkiDer : sshEd25519PublicKeyFromSpkiDer;
    const sshPublicKey = await convert(spki);
    const privateKeyPkcs8 = pair.privateKey
      .export({ type: 'pkcs8', format: 'der' })
      .toString('base64');
    const preimage = await buildGitCommitSshSigPreimage(TEST_COMMIT_BYTES);
    const signature = await signGitCommitSshSigWithRawSigner(
      sshPublicKey,
      TEST_COMMIT_BYTES,
      async message => nodeSign(p384 ? 'sha384' : null, message, pair.privateKey)
    );
    expect(
      await verifyGitCommitSshSigRawSignature(sshPublicKey, preimage, new Uint8Array(64))
    ).toBe(false);
    verifyWithSshKeygenFor(signature, TEST_COMMIT_BYTES, sshPublicKey, TEST_COMMIT_EMAIL);

    withTempDirectory(directory => {
      const scriptPath = join(directory, 'git-sign.mts');
      const wrapperPath = join(directory, 'git-sign.sh');
      const modulePath = fileURLToPath(new URL('./ssh-signing.ts', import.meta.url));
      writeFileSync(
        scriptPath,
        `import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const at = args.indexOf('-Y');
if (at === -1 || args[at + 1] !== 'sign') {
  execFileSync('ssh-keygen', args, { stdio: 'inherit' });
  process.exit(0);
}
const { signGitCommitSshSigWithRawSigner } = await import(${JSON.stringify(modulePath)});
const privateKey = crypto.createPrivateKey({ key: Buffer.from(process.env.PROBE_KEY, 'base64'), format: 'der', type: 'pkcs8' });
let payload;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-Y' || args[i] === '-f' || args[i] === '-n') { i += 1; continue; }
  if (args[i].startsWith('-')) continue;
  payload = args[i];
}
const bytes = readFileSync(payload);
const hash = privateKey.asymmetricKeyType === 'ec' ? 'sha384' : null;
const signature = await signGitCommitSshSigWithRawSigner(process.env.PROBE_PUBLIC, bytes, async message => crypto.sign(hash, message, privateKey));
writeFileSync(payload + '.sig', signature);
`
      );
      writeFileSync(
        wrapperPath,
        `#!/bin/sh\nNODE_NO_WARNINGS=1 exec node --experimental-transform-types ${JSON.stringify(scriptPath)} "$@"\n`
      );
      chmodSync(wrapperPath, 0o755);
      const allowed = join(directory, 'allowed_signers');
      writeFileSync(allowed, `${TEST_COMMIT_EMAIL} ${sshPublicKey}\n`);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        HOME: directory,
        PROBE_KEY: privateKeyPkcs8,
        PROBE_PUBLIC: sshPublicKey,
      };
      const git = (gitArgs: string[]) =>
        spawnSync('git', gitArgs, { cwd: directory, env, encoding: 'utf8' });
      for (const args of [
        ['init', '-q'],
        ['config', 'user.name', 'Example Person'],
        ['config', 'user.email', TEST_COMMIT_EMAIL],
        ['config', 'commit.gpgsign', 'true'],
        ['config', 'gpg.format', 'ssh'],
        ['config', 'user.signingkey', `key::${sshPublicKey}`],
        ['config', 'gpg.ssh.program', wrapperPath],
        ['config', 'gpg.ssh.allowedSignersFile', allowed],
      ]) {
        expect(git(args).status).toBe(0);
      }
      writeFileSync(join(directory, 'probe.txt'), 'probe\n');
      expect(git(['add', 'probe.txt']).status).toBe(0);
      const commit = git(['commit', '-q', '-m', 'simulated KMS signed commit']);
      expect(commit.status, commit.stderr).toBe(0);
      const verified = git(['verify-commit', 'HEAD']);
      expect(verified.status).toBe(0);
      expect(verified.stderr).toContain('Good "git" signature');
    });
  });

  it('rejects a signature produced by another key without returning armor', async () => {
    const signer = generateKeyPairSync('ed25519');
    const other = generateKeyPairSync('ed25519');
    const spki = other.publicKey.export({ type: 'spki', format: 'der' });
    const sshPublicKey = await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(spki));
    await expect(
      signGitCommitSshSigWithRawSigner(
        sshPublicKey,
        TEST_COMMIT_BYTES,
        async message => new Uint8Array(nodeSign(null, message, signer.privateKey))
      )
    ).rejects.toHaveProperty('reason', 'key_mismatch');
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
