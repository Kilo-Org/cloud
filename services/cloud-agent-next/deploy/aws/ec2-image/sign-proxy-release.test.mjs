import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_PROXY_RELEASE_BYTES,
  canonicalProxyReleasePayload,
  isProxyReleaseManifestShape,
  isValidProxyReleaseUrl,
  verifyProxyReleaseSignature,
} from './proxy-release-contract.mjs';
import { digest } from './rollout.mjs';
import { signProxyRelease } from './sign-proxy-release.mjs';

const script = fileURLToPath(new URL('./sign-proxy-release.mjs', import.meta.url));
// Built from a char code so credential-bearing URLs in fixtures are not scanned as email addresses.
const AT = String.fromCharCode(64);

test('canonical proxy release payload pins the signed wire format', () => {
  const sha256 = 'a'.repeat(64);
  const payload = canonicalProxyReleasePayload({
    version: '2026.12.08-1',
    url: 'https://example.com/proxy.mjs',
    sha256,
    keyId: 'prod-2026-01',
  });
  assert.equal(
    payload.toString('utf8'),
    `kilo-proxy-release-v1\n2026.12.08-1\nhttps://example.com/proxy.mjs\n${sha256}\nprod-2026-01\n`
  );
});

test('isValidProxyReleaseUrl enforces HTTPS without embedded credentials', () => {
  assert.equal(isValidProxyReleaseUrl('https://example.com/proxy.mjs'), true);
  assert.equal(isValidProxyReleaseUrl('http://example.com/proxy.mjs'), false);
  assert.equal(isValidProxyReleaseUrl(`https://user${AT}example.com/proxy.mjs`), false);
  assert.equal(isValidProxyReleaseUrl(`https://user:pass${AT}example.com/proxy.mjs`), false);
  assert.equal(isValidProxyReleaseUrl('not a url'), false);
});

test('isProxyReleaseManifestShape rejects extra, missing, or malformed fields', () => {
  const valid = {
    format: 1,
    version: '2026.12.08-1',
    url: 'https://example.com/proxy.mjs',
    sha256: 'a'.repeat(64),
    keyId: 'prod-2026-01',
    signature: 'a'.repeat(86) + '==',
  };
  assert.equal(isProxyReleaseManifestShape(valid), true);
  assert.equal(isProxyReleaseManifestShape({ ...valid, extra: true }), false);
  for (const key of Object.keys(valid)) {
    const missing = { ...valid };
    delete missing[key];
    assert.equal(isProxyReleaseManifestShape(missing), false, `missing ${key}`);
  }
  for (const value of [null, [], 'x', 1, undefined]) {
    assert.equal(isProxyReleaseManifestShape(value), false, String(value));
  }
  assert.equal(isProxyReleaseManifestShape({ ...valid, format: 2 }), false);
  assert.equal(isProxyReleaseManifestShape({ ...valid, version: 'has space' }), false);
  assert.equal(isProxyReleaseManifestShape({ ...valid, url: 'http://example.com/x' }), false);
  assert.equal(isProxyReleaseManifestShape({ ...valid, sha256: 'short' }), false);
  assert.equal(isProxyReleaseManifestShape({ ...valid, keyId: 'bad id' }), false);
  assert.equal(isProxyReleaseManifestShape({ ...valid, signature: 'bad' }), false);
});

test('signProxyRelease rejects unsafe URLs and produces verifiable signed manifests', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  for (const url of [
    'http://example.com/proxy.mjs',
    `https://user:pass${AT}example.com/proxy.mjs`,
  ]) {
    assert.throws(
      () =>
        signProxyRelease({
          bytes: Buffer.from('proxy'),
          url,
          version: '2026.12.08-1',
          keyId: 'prod-2026-01',
          privateKeyPem: privateKey,
        }),
      /Release URL must be an HTTPS URL without credentials/
    );
  }
  const manifest = signProxyRelease({
    bytes: Buffer.from('proxy'),
    url: 'https://example.com/proxy.mjs',
    version: '2026.12.08-1',
    keyId: 'prod-2026-01',
    privateKeyPem: privateKey,
  });
  assert.equal(isProxyReleaseManifestShape(manifest), true);
  assert.equal(verifyProxyReleaseSignature(manifest, { 'prod-2026-01': publicKey }), true);
  assert.equal(verifyProxyReleaseSignature(manifest, {}), false);
  assert.equal(
    verifyProxyReleaseSignature(
      { ...manifest, version: '2026.12.08-2' },
      { 'prod-2026-01': publicKey }
    ),
    false
  );
});

test('digest enforces the 16 MiB artifact size bound', () => {
  assert.equal(MAX_PROXY_RELEASE_BYTES, 16 * 1024 * 1024);
  assert.throws(() => digest(Buffer.alloc(0)), /artifact size/);
  assert.throws(() => digest(Buffer.alloc(MAX_PROXY_RELEASE_BYTES + 1)), /artifact size/);
  assert.match(digest(Buffer.alloc(MAX_PROXY_RELEASE_BYTES)), /^[a-f0-9]{64}$/);
});

test('--generate-key refuses to overwrite an existing trust store', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'kilo-proxy-keys-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  execFileSync(process.execPath, [
    script,
    '--generate-key',
    '--key-id',
    'prod-2026-01',
    '--out-dir',
    outDir,
  ]);
  const trustStorePath = join(outDir, 'release-keys.json');
  const trustStore = readFileSync(trustStorePath, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(trustStore)), ['prod-2026-01']);

  let failure;
  try {
    execFileSync(
      process.execPath,
      [script, '--generate-key', '--key-id', 'prod-2026-02', '--out-dir', outDir],
      { stdio: 'pipe' }
    );
  } catch (error) {
    failure = error;
  }

  assert.ok(failure, 'the second --generate-key must exit non-zero');
  assert.equal(failure.status, 1);
  assert.match(String(failure.stderr), /release-keys\.json/);
  assert.equal(readFileSync(trustStorePath, 'utf8'), trustStore);
  assert.equal(existsSync(join(outDir, 'prod-2026-02.private.pem')), false);
});
