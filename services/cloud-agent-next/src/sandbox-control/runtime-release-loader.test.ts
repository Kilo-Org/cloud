import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { fixtureRuntime } from '../../test/runtime-installer/fixtures.js';
import {
  invalidateRuntimeReleaseCache,
  loadRuntimeRelease,
  RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES,
  RUNTIME_DESCRIPTOR_CACHE_TTL_MS,
  RuntimeReleaseStorageError,
  type RuntimeArtifactReader,
} from './runtime-release-loader.js';
import { downloadedStartup, RUNTIME_RELEASE_FAULT_ENV } from './downloaded-startup.js';
import { RUNTIME_DESCRIPTOR_MAX_BYTES, serializeRuntimeRelease } from './runtime-release.js';
import { runtimeArtifactObjectKey, runtimeArtifactReleaseKey } from './runtime-artifact-keys.js';

async function fixture() {
  invalidateRuntimeReleaseCache();
  const packaged = await fixtureRuntime();
  const bytes = serializeRuntimeRelease(packaged.descriptor);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const reads: string[] = [];
  const heads: string[] = [];
  const reader: RuntimeArtifactReader = {
    async get(key) {
      reads.push(key);
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async head(key) {
      heads.push(key);
      const artifact = packaged.descriptor.artifacts.find(
        item => runtimeArtifactObjectKey(item.sha256) === key
      );
      return artifact ? { size: artifact.transferBytes } : null;
    },
  };
  return { packaged, bytes, hash, reader, reads, heads };
}

describe('private descriptor references', () => {
  it('verifies descriptor bytes from R2 before checking payload metadata', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
    expect(f.heads).toEqual(
      f.packaged.descriptor.artifacts.map(item => runtimeArtifactObjectKey(item.sha256))
    );
  });

  it('renders the full installer descriptor when the configured value is only its hash', async () => {
    const f = await fixture();
    const command = await downloadedStartup({
      env: {
        WORKER_URL: 'https://worker.test',
        NEXTAUTH_SECRET: 'test-secret',
        RUNTIME_RELEASE_BUCKET: f.reader as R2Bucket,
      },
      descriptor: f.hash,
      sandboxId: 'sbx_fixture',
      allocationId: crypto.randomUUID(),
      deadlineAt: Date.now() + 300000,
    });
    // Check only booleans so failed assertions cannot print the short-lived grant.
    expect(command.argv.some(value => value.includes(f.packaged.descriptor.cliExecutable))).toBe(
      true
    );
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
  });

  it('holds release reads failing until the development fault window ends', async () => {
    const f = await fixture();
    const env = {
      ENVIRONMENT: 'development',
      WORKER_URL: 'https://worker.test',
      NEXTAUTH_SECRET: 'test-secret',
      RUNTIME_RELEASE_BUCKET: f.reader as R2Bucket,
      [RUNTIME_RELEASE_FAULT_ENV]: String(Date.now() + 60_000),
    };
    const input = {
      env,
      descriptor: f.hash,
      sandboxId: 'sbx_fixture',
      allocationId: crypto.randomUUID(),
      deadlineAt: Date.now() + 300_000,
    };
    await expect(downloadedStartup(input)).rejects.toThrow(RuntimeReleaseStorageError);
    expect(f.reads).toEqual([]);

    await expect(
      downloadedStartup({ ...input, env: { ...env, [RUNTIME_RELEASE_FAULT_ENV]: '0' } })
    ).resolves.toMatchObject({ user: 'root' });
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);

    // Any environment other than development ignores the fault window.
    await expect(
      downloadedStartup({ ...input, env: { ...env, ENVIRONMENT: 'staging' } })
    ).resolves.toMatchObject({ user: 'root' });
    // The successful launch populated the descriptor cache.
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
  });

  it('rejects a missing or substituted descriptor before payload reads', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease('c'.repeat(64), f.reader)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    expect(f.heads).toEqual([]);
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          return null;
        },
      })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
  });

  it('bounds and cancels an oversized stream even when its reported size is small', async () => {
    const f = await fixture();
    let cancelled = false;
    const reader: RuntimeArtifactReader = {
      ...f.reader,
      async get() {
        return {
          size: 1,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(RUNTIME_DESCRIPTOR_MAX_BYTES + 1));
            },
            cancel() {
              cancelled = true;
            },
          }),
        };
      },
    };
    await expect(loadRuntimeRelease(f.hash, reader)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    expect(cancelled).toBe(true);
    expect(f.heads).toEqual([]);
  });

  it('accepts an inline descriptor without a release read', async () => {
    const f = await fixture();
    await expect(
      loadRuntimeRelease(new TextDecoder().decode(f.bytes), { head: key => f.reader.head(key) })
    ).resolves.toEqual(f.packaged.descriptor);
    expect(f.reads).toEqual([]);
  });

  it('names the preflight step of a transient storage error and keeps its message', async () => {
    const f = await fixture();
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          throw new Error('get: storage unavailable');
        },
      })
    ).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_read',
      message: 'get: storage unavailable',
    });
    await expect(
      loadRuntimeRelease(new TextDecoder().decode(f.bytes), {
        ...f.reader,
        async head() {
          throw new Error('head: storage unavailable');
        },
      })
    ).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_artifact_head',
      message: 'head: storage unavailable',
    });
  });

  it('keeps the step but not the text of a non-Error storage rejection', async () => {
    const f = await fixture();
    const raw = { code: 10001, detail: 'raw-storage-rejection' };
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          throw raw;
        },
      })
    ).rejects.toMatchObject({ step: 'runtime_release_read', message: 'unknown' });
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          return {
            size: 1,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(raw);
              },
            }),
          };
        },
      })
    ).rejects.toMatchObject({ step: 'runtime_release_read', message: 'unknown' });
    await expect(
      loadRuntimeRelease(new TextDecoder().decode(f.bytes), {
        ...f.reader,
        async head() {
          throw raw;
        },
      })
    ).rejects.toMatchObject({
      step: 'runtime_release_artifact_head',
      message: 'unknown',
    });
  });

  it('keeps a missing or substituted artifact a permanent configuration error', async () => {
    const f = await fixture();
    await expect(
      loadRuntimeRelease(new TextDecoder().decode(f.bytes), {
        ...f.reader,
        async head() {
          return null;
        },
      })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
  });

  it('retries only a positively identified transient storage error', async () => {
    const f = await fixture();
    const transientMessage = 'We encountered an internal error. Please try again. (10001)';
    const deniedMessage = 'Access Denied (10003)';
    const unclassifiedMessage = 'storage unavailable';

    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          throw new Error(`get: ${transientMessage}`);
        },
      })
    ).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_read',
      transient: true,
    });
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async head() {
          throw new Error(`head: ${transientMessage}`);
        },
      })
    ).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_artifact_head',
      transient: true,
    });
    // The message keeps the storage cause for the create-failure diagnostic.
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          throw new Error(`get: ${transientMessage}`);
        },
      })
    ).rejects.toThrow(`get: ${transientMessage}`);

    // A permission denial and an unclassified error do not clear by retrying.
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async get() {
          throw new Error(`get: ${deniedMessage}`);
        },
      })
    ).rejects.toMatchObject({ name: 'RuntimeReleaseStorageError', transient: false });
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async head() {
          throw new Error(`head: ${unclassifiedMessage}`);
        },
      })
    ).rejects.toMatchObject({ name: 'RuntimeReleaseStorageError', transient: false });
    // Only the trailing code is the R2 code: incidental digits do not qualify.
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async head() {
          throw new Error('head: object 10001-marker failed (10003)');
        },
      })
    ).rejects.toMatchObject({ name: 'RuntimeReleaseStorageError', transient: false });
    await expect(
      loadRuntimeRelease(f.hash, {
        ...f.reader,
        async head() {
          throw new Error('head: tried 10001 times');
        },
      })
    ).rejects.toMatchObject({ name: 'RuntimeReleaseStorageError', transient: false });
  });

  it('reuses a cached descriptor across content-addressed launches', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
    expect(f.heads).toHaveLength(f.packaged.descriptor.artifacts.length * 2);
  });

  it('requires reader.get on a cache hit and does not cache inline descriptors', async () => {
    const f = await fixture();
    await loadRuntimeRelease(f.hash, f.reader);
    await expect(
      loadRuntimeRelease(f.hash, { head: key => f.reader.head(key) })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);

    const inline = new TextDecoder().decode(f.bytes);
    await loadRuntimeRelease(inline, f.reader);
    await loadRuntimeRelease(inline, f.reader);
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
  });

  it('expires cached descriptors after the TTL', async () => {
    const f = await fixture();
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      await loadRuntimeRelease(f.hash, f.reader);
      now.mockReturnValue(1_000 + RUNTIME_DESCRIPTOR_CACHE_TTL_MS - 1);
      await loadRuntimeRelease(f.hash, f.reader);
      expect(f.reads).toHaveLength(1);
      now.mockReturnValue(1_000 + RUNTIME_DESCRIPTOR_CACHE_TTL_MS);
      await loadRuntimeRelease(f.hash, f.reader);
      expect(f.reads).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the least recently used descriptor at the entry bound', async () => {
    const f = await fixture();
    const entries = Array.from({ length: RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES + 1 }, (_, index) => {
      const bytes = serializeRuntimeRelease({
        ...f.packaged.descriptor,
        protocol: `protocol-${index}`,
      });
      const hash = createHash('sha256').update(bytes).digest('hex');
      return { bytes, hash };
    });
    const byKey = new Map(
      entries.map(entry => [runtimeArtifactReleaseKey(entry.hash), entry.bytes] as const)
    );
    let gets = 0;
    const reader: RuntimeArtifactReader = {
      head: key => f.reader.head(key),
      async get(key) {
        gets += 1;
        const bytes = byKey.get(key);
        if (!bytes) return null;
        return {
          size: bytes.byteLength,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
        };
      },
    };
    for (const entry of entries.slice(0, RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES)) {
      await loadRuntimeRelease(entry.hash, reader);
    }
    expect(gets).toBe(RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES);
    // Touch the oldest entry so the second-oldest becomes the LRU victim.
    await loadRuntimeRelease(entries[0].hash, reader);
    await loadRuntimeRelease(entries[RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES].hash, reader);
    expect(gets).toBe(RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES + 1);
    await loadRuntimeRelease(entries[1].hash, reader);
    expect(gets).toBe(RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES + 2);
    await loadRuntimeRelease(entries[0].hash, reader);
    expect(gets).toBe(RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES + 2);
  });

  it('invalidates cached descriptors and blocks in-flight repopulation', async () => {
    const f = await fixture();
    await loadRuntimeRelease(f.hash, f.reader);
    invalidateRuntimeReleaseCache();
    await loadRuntimeRelease(f.hash, f.reader);
    expect(f.reads).toHaveLength(2);
    invalidateRuntimeReleaseCache();

    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let gets = 0;
    const reader: RuntimeArtifactReader = {
      head: key => f.reader.head(key),
      async get(key) {
        gets += 1;
        if (gets === 1) {
          markStarted();
          await readGate;
        }
        return f.reader.get!(key);
      },
    };
    const pending = loadRuntimeRelease(f.hash, reader);
    await started;
    invalidateRuntimeReleaseCache();
    releaseRead();
    await pending;
    await loadRuntimeRelease(f.hash, reader);
    expect(gets).toBe(2);
  });

  it('does not cache failed descriptor reads', async () => {
    const f = await fixture();
    let gets = 0;
    const reader: RuntimeArtifactReader = {
      ...f.reader,
      async get(key) {
        gets += 1;
        if (gets === 1) throw new Error('storage unavailable');
        return f.reader.get!(key);
      },
    };
    await expect(loadRuntimeRelease(f.hash, reader)).rejects.toBeInstanceOf(
      RuntimeReleaseStorageError
    );
    await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
    expect(gets).toBe(2);
  });

  it('starts artifact HEAD checks concurrently', async () => {
    const f = await fixture();
    const observedAtFirstResume: number[] = [];
    let started = 0;
    const reader: RuntimeArtifactReader = {
      get: f.reader.get,
      async head(key) {
        const atStart = started;
        started += 1;
        await Promise.resolve();
        if (atStart === 0) observedAtFirstResume.push(started);
        return f.reader.head(key);
      },
    };
    await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
    expect(observedAtFirstResume).toEqual([f.packaged.descriptor.artifacts.length]);
  });
});
