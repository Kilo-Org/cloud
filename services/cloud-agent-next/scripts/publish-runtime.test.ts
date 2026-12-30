import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { fixtureRuntime } from '../test/runtime-installer/fixtures.js';
import {
  localDirectoryArtifactStore,
  main,
  publishRuntimeRelease,
  scanTar,
  sha256,
  writeTarEntries,
} from './publish-runtime.js';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
  type ArtifactObjectStore,
} from '../src/sandbox-control/runtime-artifact-keys.js';
import { serializeRuntimeRelease } from '../src/sandbox-control/runtime-release.js';

function memoryStore() {
  const objects = new Map<string, Uint8Array>();
  const store: ArtifactObjectStore = {
    async putIfAbsent(key, bytes) {
      if (objects.has(key)) return false;
      objects.set(key, bytes.slice());
      return true;
    },
    async getBytes(key) {
      return objects.get(key) ?? null;
    },
  };
  return { objects, store };
}

describe('runtime packaging and publication', () => {
  it('builds independent deterministic CLI and control payloads', async () => {
    const first = await fixtureRuntime('B', 'B');
    const again = await fixtureRuntime('B', 'B');
    const controlOnly = await fixtureRuntime('B', 'C');
    const cliOnly = await fixtureRuntime('A', 'B');
    expect(first.cli.sha256).toBe(again.cli.sha256);
    expect(first.control.sha256).toBe(again.control.sha256);
    expect(controlOnly.cli.sha256).toBe(first.cli.sha256);
    expect(controlOnly.control.sha256).not.toBe(first.control.sha256);
    expect(cliOnly.cli.sha256).not.toBe(first.cli.sha256);
    expect(cliOnly.control.sha256).toBe(first.control.sha256);
    for (const artifact of first.descriptor.artifacts) {
      const payload = first[artifact.role];
      const archive = scanTar(zstdDecompressSync(payload.bytes));
      expect(payload.sha256).toBe(sha256(payload.bytes));
      expect(archive.fileCount).toBe(artifact.fileCount);
      expect(archive.expandedBytes).toBe(artifact.expandedBytes);
    }
  });

  it('publishes complete payloads before the immutable descriptor and reuses identical bytes', async () => {
    const runtime = await fixtureRuntime();
    const { objects, store } = memoryStore();
    const first = await publishRuntimeRelease(store, runtime);
    const key = runtimeArtifactReleaseKey(sha256(serializeRuntimeRelease(runtime.descriptor)));
    expect([...objects.keys()]).toEqual([
      runtimeArtifactObjectKey(runtime.cli.sha256),
      runtimeArtifactObjectKey(runtime.control.sha256),
      key,
    ]);
    expect(first.descriptor.key).toBe(key);
    const retry = await publishRuntimeRelease(store, runtime);
    expect([retry.cli.created, retry.control.created, retry.descriptor.created]).toEqual([
      false,
      false,
      false,
    ]);
    expect(objects.size).toBe(3);
  });

  it('rejects a conflicting payload without publishing a descriptor', async () => {
    const runtime = await fixtureRuntime();
    const { objects, store } = memoryStore();
    objects.set(runtimeArtifactObjectKey(runtime.control.sha256), Buffer.from('corrupt'));
    await expect(publishRuntimeRelease(store, runtime)).rejects.toThrow('stored-byte verification');
    expect([...objects.keys()].some(key => key.includes('/releases/'))).toBe(false);
  });

  it('rejects a missing stored payload and mismatched descriptor bytes', async () => {
    const runtime = await fixtureRuntime();
    const missing: ArtifactObjectStore = {
      putIfAbsent: async () => true,
      getBytes: async () => null,
    };
    await expect(publishRuntimeRelease(missing, runtime)).rejects.toThrow(
      'stored-byte verification'
    );
    const { objects, store } = memoryStore();
    runtime.cli.bytes = Buffer.from('different');
    await expect(publishRuntimeRelease(store, runtime)).rejects.toThrow(
      'does not match its descriptor'
    );
    expect(objects.size).toBe(0);
  });

  it('creates local objects exclusively and refuses store-root escapes', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-publication-'));
    try {
      const runtime = await fixtureRuntime();
      const store = localDirectoryArtifactStore(directory);
      const result = await publishRuntimeRelease(store, runtime);
      expect(sha256(await fs.readFile(path.join(directory, result.cli.key)))).toBe(
        runtime.cli.sha256
      );
      await expect(
        store.putIfAbsent('../outside', Buffer.from('bad'), 'application/octet-stream')
      ).rejects.toThrow('escapes the store root');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

it('rejects a mismatched RUNTIME_SOURCE_SHA before publishing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-publish-mismatch-'));
  try {
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error('git failed: ' + result.stderr);
      return result.stdout.trim();
    };
    git('init', '-q');
    const runtimeFile = path.join(root, 'services/cloud-agent-next/wrapper/src/probe.ts');
    await fs.mkdir(path.dirname(runtimeFile), { recursive: true });
    await fs.writeFile(runtimeFile, 'export const value = 1;\n');
    git('add', '-A');
    git(
      '-c',
      'user.name=Runtime Test',
      '-c',
      'user.email=runtime@example.invalid',
      'commit',
      '-q',
      '-m',
      'runtime v1'
    );
    const olderRuntime = git('rev-parse', 'HEAD');
    await fs.writeFile(runtimeFile, 'export const value = 2;\n');
    git('add', '-A');
    git(
      '-c',
      'user.name=Runtime Test',
      '-c',
      'user.email=runtime@example.invalid',
      'commit',
      '-q',
      '-m',
      'runtime v2'
    );
    const source = git('rev-parse', 'HEAD');
    vi.stubEnv('RUNTIME_SOURCE_SHA', olderRuntime);
    await expect(main(['--source-sha', source, '--bucket', 'runtime-test'], root)).rejects.toThrow(
      'Runtime inputs differ'
    );
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reads byte-counted PAX records after non-ASCII metadata', () => {
  function record(key: string, value: string) {
    const tail = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(tail) + 1;
    while (Buffer.byteLength(String(length) + tail) !== length)
      length = Buffer.byteLength(String(length) + tail);
    return `${length}${tail}`;
  }
  const data = Buffer.from(record('comment', 'métadata') + record('path', 'package/renamed-kilo'));
  const extension = writeTarEntries([{ path: 'PaxHeaders/path', mode: 0o644, bytes: data }]);
  extension[156] = 120;
  extension.fill(32, 148, 156);
  let checksum = 0;
  for (const byte of extension.subarray(0, 512)) checksum += byte;
  extension.set(Buffer.from(checksum.toString(8).padStart(7, '0') + '\0'), 148);
  const file = writeTarEntries([{ path: 'fallback-name', mode: 0o755, bytes: Buffer.from('cli') }]);
  const archive = Buffer.concat([
    extension.subarray(0, 512 + Math.ceil(data.byteLength / 512) * 512),
    file,
  ]);
  expect(scanTar(archive).files.map(entry => entry.path)).toEqual(['package/renamed-kilo']);
});

it('rejects tar field overflow instead of truncating names or numbers', () => {
  expect(() =>
    writeTarEntries([{ path: 'a'.repeat(101), mode: 0o755, bytes: Buffer.from('x') }])
  ).toThrow('path');
  expect(() =>
    writeTarEntries([{ path: 'é'.repeat(51), mode: 0o755, bytes: Buffer.from('x') }])
  ).toThrow('path');
  expect(() =>
    writeTarEntries([{ path: 'file', mode: Number.MAX_SAFE_INTEGER, bytes: Buffer.from('x') }])
  ).toThrow('numeric');
});

describe('local runtime bundle publication flags', () => {
  it.each([
    [['--local', '--bundle', '/tmp/out'], '--bundle requires an explicit --sandbox-revision'],
    [
      ['--out', '/tmp/out', '--bundle', '/tmp/bundle', '--sandbox-revision', 'rev'],
      '--bundle is supported only with --local',
    ],
    [['--local', '--sandbox-revision', 'rev'], '--sandbox-revision requires --bundle'],
    [
      ['--out', '/tmp/out', '--state-root', '/tmp/state'],
      '--state-root is supported only with --local',
    ],
    [
      ['--local', '--bundle', '/tmp/bundle', '--sandbox-revision', '../client'],
      'sandbox revision must be a safe identifier',
    ],
  ])('rejects invalid options before building: %j', async (args, message) => {
    await expect(main(args)).rejects.toThrow(message);
  });
});
