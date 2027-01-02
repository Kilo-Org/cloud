import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeCanonicalBase64 } from './proxy-release.js';
import {
  canonicalProxyReleasePayload,
  checkProxySyntax,
  CommandTimeoutError,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_RESTART_TIMEOUT_MS,
  DEFAULT_SYNTAX_CHECK_TIMEOUT_MS,
  restartProxyService,
  runProxyUpdate,
  verifyProxyReleaseSignature,
  type ProxyReleaseManifest,
  type ProxyUpdaterDeps,
} from './proxy-updater.js';

const fsFault = vi.hoisted(() => ({
  failRemovePath: undefined as string | undefined,
  capturedRemoved: [] as Array<{ path: string; contents: string }>,
  beforeRead: undefined as ((path: string) => void) | undefined,
  beforeReadlink: undefined as ((path: string) => void) | undefined,
  beforeRename: undefined as ((from: string, to: string) => void) | undefined,
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (typeof args[0] === 'string') fsFault.beforeRead?.(args[0]);
      return actual.readFile(...args);
    },
    readlink: async (...args: Parameters<typeof actual.readlink>) => {
      if (typeof args[0] === 'string') fsFault.beforeReadlink?.(args[0]);
      return actual.readlink(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (typeof args[0] === 'string' && typeof args[1] === 'string') {
        fsFault.beforeRename?.(args[0], args[1]);
      }
      return actual.rename(...args);
    },
    rm: async (
      path: Parameters<typeof actual.rm>[0],
      options?: Parameters<typeof actual.rm>[1]
    ) => {
      if (fsFault.failRemovePath === String(path)) {
        fsFault.capturedRemoved.push({
          path: String(path),
          contents: await actual.readFile(String(path), 'utf8'),
        });
        throw new Error('injected journal removal failure');
      }
      return actual.rm(path, options);
    },
  };
});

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
  fsFault.failRemovePath = undefined;
  fsFault.capturedRemoved.length = 0;
  fsFault.beforeRead = undefined;
  fsFault.beforeReadlink = undefined;
  fsFault.beforeRename = undefined;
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
    const restartProxy = vi.fn(async () => {
      // The candidate restart never writes readyFile; the rollback restart does.
      if (restartProxy.mock.calls.length === 2) {
        await writeFile(readyFile, '{"ok":true}');
      }
    });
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

  function structuredMarker(proxyVersion: string, generation: string) {
    return JSON.stringify({ proxyVersion, generation, readyAt: 1 });
  }

  function structuredRestart(readyFile: string, proxyVersion: string, generation: string) {
    return vi.fn(async () => {
      await writeFile(readyFile, structuredMarker(proxyVersion, generation));
    });
  }

  async function activateBaseline(
    state: Awaited<ReturnType<typeof setupState>>,
    manifest: LegacyManifest,
    bytes: Uint8Array,
    generation: string
  ) {
    const restart = structuredRestart(state.readyFile, manifest.version, generation);
    await expect(runProxyUpdate(state.base(manifest, bytes, restart))).resolves.toMatchObject({
      status: 'updated',
    });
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
    expect(JSON.parse(await readFile(journalPath(state.stateDir), 'utf8'))).toMatchObject({
      kind: 'release',
      phase: 'restarting',
    });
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

  it('reconciles a release whose journal write fails after readiness without rollback or blacklisting', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');

    const faultRestart = vi.fn(async () => {
      await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2'));
      await chmod(state.stateDir, 0o555);
    });
    try {
      await expect(runProxyUpdate(state.base(v2, bytesV2, faultRestart))).rejects.toThrow();
    } finally {
      await chmod(state.stateDir, 0o755);
    }
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    const recoveryRestart = vi.fn(async () => {
      throw new Error('must not restart during reconciliation');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).not.toHaveBeenCalled();
    expect(recoveryDeps.downloadBytes).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    await expect(runProxyUpdate(state.base(v2, bytesV2, state.readyRestart))).resolves.toEqual({
      status: 'up_to_date',
      version: v2.version,
      sha256: v2.sha256,
    });
  });

  it('reconciles a ready journal on startup without requiring a ready marker', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');

    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    await rm(state.readyFile, { force: true });
    await writeFile(
      journalPath(state.stateDir),
      `${JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
        phase: 'ready',
        repairing: false,
        previousTarget: `releases/${v1.sha256}`,
      })}\n`
    );

    const recoveryDeps = {
      ...state.base(v2, bytesV2, state.readyRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
      restartProxy: vi.fn(async () => {
        throw new Error('must not restart a reconciled release');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('reconciles a release after a crash following readiness only when the ready marker is fresh', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');

    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2'));

    const recoverDeps = {
      ...state.base(v2, bytesV2, state.readyRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
      restartProxy: vi.fn(async () => {
        throw new Error('must not restart a reconciled release');
      }),
    };
    await expect(runProxyUpdate(recoverDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoverDeps.restartProxy).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    // A stale marker from the previous generation must still roll back.
    const state2 = await setupState();
    await activateBaseline(state2, v1, bytesV1, 'gen-v1');
    const crash2 = crashOnRestart();
    void runProxyUpdate(state2.base(v2, bytesV2, crash2.restartProxy));
    await crash2.reached;
    await writeFile(state2.readyFile, structuredMarker(v2.version, 'gen-v1'));

    const rollbackRestart = structuredRestart(state2.readyFile, v1.version, 'gen-v1-restored');
    await expect(runProxyUpdate(state2.base(v2, bytesV2, rollbackRestart))).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(rollbackRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state2.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state2.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
  });

  it('reconciles a version-distinct restarting journal without a previous generation', async () => {
    const state = await setupState();
    // The baseline proxy wrote the legacy unstructured marker, so no generation is recorded.
    await expect(
      runProxyUpdate(state.base(v1, bytesV1, state.readyRestart))
    ).resolves.toMatchObject({ status: 'updated' });
    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    const pending = JSON.parse(await readFile(journalPath(state.stateDir), 'utf8')) as {
      phase?: string;
      previousGeneration?: string;
    };
    expect(pending.phase).toBe('restarting');
    expect(pending.previousGeneration).toBeUndefined();
    await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2'));

    const recoverDeps = {
      ...state.base(v2, bytesV2, state.readyRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
      restartProxy: vi.fn(async () => {
        throw new Error('must not restart a reconciled release');
      }),
    };
    await expect(runProxyUpdate(recoverDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoverDeps.restartProxy).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('rolls back an activating journal even when a matching ready marker survives', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');
    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    await writeFile(
      journalPath(state.stateDir),
      `${JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
        phase: 'activating',
        previousGeneration: 'gen-v1',
        repairing: false,
        previousTarget: `releases/${v1.sha256}`,
      })}\n`
    );
    await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2'));

    const rollbackRestart = structuredRestart(state.readyFile, v1.version, 'gen-v1-restored');
    await expect(runProxyUpdate(state.base(v2, bytesV2, rollbackRestart))).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(rollbackRestart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('rolls back a restarting journal when the ready marker is missing or mismatched', async () => {
    for (const marker of [undefined, '{"ok":true}', structuredMarker(v1.version, 'gen-v2')]) {
      const state = await setupState();
      await activateBaseline(state, v1, bytesV1, 'gen-v1');
      const crash = crashOnRestart();
      void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
      await crash.reached;
      await rm(state.readyFile, { force: true });
      if (marker) await writeFile(state.readyFile, marker);

      const rollbackRestart = structuredRestart(state.readyFile, v1.version, 'gen-v1-restored');
      await expect(runProxyUpdate(state.base(v2, bytesV2, rollbackRestart))).resolves.toEqual({
        status: 'rolled_back',
        version: v2.version,
        sha256: v2.sha256,
      });
      expect(rollbackRestart).toHaveBeenCalledOnce();
      expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
      expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(
        v2.sha256
      );
      expect(existsSync(journalPath(state.stateDir))).toBe(false);
    }
  });

  it('persists phase ready before removing a reconciled journal so a later restart cannot roll it back', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');
    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2'));

    const pendingPath = journalPath(state.stateDir);
    const noRestart = vi.fn(async () => {
      throw new Error('must not restart during reconciliation');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, noRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
    };

    fsFault.failRemovePath = pendingPath;
    await expect(runProxyUpdate(recoveryDeps)).rejects.toThrow('injected journal removal failure');
    fsFault.failRemovePath = undefined;
    expect(fsFault.capturedRemoved).toHaveLength(1);
    expect(JSON.parse(fsFault.capturedRemoved[0]!.contents)).toMatchObject({ phase: 'ready' });

    // The volatile ready marker may be gone on the next startup, but the durable ready journal
    // must still reconcile instead of rolling the confirmed release back.
    await rm(state.readyFile, { force: true });
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(noRestart).not.toHaveBeenCalled();
    expect(recoveryDeps.downloadBytes).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(pendingPath)).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('reconciles a legacy unphased journal only with a matching structured ready marker', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');
    const crash = crashOnRestart();
    void runProxyUpdate(state.base(v2, bytesV2, crash.restartProxy));
    await crash.reached;
    await writeFile(
      journalPath(state.stateDir),
      `${JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
      })}\n`
    );
    await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2-legacy'));

    const recoverDeps = {
      ...state.base(v2, bytesV2, state.readyRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled release');
      }),
      restartProxy: vi.fn(async () => {
        throw new Error('must not restart a reconciled release');
      }),
    };
    await expect(runProxyUpdate(recoverDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoverDeps.restartProxy).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    // An unstructured legacy marker cannot prove readiness and must roll back.
    const state2 = await setupState();
    await activateBaseline(state2, v1, bytesV1, 'gen-v1');
    const crash2 = crashOnRestart();
    void runProxyUpdate(state2.base(v2, bytesV2, crash2.restartProxy));
    await crash2.reached;
    await writeFile(
      journalPath(state2.stateDir),
      `${JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
      })}\n`
    );
    await writeFile(state2.readyFile, '{"ok":true}');

    await expect(
      runProxyUpdate(state2.base(v2, bytesV2, structuredRestart(state2.readyFile, v1.version, 'g')))
    ).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(await readlink(join(state2.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state2.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
  });

  it('reconciles an in-place repair whose journal write fails after readiness', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');
    await activateBaseline(state, v2, bytesV2, 'gen-v2');
    await writeFile(join(state.stateDir, 'current', 'stack-proxy.mjs'), 'local corruption');

    const faultRestart = vi.fn(async () => {
      await writeFile(state.readyFile, structuredMarker(v2.version, 'gen-v2-repaired'));
      await chmod(state.stateDir, 0o555);
    });
    try {
      await expect(runProxyUpdate(state.base(v2, bytesV2, faultRestart))).rejects.toThrow();
    } finally {
      await chmod(state.stateDir, 0o755);
    }
    expect(await readFile(join(state.stateDir, 'current', 'stack-proxy.mjs'))).toEqual(bytesV2);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);

    const recoveryRestart = vi.fn(async () => {
      throw new Error('must not restart during reconciliation');
    });
    const recoveryDeps = {
      ...state.base(v2, bytesV2, recoveryRestart),
      downloadBytes: vi.fn(async () => {
        throw new Error('must not redownload a reconciled repair');
      }),
    };
    await expect(runProxyUpdate(recoveryDeps)).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(recoveryRestart).not.toHaveBeenCalled();
    expect(recoveryDeps.downloadBytes).not.toHaveBeenCalled();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(await readlink(join(state.stateDir, 'previous'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('reconciles a baked revert whose journal write fails after readiness without restoring release', async () => {
    const state = await setupState();
    await activateBaseline(state, v1, bytesV1, 'gen-v1');

    const faultRestart = vi.fn(async () => {
      await writeFile(state.readyFile, structuredMarker('baked', 'gen-baked'));
      await chmod(state.stateDir, 0o555);
    });
    try {
      await expect(runProxyUpdate(state.base('baked', bytesV1, faultRestart))).rejects.toThrow();
    } finally {
      await chmod(state.stateDir, 0o755);
    }
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(true);

    const recoveryRestart = vi.fn(async () => {
      throw new Error('must not restart during reconciliation');
    });
    await expect(runProxyUpdate(state.base('baked', bytesV1, recoveryRestart))).resolves.toEqual({
      status: 'reverted_to_baked',
    });
    expect(recoveryRestart).not.toHaveBeenCalled();
    expect(existsSync(join(state.stateDir, 'current'))).toBe(false);
    expect(existsSync(join(state.stateDir, 'previous'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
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

  it('retains the activation journal when the rollback restart exits without readiness', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));

    let restartCalls = 0;
    const unreadyRollbackRestart = vi.fn(async () => {
      restartCalls += 1;
      if (restartCalls === 1) throw new Error('v2 candidate restart failed');
      // The rollback restart exits 0 without writing the ready marker.
      await rm(state.readyFile, { force: true });
    });
    let clock = 0;
    await expect(
      runProxyUpdate({
        ...state.base(v2, bytesV2, unreadyRollbackRestart),
        readyTimeoutMs: 1_000,
        now: () => {
          clock += 1_000;
          return clock;
        },
      })
    ).rejects.toThrow('Rolled back proxy release did not become ready');
    expect(unreadyRollbackRestart).toHaveBeenCalledTimes(2);
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(JSON.parse(await readFile(journalPath(state.stateDir), 'utf8'))).toMatchObject({
      kind: 'release',
      sha256: v2.sha256,
      phase: 'rolling_back',
    });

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
  });

  it('clears a pre-swap release journal without blacklisting and activates the release', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
        phase: 'prepared',
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('clears a pre-swap baked-start journal without blacklisting and activates the release', async () => {
    const state = await setupState();
    await mkdir(state.stateDir, { recursive: true });
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: null,
        phase: 'prepared',
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v2.sha256}`);
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('completes rollback after a crash once current was restored to the rollback target', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
        phase: 'rolling_back',
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect((await readFile(join(state.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(v2.sha256);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('treats an unswapped legacy journal without failed marker as pre-swap', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'updated',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(existsSync(join(state.stateDir, 'failed-sha256'))).toBe(false);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('rolls back a legacy journal pointing at rollback target when the failed marker matches', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await writeFile(join(state.stateDir, 'failed-sha256'), `${v2.sha256}\n`);
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });

  it('rolls back a legacy journal whose current target is the new release', async () => {
    const state = await setupState();
    await runProxyUpdate(state.base(v1, bytesV1, state.readyRestart));
    await runProxyUpdate(state.base(v2, bytesV2, state.readyRestart));
    await writeFile(
      journalPath(state.stateDir),
      JSON.stringify({
        kind: 'release',
        version: v2.version,
        sha256: v2.sha256,
        target: `releases/${v2.sha256}`,
        rollbackTarget: `releases/${v1.sha256}`,
      })
    );

    const restart = vi.fn(async () => {
      await writeFile(state.readyFile, '{"ok":true}');
    });
    await expect(runProxyUpdate(state.base(v2, bytesV2, restart))).resolves.toEqual({
      status: 'rolled_back',
      version: v2.version,
      sha256: v2.sha256,
    });
    expect(restart).toHaveBeenCalledOnce();
    expect(await readlink(join(state.stateDir, 'current'))).toBe(`releases/${v1.sha256}`);
    expect(existsSync(journalPath(state.stateDir))).toBe(false);
  });
});

describe('proxy updater subprocess timeout and abort resilience', () => {
  async function writeStub(dir: string, name: string, content: string) {
    const path = join(dir, name);
    await writeFile(path, content, 'utf8');
    await chmod(path, 0o755);
    return path;
  }

  async function withPathStubs<T>(
    scripts: Record<string, string>,
    fn: (dir: string) => Promise<T>
  ): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'proxy-updater-stubs-'));
    const originalPath = process.env.PATH;
    try {
      for (const [name, content] of Object.entries(scripts)) {
        await writeStub(dir, name, content);
      }
      process.env.PATH = `${dir}:${originalPath ?? ''}`;
      return await fn(dir);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(dir, { recursive: true, force: true });
    }
  }

  function structuredMarker(proxyVersion: string, generation: string) {
    return JSON.stringify({ proxyVersion, generation, readyAt: 1 });
  }

  async function readRecordedPids(pidFile: string): Promise<number[]> {
    const raw = await readFile(pidFile, 'utf8');
    const pids = raw
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter(pid => Number.isInteger(pid) && pid > 0);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    return pids;
  }

  async function expectPidsGone(pidFile: string): Promise<void> {
    const pids = await readRecordedPids(pidFile);
    const deadline = Date.now() + 2_000;
    for (const pid of pids) {
      while (true) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        if (alive) {
          try {
            const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
            if (/\) Z /.test(stat)) alive = false;
          } catch {
            alive = false;
          }
        }
        if (!alive) break;
        if (Date.now() >= deadline) throw new Error(`stub process ${pid} was not killed`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  }

  async function setupUpdater() {
    const root = await makeTempDir();
    const stateDir = join(root, 'state');
    const readyFile = join(root, 'ready');
    const bytesV1 = Buffer.from('console.log("v1");\n');
    const bytesV2 = Buffer.from('console.log("v2");\n');
    const v1 = makeSignedManifest(bytesV1, { version: '2026.12.08-201' });
    const v2 = makeSignedManifest(bytesV2, { version: '2026.12.08-202' });
    const installV1 = vi.fn(async () => {
      await writeFile(readyFile, '{"ok":true}');
    });
    const installed = await runProxyUpdate({
      stateDir,
      readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(v1),
      downloadBytes: async () => bytesV1,
      checkSyntax: async () => {},
      restartProxy: installV1,
      sleep: async () => {},
    });
    expect(installed).toEqual({
      status: 'updated',
      version: '2026.12.08-201',
      sha256: v1.sha256,
    });
    return { root, stateDir, readyFile, bytesV1, bytesV2, v1, v2 };
  }

  it('bounds hanging syntax checks and cleans staging without touching activation state', async () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_RESTART_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_SYNTAX_CHECK_TIMEOUT_MS).toBe(DEFAULT_COMMAND_TIMEOUT_MS);

    const f = await setupUpdater();
    const stubDir = await makeTempDir();
    const pidFile = join(stubDir, 'node.pids');
    const syntaxStub = await writeStub(
      stubDir,
      'node',
      `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 60 &\necho $! >> "${pidFile}"\nwait\n`
    );
    const restartProxy = vi.fn(async () => {
      await writeFile(f.readyFile, '{"ok":true}');
    });
    const checkSyntax = vi.fn(async (filePath: string, signal?: AbortSignal) => {
      await checkProxySyntax(filePath, {
        command: syntaxStub,
        timeoutMs: 500,
        ...(signal ? { signal } : {}),
      });
    });

    const started = Date.now();
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax,
        restartProxy,
        sleep: async () => {},
      })
    ).rejects.toBeInstanceOf(CommandTimeoutError);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(checkSyntax).toHaveBeenCalledTimes(1);
    expect(restartProxy).not.toHaveBeenCalled();
    await expectPidsGone(pidFile);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
    expect(await readdir(join(f.stateDir, 'releases'))).toEqual([f.v1.sha256]);
    expect(
      await readFile(join(f.stateDir, 'releases', `${f.v1.sha256}`, 'sha256.txt'), 'utf8')
    ).toBe(`${f.v1.sha256}\n`);
  });

  it('aborts a hanging syntax check promptly without blacklisting or activating', async () => {
    const f = await setupUpdater();
    const stubDir = await makeTempDir();
    const marker = join(stubDir, 'node.started');
    const pidFile = join(stubDir, 'node.pids');
    const syntaxStub = await writeStub(
      stubDir,
      'node',
      `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 60 &\n` +
        `echo $! >> "${pidFile}"\ntouch "${marker}"\nwait\n`
    );
    const controller = new AbortController();
    const restartProxy = vi.fn(async () => {
      await writeFile(f.readyFile, '{"ok":true}');
    });
    const checkSyntax = vi.fn(async (filePath: string, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      await checkProxySyntax(filePath, {
        command: syntaxStub,
        ...(signal ? { signal } : {}),
      });
    });
    const update = runProxyUpdate({
      stateDir: f.stateDir,
      readyFile: f.readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(f.v2),
      downloadBytes: async () => f.bytesV2,
      checkSyntax,
      restartProxy,
      sleep: async () => {},
      signal: controller.signal,
    });
    const rejection = expect(update).rejects.toThrow('stop now');
    const deadline = Date.now() + 2_000;
    while (!existsSync(marker)) {
      if (Date.now() >= deadline) throw new Error('syntax stub did not start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const started = Date.now();
    controller.abort(new Error('stop now'));
    await rejection;
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(restartProxy).not.toHaveBeenCalled();
    await expectPidsGone(pidFile);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
    expect(await readdir(join(f.stateDir, 'releases'))).toEqual([f.v1.sha256]);
  });

  it('rejects a pre-aborted signal before invoking dependency callbacks', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    controller.abort(new Error('stop now'));
    const readReleaseParameter = vi.fn(async () => JSON.stringify(f.v2));
    const downloadBytes = vi.fn(async () => f.bytesV2);
    const checkSyntax = vi.fn(async () => {});
    const restartProxy = vi.fn(async () => {});
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter,
        downloadBytes,
        checkSyntax,
        restartProxy,
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    expect(readReleaseParameter).not.toHaveBeenCalled();
    expect(downloadBytes).not.toHaveBeenCalled();
    expect(checkSyntax).not.toHaveBeenCalled();
    expect(restartProxy).not.toHaveBeenCalled();
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'releases', f.v2.sha256))).toBe(false);
  });

  it('rethrows aborts during candidate restart without rollback or blacklisting', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    let calls = 0;
    const restartProxy = vi.fn(async (signal?: AbortSignal) => {
      calls += 1;
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(new Error('stop now')), 10);
      });
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy,
        sleep: async () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    expect(restartProxy).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    const pending = JSON.parse(
      await readFile(join(f.stateDir, 'pending-activation.json'), 'utf8')
    ) as { phase?: string; sha256: string };
    expect(pending.sha256).toBe(f.v2.sha256);
    expect(pending.phase).toBe('interrupted');
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(f.readyFile, '{"ok":true}');
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => {
          throw new Error('must complete recovery before reading parameter');
        },
        downloadBytes: async () => {
          throw new Error('must not download during recovery');
        },
        checkSyntax: async () => {},
        restartProxy: recoveryRestart,
        sleep: async () => {},
      })
    ).resolves.toEqual({
      status: 'updated',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    expect(await readlink(join(f.stateDir, 'previous'))).toBe(`releases/${f.v1.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('rethrows aborts during readiness wait without rollback or blacklisting', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    const restartProxy = vi.fn(async () => {});
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy,
        hasReadyMarker: async () => {
          controller.abort(new Error('stop now'));
          return false;
        },
        sleep: async () => {},
        readyTimeoutMs: 60_000,
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    expect(restartProxy).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    const pending = JSON.parse(
      await readFile(join(f.stateDir, 'pending-activation.json'), 'utf8')
    ) as { phase?: string; sha256: string };
    expect(pending.phase).toBe('interrupted');
    expect(pending.sha256).toBe(f.v2.sha256);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);

    const recoveryRestart = vi.fn(async () => {
      await writeFile(f.readyFile, '{"ok":true}');
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => {
          throw new Error('must complete recovery before reading parameter');
        },
        downloadBytes: async () => {
          throw new Error('must not download during recovery');
        },
        checkSyntax: async () => {},
        restartProxy: recoveryRestart,
        sleep: async () => {},
      })
    ).resolves.toEqual({
      status: 'updated',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('completes activation when readiness is observed before the abort is handled', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    const restartProxy = vi.fn(async () => {});
    const result = await runProxyUpdate({
      stateDir: f.stateDir,
      readyFile: f.readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(f.v2),
      downloadBytes: async () => f.bytesV2,
      checkSyntax: async () => {},
      restartProxy,
      hasReadyMarker: async () => {
        controller.abort(new Error('stop now'));
        return true;
      },
      sleep: async () => {},
      signal: controller.signal,
    });
    expect(result).toEqual({
      status: 'updated',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('completes activation when abort lands during readiness sleep and marker appears', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    const restartProxy = vi.fn(async () => {});
    const result = await runProxyUpdate({
      stateDir: f.stateDir,
      readyFile: f.readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(f.v2),
      downloadBytes: async () => f.bytesV2,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {
        controller.abort(new Error('stop now'));
        await writeFile(f.readyFile, structuredMarker(f.v2.version, 'gen-v2'));
        throw controller.signal.reason;
      },
      readyTimeoutMs: 60_000,
      signal: controller.signal,
    });
    expect(result).toEqual({
      status: 'updated',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('restarts a same-version repair when an interrupted journal has no previous generation', async () => {
    const f = await setupUpdater();
    await writeFile(f.readyFile, structuredMarker(f.v1.version, 'gen-old'));
    await writeFile(join(f.stateDir, 'current', 'stack-proxy.mjs'), 'local corruption');
    // The previous proxy disconnected and removed its marker before the restart began.
    await rm(f.readyFile, { force: true });
    const controller = new AbortController();
    const abortedRestart = vi.fn(async (signal?: AbortSignal) => {
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(new Error('stop now')), 10);
      });
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v1),
        downloadBytes: async () => f.bytesV1,
        checkSyntax: async () => {},
        restartProxy: abortedRestart,
        sleep: async () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    const pending = JSON.parse(
      await readFile(join(f.stateDir, 'pending-activation.json'), 'utf8')
    ) as { phase?: string; repairing?: boolean; previousGeneration?: string };
    expect(pending.phase).toBe('interrupted');
    expect(pending.repairing).toBe(true);
    expect(pending.previousGeneration).toBeUndefined();

    // The still-running previous proxy reconnects and rewrites its old same-version marker.
    await writeFile(f.readyFile, structuredMarker(f.v1.version, 'gen-old'));
    const recoveryRestart = vi.fn(async () => {
      await writeFile(f.readyFile, structuredMarker(f.v1.version, 'gen-new'));
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => {
          throw new Error('must complete recovery before reading parameter');
        },
        downloadBytes: async () => {
          throw new Error('must not download during recovery');
        },
        checkSyntax: async () => {},
        restartProxy: recoveryRestart,
        sleep: async () => {},
      })
    ).resolves.toEqual({
      status: 'updated',
      version: f.v1.version,
      sha256: f.v1.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledTimes(1);
    expect(await readFile(join(f.stateDir, 'current', 'stack-proxy.mjs'))).toEqual(f.bytesV1);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('resumes restart when an interrupted journal only sees a stale ready marker', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    const abortedRestart = vi.fn(async (signal?: AbortSignal) => {
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(new Error('stop now')), 10);
      });
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy: abortedRestart,
        sleep: async () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    // The previous proxy reconnects and rewrites its old marker; it must not prove the
    // candidate was restarted.
    await writeFile(f.readyFile, structuredMarker(f.v1.version, 'gen-v1'));

    const recoveryRestart = vi.fn(async () => {
      await writeFile(f.readyFile, structuredMarker(f.v2.version, 'gen-v2'));
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => {
          throw new Error('must complete recovery before reading parameter');
        },
        downloadBytes: async () => {
          throw new Error('must not download during recovery');
        },
        checkSyntax: async () => {},
        restartProxy: recoveryRestart,
        sleep: async () => {},
      })
    ).resolves.toEqual({
      status: 'updated',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledTimes(1);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v2.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
  });

  it('aborts from awaits inside baked, skipped_failed, and baked-journal branches', async () => {
    {
      // Baked branch with no current symlink: abort while reading the symlink target.
      const root = await makeTempDir();
      const stateDir = join(root, 'state');
      const readyFile = join(root, 'ready');
      const controller = new AbortController();
      fsFault.beforeReadlink = path => {
        if (path.endsWith('/current')) controller.abort(new Error('stop now'));
      };
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir,
          readyFile,
          keys,
          readReleaseParameter: async () => 'baked',
          downloadBytes: async () => Buffer.from('console.log("v1");\n'),
          checkSyntax: async () => {},
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(restartProxy).not.toHaveBeenCalled();
      expect(existsSync(join(stateDir, 'pending-activation.json'))).toBe(false);
    }
    {
      // Baked branch with a current release: abort while reading its ready marker.
      const f = await setupUpdater();
      const controller = new AbortController();
      fsFault.beforeRead = path => {
        if (path === f.readyFile) controller.abort(new Error('stop now'));
      };
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async () => 'baked',
          downloadBytes: async () => f.bytesV1,
          checkSyntax: async () => {},
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
      expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    }
    {
      // Baked branch: abort during the journal write leaves a prepared journal that does not
      // trigger a rollback restart on the next poll.
      const f = await setupUpdater();
      const controller = new AbortController();
      const pendingPath = join(f.stateDir, 'pending-activation.json');
      fsFault.beforeRename = (_from, to) => {
        if (to === pendingPath) controller.abort(new Error('stop now'));
      };
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async () => 'baked',
          downloadBytes: async () => f.bytesV1,
          checkSyntax: async () => {},
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
      expect(JSON.parse(await readFile(pendingPath, 'utf8'))).toMatchObject({
        kind: 'baked',
        phase: 'prepared',
      });
      fsFault.beforeRename = undefined;

      const recoveryRestart = vi.fn(async () => {
        await writeFile(f.readyFile, '{"ok":true}');
      });
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async () => 'baked',
          downloadBytes: async () => f.bytesV1,
          checkSyntax: async () => {},
          restartProxy: recoveryRestart,
          sleep: async () => {},
        })
      ).resolves.toEqual({ status: 'reverted_to_baked' });
      expect(recoveryRestart).toHaveBeenCalledOnce();
      expect(existsSync(join(f.stateDir, 'current'))).toBe(false);
      expect(existsSync(pendingPath)).toBe(false);
    }
    {
      // skipped_failed branch: abort while reading the failed marker must not report success.
      const f = await setupUpdater();
      const failedPath = join(f.stateDir, 'failed-sha256');
      await writeFile(failedPath, `${f.v2.sha256}\n`);
      const controller = new AbortController();
      fsFault.beforeRead = path => {
        if (path === failedPath) controller.abort(new Error('stop now'));
      };
      const downloadBytes = vi.fn(async () => f.bytesV2);
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async () => JSON.stringify(f.v2),
          downloadBytes,
          checkSyntax: async () => {},
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(downloadBytes).not.toHaveBeenCalled();
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    }
  });

  it('aborts during parameter read or download without mutating live state', async () => {
    {
      const f = await setupUpdater();
      const controller = new AbortController();
      const readReleaseParameter = vi.fn(async (signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal);
        controller.abort(new Error('stop now'));
        return JSON.stringify(f.v2);
      });
      const downloadBytes = vi.fn(async () => f.bytesV2);
      const checkSyntax = vi.fn(async () => {});
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter,
          downloadBytes,
          checkSyntax,
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(readReleaseParameter).toHaveBeenCalledTimes(1);
      expect(downloadBytes).not.toHaveBeenCalled();
      expect(checkSyntax).not.toHaveBeenCalled();
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
      expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
      expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
    }
    {
      const f = await setupUpdater();
      const controller = new AbortController();
      const downloadBytes = vi.fn(async (_url: string, signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal);
        controller.abort(new Error('stop now'));
        return f.bytesV2;
      });
      const checkSyntax = vi.fn(async () => {});
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async () => JSON.stringify(f.v2),
          downloadBytes,
          checkSyntax,
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(downloadBytes).toHaveBeenCalledTimes(1);
      expect(checkSyntax).not.toHaveBeenCalled();
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
      expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
      expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
      expect(await readdir(join(f.stateDir, 'releases'))).toEqual([f.v1.sha256]);
    }
  });

  it('does not return baked or up_to_date success after abort during parameter read', async () => {
    for (const mode of ['baked', 'up_to_date', 'skipped_failed'] as const) {
      const f = await setupUpdater();
      if (mode === 'skipped_failed') {
        await writeFile(join(f.stateDir, 'failed-sha256'), `${f.v2.sha256}\n`);
      }
      const controller = new AbortController();
      const raw = mode === 'baked' ? 'baked' : JSON.stringify(mode === 'up_to_date' ? f.v1 : f.v2);
      const downloadBytes = vi.fn(async () => f.bytesV2);
      const restartProxy = vi.fn(async () => {});
      await expect(
        runProxyUpdate({
          stateDir: f.stateDir,
          readyFile: f.readyFile,
          keys,
          readReleaseParameter: async (signal?: AbortSignal) => {
            expect(signal).toBe(controller.signal);
            controller.abort(new Error('stop now'));
            return raw;
          },
          downloadBytes,
          checkSyntax: async () => {},
          restartProxy,
          sleep: async () => {},
          signal: controller.signal,
        })
      ).rejects.toThrow('stop now');
      expect(downloadBytes).not.toHaveBeenCalled();
      expect(restartProxy).not.toHaveBeenCalled();
      expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
      expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    }
  });

  it('aborts during up_to_date live digest read without downloading or repairing', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    let abortedDuringRead = false;
    fsFault.beforeRead = path => {
      if (path.endsWith('/current/stack-proxy.mjs')) {
        abortedDuringRead = true;
        controller.abort(new Error('stop now'));
      }
    };
    const downloadBytes = vi.fn(async () => f.bytesV1);
    const checkSyntax = vi.fn(async () => {});
    const restartProxy = vi.fn(async () => {});
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v1),
        downloadBytes,
        checkSyntax,
        restartProxy,
        sleep: async () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');
    expect(abortedDuringRead).toBe(true);
    expect(downloadBytes).not.toHaveBeenCalled();
    expect(checkSyntax).not.toHaveBeenCalled();
    expect(restartProxy).not.toHaveBeenCalled();
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
    expect(existsSync(join(f.stateDir, 'failed-sha256'))).toBe(false);
    expect(await readdir(join(f.stateDir, 'releases'))).toEqual([f.v1.sha256]);
  });

  it('rolls back an interrupted activation when the resumed readiness wait fails', async () => {
    const f = await setupUpdater();
    const controller = new AbortController();
    const restartProxy = vi.fn(async (signal?: AbortSignal) => {
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(new Error('stop now')), 10);
      });
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy,
        sleep: async () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('stop now');

    let recoveryCalls = 0;
    const recoveryRestart = vi.fn(async () => {
      recoveryCalls += 1;
      if (recoveryCalls === 1) throw new Error('candidate still failing');
      await writeFile(f.readyFile, '{"ok":true}');
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy: recoveryRestart,
        sleep: async () => {},
      })
    ).resolves.toEqual({
      status: 'rolled_back',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(recoveryRestart).toHaveBeenCalledTimes(2);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect((await readFile(join(f.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(f.v2.sha256);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
  });

  it('rolls back with failed-sha256 when candidate restart times out without abort', async () => {
    const f = await setupUpdater();
    let calls = 0;
    const restartProxy = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new CommandTimeoutError('systemctl', 100);
      await writeFile(f.readyFile, '{"ok":true}');
    });
    const result = await runProxyUpdate({
      stateDir: f.stateDir,
      readyFile: f.readyFile,
      keys,
      readReleaseParameter: async () => JSON.stringify(f.v2),
      downloadBytes: async () => f.bytesV2,
      checkSyntax: async () => {},
      restartProxy,
      sleep: async () => {},
    });
    expect(result).toEqual({
      status: 'rolled_back',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect((await readFile(join(f.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(f.v2.sha256);
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
  });

  it('retains the rolling_back journal when rollback restart also times out and recovers next poll', async () => {
    const f = await setupUpdater();
    let calls = 0;
    const restartProxy = vi.fn(async () => {
      calls += 1;
      if (calls >= 1) throw new CommandTimeoutError('systemctl', 100);
      await writeFile(f.readyFile, '{"ok":true}');
    });
    await expect(
      runProxyUpdate({
        stateDir: f.stateDir,
        readyFile: f.readyFile,
        keys,
        readReleaseParameter: async () => JSON.stringify(f.v2),
        downloadBytes: async () => f.bytesV2,
        checkSyntax: async () => {},
        restartProxy,
        sleep: async () => {},
      })
    ).rejects.toBeInstanceOf(CommandTimeoutError);
    expect(restartProxy).toHaveBeenCalledTimes(2);
    expect(await readlink(join(f.stateDir, 'current'))).toBe(`releases/${f.v1.sha256}`);
    expect((await readFile(join(f.stateDir, 'failed-sha256'), 'utf8')).trim()).toBe(f.v2.sha256);
    const pending = JSON.parse(
      await readFile(join(f.stateDir, 'pending-activation.json'), 'utf8')
    ) as { phase?: string; sha256: string };
    expect(pending.phase).toBe('rolling_back');
    expect(pending.sha256).toBe(f.v2.sha256);

    const recovered = await runProxyUpdate({
      stateDir: f.stateDir,
      readyFile: f.readyFile,
      keys,
      readReleaseParameter: async () => {
        throw new Error('must complete recovery before reading parameter');
      },
      downloadBytes: async () => {
        throw new Error('must not download during recovery');
      },
      checkSyntax: async () => {},
      restartProxy: async () => {
        await writeFile(f.readyFile, '{"ok":true}');
      },
      sleep: async () => {},
    });
    expect(recovered).toEqual({
      status: 'rolled_back',
      version: '2026.12.08-202',
      sha256: f.v2.sha256,
    });
    expect(existsSync(join(f.stateDir, 'pending-activation.json'))).toBe(false);
  });

  it('rejects pre-aborted signals and invalid timeouts before spawning subprocesses', async () => {
    const stubDir = await makeTempDir();
    const syntaxScript = join(stubDir, 'syntax.mjs');
    await writeFile(syntaxScript, 'console.log("ok");\n', 'utf8');
    const syntaxMarker = join(stubDir, 'syntax.spawned');
    const syntaxStub = await writeStub(
      stubDir,
      'node',
      `#!/bin/sh\ntouch "${syntaxMarker}"\nexit 0\n`
    );
    const systemdMarker = join(stubDir, 'systemctl.spawned');
    const systemctlStub = `#!/bin/sh\ntouch "${systemdMarker}"\nexit 0\n`;

    await withPathStubs({ systemctl: systemctlStub }, async () => {
      const controller = new AbortController();
      controller.abort(new Error('stop now'));
      await expect(
        checkProxySyntax(syntaxScript, { command: syntaxStub, signal: controller.signal })
      ).rejects.toThrow('stop now');
      await expect(restartProxyService({ signal: controller.signal })).rejects.toThrow('stop now');
      for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          checkProxySyntax(syntaxScript, { command: syntaxStub, timeoutMs })
        ).rejects.toThrow('positive finite number');
        await expect(restartProxyService({ timeoutMs })).rejects.toThrow('positive finite number');
      }
      expect(existsSync(syntaxMarker)).toBe(false);
      expect(existsSync(systemdMarker)).toBe(false);

      await expect(
        checkProxySyntax(syntaxScript, { command: syntaxStub, timeoutMs: 1_000 })
      ).resolves.toBeUndefined();
      expect(existsSync(syntaxMarker)).toBe(true);
    });
  });

  it('handles seeded updater command fault orderings deterministically', async () => {
    type FaultKind =
      | 'syntax-timeout'
      | 'syntax-abort'
      | 'restart-timeout'
      | 'restart-abort'
      | 'pre-aborted';
    const seed = 0x5eed2027;
    const faults: FaultKind[] = [
      'syntax-timeout',
      'syntax-abort',
      'restart-timeout',
      'restart-abort',
      'pre-aborted',
    ];
    let state = seed;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let i = faults.length - 1; i > 0; i -= 1) {
      const j = next() % (i + 1);
      const left = faults[i]!;
      const right = faults[j]!;
      faults[i] = right;
      faults[j] = left;
    }
    const stubDir = await makeTempDir();
    const syntaxStub = await writeStub(stubDir, 'node', '#!/bin/sh\nsleep 60\n');

    for (const fault of faults) {
      const f = await setupUpdater();
      if (fault === 'pre-aborted') {
        const controller = new AbortController();
        controller.abort(new Error('stop now'));
        const readReleaseParameter = vi.fn(async () => JSON.stringify(f.v2));
        const downloadBytes = vi.fn(async () => f.bytesV2);
        const checkSyntax = vi.fn(async () => {});
        const restartProxy = vi.fn(async () => {});
        await expect(
          runProxyUpdate({
            stateDir: f.stateDir,
            readyFile: f.readyFile,
            keys,
            readReleaseParameter,
            downloadBytes,
            checkSyntax,
            restartProxy,
            signal: controller.signal,
          })
        ).rejects.toThrow('stop now');
        expect(readReleaseParameter).not.toHaveBeenCalled();
        expect(downloadBytes).not.toHaveBeenCalled();
        expect(checkSyntax).not.toHaveBeenCalled();
        expect(restartProxy).not.toHaveBeenCalled();
      } else if (fault === 'syntax-timeout') {
        await expect(
          runProxyUpdate({
            stateDir: f.stateDir,
            readyFile: f.readyFile,
            keys,
            readReleaseParameter: async () => JSON.stringify(f.v2),
            downloadBytes: async () => f.bytesV2,
            checkSyntax: filePath =>
              checkProxySyntax(filePath, { command: syntaxStub, timeoutMs: 100 }),
            restartProxy: async () => {},
            sleep: async () => {},
          })
        ).rejects.toBeInstanceOf(CommandTimeoutError);
      } else if (fault === 'syntax-abort') {
        const controller = new AbortController();
        const checkSyntax = async (filePath: string, signal?: AbortSignal) => {
          controller.abort(new Error('stop now'));
          expect(signal).toBe(controller.signal);
          await checkProxySyntax(filePath, {
            command: syntaxStub,
            ...(signal ? { signal } : {}),
          });
        };
        await expect(
          runProxyUpdate({
            stateDir: f.stateDir,
            readyFile: f.readyFile,
            keys,
            readReleaseParameter: async () => JSON.stringify(f.v2),
            downloadBytes: async () => f.bytesV2,
            checkSyntax,
            restartProxy: async () => {},
            sleep: async () => {},
            signal: controller.signal,
          })
        ).rejects.toThrow('stop now');
      } else if (fault === 'restart-timeout') {
        await expect(
          runProxyUpdate({
            stateDir: f.stateDir,
            readyFile: f.readyFile,
            keys,
            readReleaseParameter: async () => JSON.stringify(f.v2),
            downloadBytes: async () => f.bytesV2,
            checkSyntax: async () => {},
            restartProxy: async () => {
              throw new CommandTimeoutError('systemctl', 100);
            },
            sleep: async () => {},
          })
        ).rejects.toBeInstanceOf(CommandTimeoutError);
      } else {
        const controller = new AbortController();
        await expect(
          runProxyUpdate({
            stateDir: f.stateDir,
            readyFile: f.readyFile,
            keys,
            readReleaseParameter: async () => JSON.stringify(f.v2),
            downloadBytes: async () => f.bytesV2,
            checkSyntax: async () => {},
            restartProxy: async (signal?: AbortSignal) => {
              await new Promise<void>((_, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
                setTimeout(() => controller.abort(new Error('stop now')), 10);
              });
            },
            sleep: async () => {},
            signal: controller.signal,
          })
        ).rejects.toThrow('stop now');
      }
    }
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
