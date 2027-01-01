import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeCanonicalBase64 } from './proxy-release.js';
import {
  canonicalProxyReleasePayload,
  createProxyUpdaterCache,
  proxyUpdateLoop,
  runProxyUpdate,
  verifyProxyReleaseSignature,
  waitForUpdateInterval,
  type ProxyReleaseManifest,
  type ProxyUpdateResult,
  type ProxyUpdaterDeps,
} from './proxy-updater.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const keys = { 'prod-2026-01': publicKey };
const mlDsa87 = generateKeyPairSync('ml-dsa-87');
const trustedKeys = {
  ...keys,
  pq: mlDsa87.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
};
type LegacyManifest = Extract<ProxyReleaseManifest, { format: 1 }>;
const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-updater-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSignedManifest(
  bytes: Uint8Array,
  overrides: Partial<LegacyManifest> = {}
): LegacyManifest {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const unsigned = {
    format: 1 as const,
    version: '2026.12.08-1',
    url: `https://kilo-releases.s3.us-east-1.amazonaws.com/proxy/${sha256}/stack-proxy.mjs`,
    sha256,
    keyId: 'prod-2026-01',
    ...overrides,
  };
  // Reproduce the deployed v1 publisher independently of the expanded verifier.
  const payload = Buffer.from(
    `kilo-proxy-release-v1\n${unsigned.version}\n${unsigned.url}\n${unsigned.sha256}\n${unsigned.keyId}\n`
  );
  const signature = overrides.signature ?? sign(null, payload, privateKey).toString('base64');
  return { ...unsigned, signature };
}

function makeModernManifest(
  bytes: Uint8Array,
  options: { dual?: boolean; sha256?: string; sha512?: string } = {}
) {
  const unsigned = {
    format: 2 as const,
    version: '2026.12.20-1',
    url: 'https://example.com/stack-proxy.mjs',
    keyId: 'pq',
    sha256: options.sha256 ?? createHash('sha256').update(bytes).digest('hex'),
    sha512: options.sha512 ?? createHash('sha512').update(bytes).digest('hex'),
    ed25519: options.dual ? { keyId: 'prod-2026-01' } : undefined,
  };
  const payload = canonicalProxyReleasePayload(unsigned);
  return {
    ...unsigned,
    mlDsa87Signature: sign(null, payload, mlDsa87.privateKey).toString('base64'),
    ed25519: unsigned.ed25519 && {
      ...unsigned.ed25519,
      signature: sign(null, payload, privateKey).toString('base64'),
    },
  };
}

function corrupt(signature: string) {
  return (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1);
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function nonCanonicalBase64Variants(signature: string) {
  const bytes = Buffer.from(signature, 'base64');
  expect(signature).toBe(bytes.toString('base64'));
  expect(signature.endsWith('==')).toBe(true);
  const data = signature.slice(0, -2);
  const lastIndex = base64Alphabet.indexOf(data.slice(-1));
  expect(lastIndex % 16).toBe(0);
  const nonZeroTrailingBits =
    data.slice(0, -1) + base64Alphabet[lastIndex + 1] + signature.slice(-2);
  const base64url = signature.replaceAll('+', '-').replaceAll('/', '_');
  expect(base64url).not.toBe(signature);
  const variants = {
    'missing padding': data,
    'extra padding': `${signature}=`,
    'leading whitespace': ` ${signature}`,
    'trailing whitespace': `${signature}\n`,
    'embedded whitespace': `${data.slice(0, 8)} ${data.slice(8)}${signature.slice(-2)}`,
    'trailing non-base64 character': `${signature}!`,
    'base64url alphabet': base64url,
    'non-zero unused trailing bits': nonZeroTrailingBits,
  };
  for (const [kind, variant] of Object.entries(variants)) {
    expect(variant, kind).not.toBe(signature);
    expect(Buffer.from(variant, 'base64').equals(bytes), kind).toBe(true);
  }
  return variants;
}

function legacyManifestWithBase64UrlSignature(bytes: Uint8Array) {
  for (let i = 0; ; i += 1) {
    const manifest = makeSignedManifest(bytes, { version: `2026.12.08-${i}` });
    if (/[+/]/.test(manifest.signature)) return manifest;
  }
}

function modernManifestWithBase64UrlSignatures(dual = false) {
  for (let i = 0; ; i += 1) {
    const manifest = makeModernManifest(Buffer.from(`console.log("proxy");${i}\n`), { dual });
    if (
      /[+/]/.test(manifest.mlDsa87Signature) &&
      (!dual || (manifest.ed25519 && /[+/]/.test(manifest.ed25519.signature)))
    ) {
      return manifest;
    }
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('ML-DSA-87 proxy releases', () => {
  const bytes = Buffer.from('console.log("proxy");\n');
  const modern = makeModernManifest(bytes);
  const dual = makeModernManifest(bytes, { dual: true });

  async function updater(manifest: unknown, download = bytes) {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    return {
      stateDir,
      readyFile,
      keys: trustedKeys,
      readReleaseParameter: async () => JSON.stringify(manifest),
      downloadBytes: vi.fn(async () => download),
      checkSyntax: vi.fn(async () => {}),
      restartProxy: vi.fn(async () => writeFile(readyFile, 'ready')),
    };
  }

  it.each([
    { kind: 'legacy', manifest: makeSignedManifest(bytes) },
    { kind: 'ML-DSA-87', manifest: modern },
    { kind: 'dual', manifest: dual },
  ])('activates a $kind release with a mixed trust store', async ({ manifest }) => {
    const deps = await updater(manifest);
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'updated' });
    expect(await readFile(join(deps.stateDir, 'current', 'stack-proxy.mjs'))).toEqual(bytes);
    expect(deps.restartProxy).toHaveBeenCalledOnce();
  });

  it('accepts ML-DSA-87 alone only with the right trust key and signed fields', () => {
    expect(verifyProxyReleaseSignature(modern, { pq: trustedKeys.pq })).toBe(true);
    expect(verifyProxyReleaseSignature(modern, keys)).toBe(false);
    const wrongKey = generateKeyPairSync('ml-dsa-87').publicKey;
    expect(
      verifyProxyReleaseSignature(modern, {
        pq: wrongKey.export({ type: 'spki', format: 'pem' }).toString(),
      })
    ).toBe(false);
    const aliases = { ...trustedKeys, alias: trustedKeys.pq };
    for (const change of [
      { version: 'other' },
      { url: 'https://example.org/other' },
      { sha256: '0'.repeat(64) },
      { sha512: '0'.repeat(128) },
      { keyId: 'alias' },
      { mlDsa87Signature: modern.mlDsa87Signature.slice(0, -4) },
    ]) {
      expect(verifyProxyReleaseSignature({ ...modern, ...change }, aliases)).toBe(false);
    }
  });

  it('does not treat an ML-DSA-87 key and signature as a format 1 Ed25519 release', () => {
    const legacy = makeSignedManifest(bytes, { keyId: 'pq' });
    const signature = sign(null, canonicalProxyReleasePayload(legacy), mlDsa87.privateKey);
    const forged = { ...legacy, signature: signature.toString('base64') };
    expect(verifyProxyReleaseSignature(forged, trustedKeys)).toBe(false);
  });

  it('rejects either invalid signature or a stripped signature before downloading', async () => {
    const ed = dual.ed25519;
    if (!ed) throw new Error('Dual release needs a co-signer');
    for (const manifest of [
      { ...dual, ed25519: { ...ed, signature: corrupt(ed.signature) } },
      { ...dual, mlDsa87Signature: corrupt(dual.mlDsa87Signature) },
      { ...dual, mlDsa87Signature: dual.mlDsa87Signature.slice(0, -4) },
      { ...dual, ed25519: undefined },
      { ...dual, ed25519: { keyId: ed.keyId } },
      { ...dual, mlDsa87Signature: undefined },
      { ...dual, sha512: undefined },
      { ...makeSignedManifest(bytes), sha512: dual.sha512 },
    ]) {
      const deps = await updater(manifest);
      await expect(runProxyUpdate(deps)).rejects.toThrow();
      expect(deps.downloadBytes).not.toHaveBeenCalled();
      expect(deps.restartProxy).not.toHaveBeenCalled();
    }
  });

  it('rejects a validly signed non-HTTPS URL or extra manifest field before downloading', async () => {
    const bytes = Buffer.from('console.log("proxy");\n');
    for (const manifest of [
      makeSignedManifest(bytes, { url: 'http://example.com/stack-proxy.mjs' }),
      { ...makeSignedManifest(bytes), extra: true },
    ]) {
      const deps = await updater(manifest);
      await expect(runProxyUpdate(deps)).rejects.toThrow('Invalid proxy release manifest');
      expect(deps.downloadBytes).not.toHaveBeenCalled();
      expect(deps.restartProxy).not.toHaveBeenCalled();
    }
  });

  it.each([
    {
      issue: 'tampered bundle',
      manifest: modern,
      download: Buffer.from('tampered'),
      hash: 'SHA-512',
    },
    {
      issue: 'wrong SHA-512',
      manifest: makeModernManifest(bytes, { sha512: '0'.repeat(128) }),
      download: bytes,
      hash: 'SHA-512',
    },
    {
      issue: 'wrong SHA-256',
      manifest: makeModernManifest(bytes, { sha256: '0'.repeat(64) }),
      download: bytes,
      hash: 'SHA-256',
    },
  ])('rejects $issue before staging', async ({ manifest, download, hash }) => {
    const deps = await updater(manifest, download);
    await expect(runProxyUpdate(deps)).rejects.toThrow(`${hash} mismatch`);
    expect(deps.checkSyntax).not.toHaveBeenCalled();
    expect(existsSync(join(deps.stateDir, 'current'))).toBe(false);
    expect(deps.restartProxy).not.toHaveBeenCalled();
  });

  it.each(['corrupt', 'missing'])('repairs a %s script despite a matching marker', async issue => {
    const deps = await updater(dual);
    await runProxyUpdate(deps);
    const current = join(deps.stateDir, 'current');
    const script = join(current, 'stack-proxy.mjs');
    if (issue === 'missing') await rm(script);
    else await writeFile(script, 'local corruption');
    expect((await readFile(join(current, 'sha256.txt'), 'utf8')).trim()).toBe(dual.sha256);

    deps.downloadBytes.mockResolvedValueOnce(Buffer.from('tampered download'));
    await expect(runProxyUpdate(deps)).rejects.toThrow('SHA-512 mismatch');
    expect(deps.restartProxy).toHaveBeenCalledOnce();
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'updated' });
    expect(await readFile(script)).toEqual(bytes);
    expect(await readlink(current)).toBe(`releases/${dual.sha256}`);
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(deps.downloadBytes).toHaveBeenCalledTimes(3);
    expect(deps.restartProxy).toHaveBeenCalledTimes(2);
  });

  it('rolls back to the prior release if the repaired proxy cannot restart', async () => {
    const deps = await updater(dual);
    const previous = Buffer.from('console.log("previous");\n');
    const baseline = makeSignedManifest(previous);
    await runProxyUpdate({
      ...deps,
      readReleaseParameter: async () => JSON.stringify(baseline),
      downloadBytes: async () => previous,
    });
    await runProxyUpdate(deps);
    const script = join(deps.stateDir, 'current', 'stack-proxy.mjs');
    await writeFile(script, 'local corruption');
    deps.restartProxy.mockRejectedValueOnce(new Error('restart failed'));
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'rolled_back' });
    expect(await readFile(script)).toEqual(previous);
  });

  it('checks SHA-512 even when an existing v1 install matches the signed SHA-256', async () => {
    const deps = await updater(makeSignedManifest(bytes));
    await runProxyUpdate(deps);
    const mismatch = makeModernManifest(bytes, { sha512: '0'.repeat(128) });
    await expect(
      runProxyUpdate({ ...deps, readReleaseParameter: async () => JSON.stringify(mismatch) })
    ).rejects.toThrow('SHA-512 mismatch');
    await expect(
      runProxyUpdate({ ...deps, readReleaseParameter: async () => JSON.stringify(dual) })
    ).resolves.toMatchObject({ status: 'up_to_date' });
    expect(deps.downloadBytes).toHaveBeenCalledTimes(2);
    expect(deps.restartProxy).toHaveBeenCalledOnce();
  });
});

describe('Ed25519-signed SSM proxy updater', () => {
  it('verifies valid Ed25519 signatures and rejects tampered fields or unknown keys', () => {
    const bytes = Buffer.from('console.log("proxy v1");\n');
    const manifest = makeSignedManifest(bytes);
    expect(verifyProxyReleaseSignature(manifest, keys)).toBe(true);
    expect(
      verifyProxyReleaseSignature({ ...manifest, url: 'https://evil.example/proxy.mjs' }, keys)
    ).toBe(false);
    expect(verifyProxyReleaseSignature({ ...manifest, keyId: 'unknown-key' }, keys)).toBe(false);
    expect(verifyProxyReleaseSignature(manifest, {})).toBe(false);
  });

  it('activates a signed release and updates live with atomic symlink swap', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes, { version: '2026.12.08-1' });
    const restartProxy = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });

    // Live timer downloads, verifies, swaps current, restarts, and waits for readiness.
    const activated = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    expect(activated).toEqual({
      status: 'updated',
      version: '2026.12.08-1',
      sha256: v1Manifest.sha256,
    });
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);

    // Re-running with the same release is a no-op.
    const same = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => {
        throw new Error('must not download again');
      },
      checkSyntax: async () => {},
      restartProxy,
    });
    expect(same).toEqual({
      status: 'up_to_date',
      version: '2026.12.08-1',
      sha256: v1Manifest.sha256,
    });

    // Updating to v2 swaps current -> v2, keeps previous -> v1, restarts once.
    const v2Bytes = Buffer.from('console.log("v2");\n');
    const v2Manifest = makeSignedManifest(v2Bytes, { version: '2026.12.08-2' });
    const updated = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v2Manifest),
      downloadBytes: async () => v2Bytes,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    expect(updated).toEqual({
      status: 'updated',
      version: '2026.12.08-2',
      sha256: v2Manifest.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v2Manifest.sha256}`);
    expect(await readlink(join(stateDir, 'previous'))).toBe(`releases/${v1Manifest.sha256}`);
    expect((await readFile(join(stateDir, 'current', 'version.txt'), 'utf8')).trim()).toBe(
      '2026.12.08-2'
    );
  });

  it('auto-rolls back to previous release when new release fails readiness and skips retry loop', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes, { version: '2026.12.08-1' });
    const activateV1 = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy: activateV1,
      sleep: async () => {},
    });
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);

    // v2 never writes readyFile -> rolls back to v1 and marks v2 failed.
    const v2Bytes = Buffer.from('console.log("broken-v2");\n');
    const v2Manifest = makeSignedManifest(v2Bytes, { version: '2026.12.08-2' });
    let t = 0;
    const restartProxy = vi.fn(async () => {});
    const rolledBack = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v2Manifest),
      downloadBytes: async () => v2Bytes,
      checkSyntax: async () => {},
      restartProxy,
      readyTimeoutMs: 1_000,
      sleep: async ms => {
        t += ms;
      },
      now: () => t,
    });
    expect(rolledBack).toEqual({
      status: 'rolled_back',
      version: '2026.12.08-2',
      sha256: v2Manifest.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);

    // Next 60s poll skips the failed SHA-256 without downloading or restarting.
    const skipped = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v2Manifest),
      downloadBytes: async () => {
        throw new Error('must not retry failed sha256');
      },
      checkSyntax: async () => {},
      restartProxy,
    });
    expect(skipped).toEqual({ status: 'skipped_failed', sha256: v2Manifest.sha256 });
  });

  it('rolls back when restarting the candidate fails before readiness', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes, { version: '2026.12.08-1' });
    const activateV1 = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy: activateV1,
      sleep: async () => {},
    });

    const v2Bytes = Buffer.from('console.log("v2");\n');
    const v2Manifest = makeSignedManifest(v2Bytes, { version: '2026.12.08-2' });
    let calls = 0;
    const restartProxy = vi.fn(async () => {
      calls += 1;
      // The candidate restart fails before readiness; the rollback restart succeeds.
      if (calls === 1) throw new Error('systemctl restart failed');
      await writeFile(readyFile, '{"ok":true}');
    });
    const rolledBack = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v2Manifest),
      downloadBytes: async () => v2Bytes,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    expect(rolledBack).toEqual({
      status: 'rolled_back',
      version: '2026.12.08-2',
      sha256: v2Manifest.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);
    expect((await readFile(join(stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(
      v2Manifest.sha256
    );
  });

  it('reverts back to baked image when parameter is set back to baked', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes);
    const restartProxy = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    const reverted = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => 'baked',
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    expect(reverted).toEqual({ status: 'reverted_to_baked' });
    expect(existsSync(join(stateDir, 'current'))).toBe(false);
    expect(restartProxy).toHaveBeenCalledTimes(2);
  });

  it('restores current symlink and does not short-circuit next tick if baked revert times out', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes, { version: '2026.12.08-1' });
    await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy: async () => {
        await writeFile(readyFile, '{"ok":true}');
      },
      sleep: async () => {},
    });

    let clock = 0;
    const now = () => {
      clock += 10_000;
      return clock;
    };
    const failRevertRestart = vi.fn(async () => {
      // First call tries baked (never writes readyFile); second call restores v1.
      if (failRevertRestart.mock.calls.length === 2) {
        await writeFile(readyFile, '{"ok":true}');
      }
    });
    await expect(
      runProxyUpdate({
        stateDir,
        readyFile,
        keys,
        readReleaseParameter: async () => 'baked',
        downloadBytes: async () => v1Bytes,
        checkSyntax: async () => {},
        restartProxy: failRevertRestart,
        sleep: async () => {},
        now,
        readyTimeoutMs: 15_000,
      })
    ).rejects.toThrow('Baked proxy did not become ready; restored previous release');

    expect(failRevertRestart).toHaveBeenCalledTimes(2);
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);

    // Because current was restored, the next tick retries reverting instead of returning 'baked'.
    const succeedRevertRestart = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    const retried = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => 'baked',
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy: succeedRevertRestart,
      sleep: async () => {},
    });
    expect(retried).toEqual({ status: 'reverted_to_baked' });
    expect(existsSync(join(stateDir, 'current'))).toBe(false);
    expect(succeedRevertRestart).toHaveBeenCalledTimes(1);
  });

  it('restores current symlink when the baked revert restart fails', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const v1Bytes = Buffer.from('console.log("v1");\n');
    const v1Manifest = makeSignedManifest(v1Bytes, { version: '2026.12.08-1' });
    await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1Manifest),
      downloadBytes: async () => v1Bytes,
      checkSyntax: async () => {},
      restartProxy: async () => {
        await writeFile(readyFile, '{"ok":true}');
      },
      sleep: async () => {},
    });

    let calls = 0;
    const restartProxy = vi.fn(async () => {
      calls += 1;
      // The baked attempt restart fails; the restore restart succeeds.
      if (calls === 1) throw new Error('systemctl restart failed');
      await writeFile(readyFile, '{"ok":true}');
    });
    await expect(
      runProxyUpdate({
        stateDir,
        readyFile,
        keys,
        readReleaseParameter: async () => 'baked',
        downloadBytes: async () => v1Bytes,
        checkSyntax: async () => {},
        restartProxy,
        sleep: async () => {},
      })
    ).rejects.toThrow('Baked proxy did not become ready; restored previous release');

    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(stateDir, 'current'))).toBe(`releases/${v1Manifest.sha256}`);
  });

  it('rejects unsigned, HTTP, or SHA-256 mismatched releases before mutating current', async () => {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const bytes = Buffer.from('console.log("ok");\n');
    const badSig = makeSignedManifest(bytes, { signature: Buffer.from('bad').toString('base64') });
    await expect(
      runProxyUpdate({
        stateDir,
        readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(badSig),
        downloadBytes: async () => bytes,
        checkSyntax: async () => {},
        restartProxy: async () => {},
      })
    ).rejects.toThrow('Invalid signature');

    const goodManifest = makeSignedManifest(bytes);
    await expect(
      runProxyUpdate({
        stateDir,
        readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(goodManifest),
        downloadBytes: async () => Buffer.from('tampered'),
        checkSyntax: async () => {},
        restartProxy: async () => {},
      })
    ).rejects.toThrow('SHA-256 mismatch');
    expect(existsSync(join(stateDir, 'current'))).toBe(false);
  });
});

describe('proxy activation crash recovery (deterministic seeded fault injection)', () => {
  const FAULT_SEED = 0x5eed2026;

  function faultBytes(label: string) {
    const token = createHash('sha256').update(`${FAULT_SEED}:${label}`).digest('hex').slice(0, 12);
    return Buffer.from(`console.log("fault-injection-${label}-${token}");\n`);
  }

  const bytesV1 = faultBytes('v1');
  const bytesV2 = faultBytes('v2');
  const bytesV3 = faultBytes('v3');
  const bytesV4 = faultBytes('v4');
  const v1 = makeSignedManifest(bytesV1, { version: '2026.12.08-101' });
  const v2 = makeSignedManifest(bytesV2, { version: '2026.12.08-102' });
  const v3 = makeSignedManifest(bytesV3, { version: '2026.12.08-103' });
  const v4 = makeSignedManifest(bytesV4, { version: '2026.12.08-104' });

  async function setupState() {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const readyRestart = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    const base = (
      manifest: LegacyManifest | 'baked',
      bytes: Uint8Array,
      restartProxy: () => Promise<void>
    ): ProxyUpdaterDeps => {
      const raw = manifest === 'baked' ? 'baked' : JSON.stringify(manifest);
      return {
        stateDir,
        readyFile,
        keys,
        readReleaseParameter: async () => raw,
        downloadBytes: vi.fn(async () => bytes),
        checkSyntax: vi.fn(async () => {}),
        restartProxy,
        sleep: async () => {},
      };
    };
    return { stateDir, readyFile, readyRestart, base };
  }

  function crashOnRestart() {
    let entered!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const restartProxy = vi.fn(() => {
      entered();
      // Simulate the updater process dying after activation mutated current but before
      // readiness confirmation or rollback. The abandoned invocation never resumes.
      return new Promise<void>(() => {});
    });
    return { restartProxy, reached };
  }

  function journalPath(stateDir: string) {
    return join(stateDir, 'pending-activation.json');
  }

  it('recovers a v1 -> v2 mid-activation crash, skips failed v2, and upgrades from restored v1', async () => {
    const state = await setupState();
    await expect(
      runProxyUpdate(state.base(v1, bytesV1, state.readyRestart))
    ).resolves.toMatchObject({ status: 'updated' });

    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download during crash recovery');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);

    const skipRestart = vi.fn(async () => {
      throw new Error('must not restart for a failed sha256');
    });
    const skipDeps = {
      ...state.base(v2, bytesV2, skipRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a failed sha256');
      }),
    };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    expect(skipRestart).not.toHaveBeenCalled();
    expect(skipDeps.downloadBytes).not.toHaveBeenCalled();

    let restartCalls = 0;
    const failingUpgradeRestart = vi.fn(async () => {
      restartCalls += 1;
      if (restartCalls === 1) throw new Error('v3 candidate restart failed');
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v3, bytesV3, failingUpgradeRestart))).resolves.toEqual({
      status: 'rolled_back',
      version: v3.version,
      sha256: v3.sha256,
    });
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect(failingUpgradeRestart).toHaveBeenCalledTimes(2);

    await expect(runProxyUpdate(state.base(v4, bytesV4, state.readyRestart))).resolves.toEqual({
      status: 'updated',
      version: v4.version,
      sha256: v4.sha256,
    });
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v4.sha256}`);
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
  });

  it('recovers a baked -> v2 mid-activation crash and clears stale previous on later upgrade', async () => {
    const state = await setupState();
    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download during crash recovery');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);

    const skipRestart = vi.fn(async () => {
      throw new Error('must not restart for a failed sha256');
    });
    const skipDeps = {
      ...state.base(v2, bytesV2, skipRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a failed sha256');
      }),
    };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });

    await symlink(`releases/${v2.sha256}`, join(state.stateDir, 'previous'));
    await expect(runProxyUpdate(state.base(v3, bytesV3, state.readyRestart))).resolves.toEqual({
      status: 'updated',
      version: v3.version,
      sha256: v3.sha256,
    });
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v3.sha256}`);
    expect(existsSync(join(state.stateDir, 'previous'))).toBe(false);
  });

  it('recovers an interrupted in-place repair by rolling back to the previous release', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await runProxyUpdate(state.base(v2, bytesV2, state.readyRestart));
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
    await writeFile(join(state.stateDir, 'current', 'stack-proxy.mjs'), 'local corruption');

    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    expect(existsSync(journalPath(state.stateDir))).toBe(true);
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(await readFile(join(state.stateDir, 'current', 'stack-proxy.mjs'))).toEqual(bytesV2);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download during crash recovery');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect(await readFile(join(state.stateDir, 'current', 'stack-proxy.mjs'))).toEqual(bytesV1);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('recovers an interrupted revert to baked and clears previous on confirmed revert', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await runProxyUpdate(state.base(v2, bytesV2, state.readyRestart));
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);

    const crash = crashOnRestart();
    void runProxyUpdate(state.base('baked', bytesV2, crash.restartProxy));
    await crash.reached;
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    const recoveryDeps = {
      ...state.base('baked', bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download during crash recovery');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).rejects.toThrow(
      'Baked proxy did not become ready; restored previous release'
    );
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);

    await expect(runProxyUpdate(state.base('baked', bytesV2, state.readyRestart))).resolves.toEqual(
      { status: 'reverted_to_baked' }
    );
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect(existsSync(join(state.stateDir, 'previous'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('does not roll back or blacklist a release when success cleanup fails after readiness', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await mkdir(join(state.stateDir, 'previous'));

    await expect(runProxyUpdate(state.base(v2, bytesV2, state.readyRestart))).rejects.toThrow();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    const deps = state.base(v2, bytesV2, state.readyRestart);
    deps.downloadBytes = vi.fn(async () => {
      throw new Error('must not redownload a healthy release after cleanup failure');
    });
    await expect(runProxyUpdate(deps)).resolves.toEqual({
      status: 'up_to_date',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(deps.downloadBytes).not.toHaveBeenCalled();
  });

  it('does not restore the previous release when baked-revert cleanup fails after readiness', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    const stubbornPrevious = join(state.stateDir, 'previous');
    await mkdir(stubbornPrevious);

    await expect(
      runProxyUpdate(state.base('baked', bytesV1, state.readyRestart))
    ).rejects.toThrow();
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);

    await rm(stubbornPrevious, { recursive: true, force: true });
    await expect(runProxyUpdate(state.base('baked', bytesV1, state.readyRestart))).resolves.toEqual(
      {
        status: 'baked',
      }
    );
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
  });

  it('retains the journal through a mid-rollback restart failure and recovers before skipping', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));

    const failingRestart = vi.fn(async () => {
      if (failingRestart.mock.calls.length === 1) {
        throw new Error('v2 candidate restart failed');
      }
      throw new Error('rollback restart failed');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, failingRestart))).rejects.toThrow(
      'rollback restart failed'
    );
    expect(failingRestart).toHaveBeenCalledTimes(2);
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download during crash recovery');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);

    const skipRestart = vi.fn(async () => {
      throw new Error('must not restart for a failed sha256');
    });
    const skipDeps = {
      ...state.base(v2, bytesV2, skipRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a failed sha256');
      }),
    };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    expect(skipRestart).not.toHaveBeenCalled();
    expect(skipDeps.downloadBytes).not.toHaveBeenCalled();
  });
});

describe('non-canonical base64 signatures', () => {
  const bytes = Buffer.from('console.log("proxy");\n');

  it('decodes only canonical base64 signatures', () => {
    const manifest = legacyManifestWithBase64UrlSignature(bytes);
    const decoded = decodeCanonicalBase64(manifest.signature);
    expect(decoded?.equals(Buffer.from(manifest.signature, 'base64'))).toBe(true);
    for (const [kind, variant] of Object.entries(nonCanonicalBase64Variants(manifest.signature))) {
      expect(decodeCanonicalBase64(variant), kind).toBeUndefined();
    }
  });

  it('rejects non-canonical base64 for format 1 Ed25519 signatures', () => {
    const manifest = legacyManifestWithBase64UrlSignature(bytes);
    expect(verifyProxyReleaseSignature(manifest, keys)).toBe(true);
    const variants = nonCanonicalBase64Variants(manifest.signature);
    for (const [kind, signature] of Object.entries(variants)) {
      expect(verifyProxyReleaseSignature({ ...manifest, signature }, keys), kind).toBe(false);
    }
  });

  it('rejects non-canonical base64 for format 2 ML-DSA-87 signatures', () => {
    const manifest = modernManifestWithBase64UrlSignatures();
    expect(verifyProxyReleaseSignature(manifest, { pq: trustedKeys.pq })).toBe(true);
    const variants = nonCanonicalBase64Variants(manifest.mlDsa87Signature);
    for (const [kind, mlDsa87Signature] of Object.entries(variants)) {
      expect(
        verifyProxyReleaseSignature({ ...manifest, mlDsa87Signature }, { pq: trustedKeys.pq }),
        kind
      ).toBe(false);
    }
  });

  it('rejects non-canonical base64 for format 2 Ed25519 co-signer signatures', () => {
    const manifest = modernManifestWithBase64UrlSignatures(true);
    const ed25519 = manifest.ed25519;
    if (!ed25519) throw new Error('Dual release needs a co-signer');
    expect(verifyProxyReleaseSignature(manifest, trustedKeys)).toBe(true);
    const variants = nonCanonicalBase64Variants(ed25519.signature);
    for (const [kind, signature] of Object.entries(variants)) {
      expect(
        verifyProxyReleaseSignature(
          { ...manifest, ed25519: { ...ed25519, signature } },
          trustedKeys
        ),
        kind
      ).toBe(false);
    }
  });

  it('rejects schema-valid non-canonical signatures before downloading or restarting', async () => {
    const legacy = legacyManifestWithBase64UrlSignature(bytes);
    const modern = modernManifestWithBase64UrlSignatures(true);
    const ed25519 = modern.ed25519;
    if (!ed25519) throw new Error('Dual release needs a co-signer');
    const legacyVariants = nonCanonicalBase64Variants(legacy.signature);
    const modernVariants = nonCanonicalBase64Variants(modern.mlDsa87Signature);
    const coSignerVariants = nonCanonicalBase64Variants(ed25519.signature);
    for (const manifest of [
      { ...legacy, signature: legacyVariants['missing padding'] },
      { ...legacy, signature: legacyVariants['trailing whitespace'] },
      { ...modern, mlDsa87Signature: modernVariants['non-zero unused trailing bits'] },
      { ...modern, ed25519: { ...ed25519, signature: coSignerVariants['missing padding'] } },
    ]) {
      const stateDir = await makeTempDir();
      const downloadBytes = vi.fn(async () => bytes);
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir,
          readyFile: join(stateDir, 'ready'),
          keys: trustedKeys,
          readReleaseParameter: async () => JSON.stringify(manifest),
          downloadBytes,
          checkSyntax: vi.fn(async () => {}),
          restartProxy,
        })
      ).rejects.toThrow('Invalid signature');
      expect(downloadBytes).not.toHaveBeenCalled();
      expect(restartProxy).not.toHaveBeenCalled();
    }
  });
});

describe('proxy updater verified-state cache', () => {
  const bytes = Buffer.from('console.log("cached proxy");\n');
  const manifest = makeModernManifest(bytes, { dual: true });

  async function activateAndCache(cache: ReturnType<typeof createProxyUpdaterCache>) {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const deps: ProxyUpdaterDeps = {
      stateDir,
      readyFile,
      keys: trustedKeys,
      readReleaseParameter: async () => JSON.stringify(manifest),
      downloadBytes: vi.fn(async () => bytes),
      checkSyntax: vi.fn(async () => {}),
      restartProxy: vi.fn(async () => {
        await writeFile(readyFile, 'ready');
      }),
      cache,
    };
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'updated' });
    await expect(runProxyUpdate(deps)).resolves.toMatchObject({ status: 'up_to_date' });
    return { deps, stateDir, readyFile };
  }

  it('reuses verified state without parsing, signature verification, or digest hashing', async () => {
    const cache = createProxyUpdaterCache();
    const fixture = await activateAndCache(cache);
    const verifySpy = vi.spyOn(cache.verifier, 'verify');
    const stats = { ...cache.stats };

    await expect(runProxyUpdate(fixture.deps)).resolves.toEqual({
      status: 'up_to_date',
      version: manifest.version,
      sha256: manifest.sha256,
    });
    expect(cache.stats).toEqual(stats);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it.each(['corrupt', 'delete'])(
    'invalidates on stack-proxy.mjs %s and repairs the release',
    async issue => {
      const cache = createProxyUpdaterCache();
      const fixture = await activateAndCache(cache);
      const script = join(fixture.stateDir, 'current', 'stack-proxy.mjs');
      if (issue === 'delete') await rm(script);
      else await writeFile(script, 'console.log("corrupted bundle with a larger size");\n');
      const stats = { ...cache.stats };

      await expect(runProxyUpdate(fixture.deps)).resolves.toMatchObject({ status: 'updated' });
      expect(await readFile(script)).toEqual(bytes);
      expect(cache.stats.manifestParses).toBe(stats.manifestParses + 1);
      expect(cache.stats.signatureVerifications).toBe(stats.signatureVerifications + 1);
      expect(cache.stats.digestVerifications).toBeGreaterThan(stats.digestVerifications);
    }
  );

  it('invalidates when the raw manifest changes, including a mismatched sha512', async () => {
    const cache = createProxyUpdaterCache();
    const fixture = await activateAndCache(cache);
    const mismatched = makeModernManifest(bytes, { dual: true, sha512: '0'.repeat(128) });
    const stats = { ...cache.stats };

    await expect(
      runProxyUpdate({
        ...fixture.deps,
        readReleaseParameter: async () => JSON.stringify(mismatched),
      })
    ).rejects.toThrow('SHA-512 mismatch');
    expect(cache.stats.manifestParses).toBe(stats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(stats.signatureVerifications + 1);
  });

  it('invalidates when the keys object identity changes', async () => {
    const cache = createProxyUpdaterCache();
    const fixture = await activateAndCache(cache);
    const stats = { ...cache.stats };

    await expect(
      runProxyUpdate({ ...fixture.deps, keys: { ...trustedKeys } })
    ).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats.manifestParses).toBe(stats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(stats.signatureVerifications + 1);
    expect(cache.stats.digestVerifications).toBe(stats.digestVerifications + 1);
  });

  it('expires cached state after the TTL', async () => {
    let now = 0;
    const cache = createProxyUpdaterCache({ now: () => now, ttlMs: 1_000 });
    const fixture = await activateAndCache(cache);
    const stats = { ...cache.stats };

    now = 999;
    await expect(runProxyUpdate(fixture.deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats).toEqual(stats);
    now = 1_000;
    await expect(runProxyUpdate(fixture.deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats.manifestParses).toBe(stats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(stats.signatureVerifications + 1);
    expect(cache.stats.digestVerifications).toBe(stats.digestVerifications + 1);
  });

  it('invalidates cached state explicitly', async () => {
    const cache = createProxyUpdaterCache();
    const fixture = await activateAndCache(cache);
    const stats = { ...cache.stats };

    cache.invalidate();
    await expect(runProxyUpdate(fixture.deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats.manifestParses).toBe(stats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(stats.signatureVerifications + 1);
    expect(cache.stats.digestVerifications).toBe(stats.digestVerifications + 1);
  });

  it('bounds verified states by maxEntries', async () => {
    const cache = createProxyUpdaterCache({ maxEntries: 1 });
    const first = await activateAndCache(cache);
    const second = await activateAndCache(cache);

    const firstStats = { ...cache.stats };
    await expect(runProxyUpdate(first.deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats.manifestParses).toBe(firstStats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(firstStats.signatureVerifications + 1);

    const secondStats = { ...cache.stats };
    await expect(runProxyUpdate(second.deps)).resolves.toMatchObject({ status: 'up_to_date' });
    expect(cache.stats.manifestParses).toBe(secondStats.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(secondStats.signatureVerifications + 1);
  });

  it('caches skipped_failed and retries when failed-sha256 is removed, modified, or baked', async () => {
    const cache = createProxyUpdaterCache();
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const failedFile = join(stateDir, 'failed-sha256');
    const v2Bytes = Buffer.from('console.log("failed v2");\n');
    const v2 = makeSignedManifest(v2Bytes, { version: '2026.12.08-301' });
    let clock = 0;
    const baseDeps: ProxyUpdaterDeps = {
      stateDir,
      readyFile,
      keys: trustedKeys,
      readReleaseParameter: async () => JSON.stringify(v2),
      downloadBytes: vi.fn(async () => v2Bytes),
      checkSyntax: vi.fn(async () => {}),
      restartProxy: vi.fn(async () => {}),
      sleep: async ms => {
        clock += ms;
      },
      now: () => clock,
      readyTimeoutMs: 1_000,
      cache,
    };
    await expect(runProxyUpdate(baseDeps)).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });

    const skipDeps: ProxyUpdaterDeps = {
      ...baseDeps,
      downloadBytes: vi.fn(async () => {
        throw new Error('must not download');
      }),
      restartProxy: vi.fn(async () => {
        throw new Error('must not restart');
      }),
    };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    const cachedStats = { ...cache.stats };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    expect(cache.stats).toEqual(cachedStats);

    await expect(
      runProxyUpdate({ ...skipDeps, readReleaseParameter: async () => 'baked' })
    ).resolves.toEqual({ status: 'baked' });
    const afterBaked = { ...cache.stats };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    expect(cache.stats.manifestParses).toBe(afterBaked.manifestParses + 1);
    expect(cache.stats.signatureVerifications).toBe(afterBaked.signatureVerifications + 1);

    await rm(failedFile);
    const retryAfterRemoval = vi.fn(async () => {
      throw new Error('retry after removal');
    });
    const statsBeforeRemoval = { ...cache.stats };
    await expect(runProxyUpdate({ ...skipDeps, downloadBytes: retryAfterRemoval })).rejects.toThrow(
      'retry after removal'
    );
    expect(retryAfterRemoval).toHaveBeenCalledOnce();
    expect(cache.stats.manifestParses).toBe(statsBeforeRemoval.manifestParses + 1);

    await writeFile(failedFile, `${v2.sha256}\n`);
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    const warmedStats = { ...cache.stats };
    await expect(runProxyUpdate(skipDeps)).resolves.toEqual({
      status: 'skipped_failed',
      sha256: v2.sha256,
    });
    expect(cache.stats).toEqual(warmedStats);

    await writeFile(failedFile, 'modified\n');
    const retryAfterModification = vi.fn(async () => {
      throw new Error('retry after modification');
    });
    await expect(
      runProxyUpdate({ ...skipDeps, downloadBytes: retryAfterModification })
    ).rejects.toThrow('retry after modification');
    expect(retryAfterModification).toHaveBeenCalledOnce();
    expect(cache.stats.manifestParses).toBe(warmedStats.manifestParses + 1);
  });
});

describe('proxy update loop', () => {
  it('polls periodically with the default interval until aborted', async () => {
    const stateDir = await makeTempDir();
    const controller = new AbortController();
    const readReleaseParameter = vi.fn(async () => 'baked');
    const wait = vi.fn(async (intervalMs: number, signal?: AbortSignal) => {
      expect(intervalMs).toBe(60_000);
      expect(signal).toBe(controller.signal);
      if (wait.mock.calls.length === 3) controller.abort();
    });
    const results: ProxyUpdateResult[] = [];
    await proxyUpdateLoop(
      {
        stateDir,
        readyFile: join(stateDir, 'ready'),
        keys: trustedKeys,
        readReleaseParameter,
        downloadBytes: vi.fn(async () => {
          throw new Error('unused');
        }),
        checkSyntax: vi.fn(async () => {}),
        restartProxy: vi.fn(async () => {}),
      },
      {
        signal: controller.signal,
        wait,
        onResult: result => results.push(result),
      }
    );
    expect(readReleaseParameter).toHaveBeenCalledTimes(3);
    expect(readReleaseParameter).toHaveBeenCalledWith(controller.signal);
    expect(wait).toHaveBeenCalledTimes(3);
    expect(results).toEqual([{ status: 'baked' }, { status: 'baked' }, { status: 'baked' }]);
  });

  it('stops immediately when aborted and cancels interval waits promptly', async () => {
    const stateDir = await makeTempDir();
    const controller = new AbortController();
    controller.abort();
    const readReleaseParameter = vi.fn(async () => 'baked');
    const wait = vi.fn(async () => {});
    await proxyUpdateLoop(
      {
        stateDir,
        readyFile: join(stateDir, 'ready'),
        keys: trustedKeys,
        readReleaseParameter,
        downloadBytes: vi.fn(async () => new Uint8Array()),
        checkSyntax: vi.fn(async () => {}),
        restartProxy: vi.fn(async () => {}),
      },
      { signal: controller.signal, wait }
    );
    expect(readReleaseParameter).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();

    const waitingController = new AbortController();
    let settled = false;
    const waiting = waitForUpdateInterval(60_000, waitingController.signal).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    waitingController.abort();
    await waiting;
    expect(settled).toBe(true);
    await waitForUpdateInterval(60_000, waitingController.signal);
  });

  it('reuses the updater cache across ticks', async () => {
    const cache = createProxyUpdaterCache();
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const bytes = Buffer.from('console.log("loop proxy");\n');
    const manifest = makeModernManifest(bytes, { dual: true });
    const controller = new AbortController();
    const readReleaseParameter = vi.fn(async () => JSON.stringify(manifest));
    const downloadBytes = vi.fn(async () => bytes);
    const restartProxy = vi.fn(async () => {
      await writeFile(readyFile, 'ready');
    });
    let waits = 0;
    const results: ProxyUpdateResult[] = [];
    await proxyUpdateLoop(
      {
        stateDir,
        readyFile,
        keys: trustedKeys,
        readReleaseParameter,
        downloadBytes,
        checkSyntax: vi.fn(async () => {}),
        restartProxy,
        cache,
      },
      {
        signal: controller.signal,
        wait: async () => {
          waits += 1;
          if (waits === 4) controller.abort();
        },
        onResult: result => results.push(result),
      }
    );
    expect(results.map(result => result.status)).toEqual([
      'updated',
      'up_to_date',
      'up_to_date',
      'up_to_date',
    ]);
    expect(readReleaseParameter).toHaveBeenCalledTimes(4);
    expect(downloadBytes).toHaveBeenCalledTimes(1);
    expect(restartProxy).toHaveBeenCalledTimes(1);
    expect(cache.stats.manifestParses).toBe(2);
    expect(cache.stats.signatureVerifications).toBe(2);
    expect(cache.stats.digestVerifications).toBe(2);
  });

  it('reports errors and keeps polling', async () => {
    const stateDir = await makeTempDir();
    const controller = new AbortController();
    let reads = 0;
    const readReleaseParameter = vi.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('ssm unavailable');
      return 'baked';
    });
    const onError = vi.fn();
    const results: ProxyUpdateResult[] = [];
    let waits = 0;
    await proxyUpdateLoop(
      {
        stateDir,
        readyFile: join(stateDir, 'ready'),
        keys: trustedKeys,
        readReleaseParameter,
        downloadBytes: vi.fn(async () => new Uint8Array()),
        checkSyntax: vi.fn(async () => {}),
        restartProxy: vi.fn(async () => {}),
      },
      {
        signal: controller.signal,
        wait: async () => {
          waits += 1;
          if (waits === 3) controller.abort();
        },
        onResult: result => results.push(result),
        onError,
      }
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(results).toEqual([{ status: 'baked' }, { status: 'baked' }]);
    expect(readReleaseParameter).toHaveBeenCalledTimes(3);
  });

  it('rejects non-positive or non-finite intervals', async () => {
    const stateDir = await makeTempDir();
    const signal = new AbortController().signal;
    const deps: ProxyUpdaterDeps = {
      stateDir,
      readyFile: join(stateDir, 'ready'),
      keys: trustedKeys,
      readReleaseParameter: vi.fn(async () => 'baked'),
      downloadBytes: vi.fn(async () => new Uint8Array()),
      checkSyntax: vi.fn(async () => {}),
      restartProxy: vi.fn(async () => {}),
    };
    for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(proxyUpdateLoop(deps, { intervalMs, signal })).rejects.toThrow(
        'positive finite number'
      );
    }
  });

  it('suppresses update results and errors once aborted', async () => {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const baseDeps = {
      stateDir,
      readyFile,
      keys: trustedKeys,
      downloadBytes: vi.fn(async () => new Uint8Array()),
      checkSyntax: vi.fn(async () => {}),
      restartProxy: vi.fn(async () => {}),
    };

    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const readReleaseParameter = vi.fn((signal?: AbortSignal) => {
      markStarted();
      return new Promise<string>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('AWS request failed (0, TransportError)'));
        });
      });
    });
    const onError = vi.fn();
    const onResult = vi.fn();
    const loop = proxyUpdateLoop(
      { ...baseDeps, readReleaseParameter },
      { signal: controller.signal, onError, onResult }
    );
    await started;
    controller.abort();
    await loop;
    expect(onError).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();

    const lateController = new AbortController();
    const lateError = vi.fn();
    const lateResult = vi.fn();
    await proxyUpdateLoop(
      {
        ...baseDeps,
        readReleaseParameter: async () => {
          lateController.abort();
          return 'baked';
        },
      },
      { signal: lateController.signal, onError: lateError, onResult: lateResult }
    );
    expect(lateError).not.toHaveBeenCalled();
    expect(lateResult).not.toHaveBeenCalled();
  });

  it('stops before download and activation when aborted after the SSM read', async () => {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const bytes = Buffer.from('console.log("aborted release");\n');
    const manifest = makeModernManifest(bytes, { dual: true });
    const controller = new AbortController();
    const downloadBytes = vi.fn(async () => bytes);
    const restartProxy = vi.fn(async () => {});

    await expect(
      runProxyUpdate(
        {
          stateDir,
          readyFile,
          keys: trustedKeys,
          readReleaseParameter: async () => {
            controller.abort();
            return JSON.stringify(manifest);
          },
          downloadBytes,
          checkSyntax: vi.fn(async () => {}),
          restartProxy,
        },
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(downloadBytes).not.toHaveBeenCalled();
    expect(restartProxy).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, 'current'))).toBe(false);
  });

  it('rolls back an unconfirmed release when aborted during readiness polling', async () => {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const bytes = Buffer.from('console.log("slow ready release");\n');
    const manifest = makeModernManifest(bytes, { dual: true });
    const controller = new AbortController();
    const downloadBytes = vi.fn(async () => bytes);
    const restartProxy = vi.fn(async () => {});

    await expect(
      runProxyUpdate(
        {
          stateDir,
          readyFile,
          keys: trustedKeys,
          readReleaseParameter: async () => JSON.stringify(manifest),
          downloadBytes,
          checkSyntax: vi.fn(async () => {}),
          restartProxy,
          readyTimeoutMs: 30_000,
          sleep: async () => {
            controller.abort();
          },
        },
        controller.signal
      )
    ).resolves.toEqual({
      status: 'rolled_back',
      version: manifest.version,
      sha256: manifest.sha256,
    });

    expect(downloadBytes).toHaveBeenCalledWith(manifest.url, controller.signal);
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(existsSync(join(stateDir, 'current'))).toBe(false);
    expect((await readFile(join(stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(manifest.sha256);
    expect(existsSync(join(stateDir, 'pending-activation.json'))).toBe(false);
  });

  it('recovers a pending activation journal even when already aborted', async () => {
    const stateDir = await makeTempDir();
    const readyFile = join(stateDir, 'ready');
    const releasesDir = join(stateDir, 'releases');
    const previousDir = join(releasesDir, 'previous-release');
    const targetDir = join(releasesDir, 'unconfirmed-release');
    await mkdir(previousDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await symlink('releases/unconfirmed-release', join(stateDir, 'current'));
    await writeFile(
      join(stateDir, 'pending-activation.json'),
      `${JSON.stringify({
        kind: 'release',
        version: '2026.12.08-99',
        sha256: 'a'.repeat(64),
        target: 'releases/unconfirmed-release',
        rollbackTarget: 'releases/previous-release',
      })}\n`
    );
    const controller = new AbortController();
    controller.abort();
    const restartProxy = vi.fn(async () => {});

    await expect(
      runProxyUpdate(
        {
          stateDir,
          readyFile,
          keys: trustedKeys,
          readReleaseParameter: vi.fn(async () => {
            throw new Error('must not read the SSM parameter while recovering');
          }),
          downloadBytes: vi.fn(async () => {
            throw new Error('must not download while recovering');
          }),
          checkSyntax: vi.fn(async () => {}),
          restartProxy,
        },
        controller.signal
      )
    ).resolves.toEqual({
      status: 'rolled_back',
      version: '2026.12.08-99',
      sha256: 'a'.repeat(64),
    });

    expect(restartProxy).toHaveBeenCalledOnce();
    expect(await readlink(join(stateDir, 'current'))).toBe('releases/previous-release');
    expect((await readFile(join(stateDir, 'failed-sha256'), 'utf8')).trim()).toBe('a'.repeat(64));
    expect(existsSync(join(stateDir, 'pending-activation.json'))).toBe(false);
  });
});
