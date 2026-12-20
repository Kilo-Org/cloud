import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalProxyReleasePayload,
  MAX_PROXY_RELEASE_BYTES,
  runProxyUpdate,
  verifyProxyReleaseSignature,
  type ProxyReleaseManifest,
} from './proxy-updater.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const keys = { 'prod-2026-01': publicKey };
const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-updater-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSignedManifest(
  bytes: Uint8Array,
  overrides: Partial<ProxyReleaseManifest> = {}
): ProxyReleaseManifest {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const unsigned = {
    format: 1 as const,
    version: '2026.12.08-1',
    url: `https://kilo-releases.s3.us-east-1.amazonaws.com/proxy/${sha256}/stack-proxy.mjs`,
    sha256,
    keyId: 'prod-2026-01',
    ...overrides,
  };
  const signature =
    overrides.signature ??
    sign(null, canonicalProxyReleasePayload(unsigned), privateKey).toString('base64');
  return { ...unsigned, signature };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Ed25519-signed SSM proxy updater', () => {
  it('verifies valid Ed25519 signatures and rejects tampered fields or unknown keys', () => {
    const bytes = Buffer.from('console.log("proxy v1");\n');
    const manifest = makeSignedManifest(bytes);
    expect(MAX_PROXY_RELEASE_BYTES).toBe(16 * 1024 * 1024);
    expect(canonicalProxyReleasePayload(manifest).toString('utf8')).toBe(
      `kilo-proxy-release-v1\n${manifest.version}\n${manifest.url}\n${manifest.sha256}\n${manifest.keyId}\n`
    );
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
