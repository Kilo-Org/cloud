import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { fixtureRuntime } from '../../test/runtime-installer/fixtures.js';
import {
  invalidateRuntimeReleaseCache,
  loadRuntimeRelease,
  RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES,
  RUNTIME_DESCRIPTOR_CACHE_TTL_MS,
  RUNTIME_PREFLIGHT_TIMEOUT_MS,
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

  it('rejects a reported-oversized descriptor without waiting on stream cancellation', async () => {
    const f = await fixture();
    let cancels = 0;
    const reader: RuntimeArtifactReader = {
      ...f.reader,
      async get() {
        return {
          size: RUNTIME_DESCRIPTOR_MAX_BYTES + 1,
          body: new ReadableStream<Uint8Array>({
            cancel() {
              cancels += 1;
              return new Promise<void>(() => {});
            },
          }),
        };
      },
    };
    const outcome = await Promise.race([
      loadRuntimeRelease(f.hash, reader).then(
        () => 'resolved',
        error => error
      ),
      new Promise<'blocked'>(resolve => {
        setImmediate(() => resolve('blocked'));
      }),
    ]);
    expect(outcome).toMatchObject({ permanentReason: 'invalid_configuration' });
    expect(cancels).toBe(1);
    expect(f.reads).toEqual([]);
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

  it('reuses a cached descriptor across content-addressed launches without repeating HEAD checks', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
    expect(f.heads).toEqual(
      f.packaged.descriptor.artifacts.map(item => runtimeArtifactObjectKey(item.sha256))
    );
  });

  it('rejects an already-aborted caller before returning a cached descriptor', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    const abort = new AbortController();
    abort.abort();
    await expect(
      loadRuntimeRelease(f.hash, f.reader, { signal: abort.signal })
    ).rejects.toHaveProperty('name', 'AbortError');
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
  });

  it('rejects an expired preflight deadline before returning a cached descriptor', async () => {
    const f = await fixture();
    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
    const readsAfterWarmup = f.reads.length;
    const headsAfterWarmup = f.heads.length;
    const expired = Date.now() - 1;
    await expect(
      loadRuntimeRelease(f.hash, f.reader, { deadlineAt: expired })
    ).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_read',
      transient: true,
    });
    expect(f.reads).toHaveLength(readsAfterWarmup);
    expect(f.heads).toHaveLength(headsAfterWarmup);
  });

  it('cancels the descriptor reader when a read fails', async () => {
    const f = await fixture();
    let cancels = 0;
    const body = {
      getReader() {
        return {
          read: () => Promise.reject(new Error('stream read failed')),
          cancel: () => {
            cancels += 1;
            return Promise.resolve();
          },
          releaseLock: () => {},
        };
      },
    } as unknown as ReadableStream<Uint8Array>;
    const reader: RuntimeArtifactReader = {
      get: async () => ({ size: f.bytes.byteLength, body }),
      head: key => f.reader.head(key),
    };
    await expect(loadRuntimeRelease(f.hash, reader)).rejects.toMatchObject({
      name: 'RuntimeReleaseStorageError',
      step: 'runtime_release_read',
      message: 'stream read failed',
    });
    expect(cancels).toBe(1);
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
      expect(f.heads).toHaveLength(f.packaged.descriptor.artifacts.length);
      now.mockReturnValue(1_000 + RUNTIME_DESCRIPTOR_CACHE_TTL_MS);
      await loadRuntimeRelease(f.hash, f.reader);
      expect(f.reads).toHaveLength(2);
      expect(f.heads).toHaveLength(f.packaged.descriptor.artifacts.length * 2);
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

  it('coalesces concurrent cold loads for the same reader and release', async () => {
    const f = await fixture();
    let releaseRead!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const reader: RuntimeArtifactReader = {
      ...f.reader,
      async get(key) {
        markStarted();
        await gate;
        return f.reader.get!(key);
      },
    };
    const loads = Array.from({ length: 5 }, () => loadRuntimeRelease(f.hash, reader));
    await started;
    releaseRead();
    const results = await Promise.all(loads);
    expect(results).toEqual(Array.from({ length: 5 }, () => f.packaged.descriptor));
    expect(f.reads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
    expect(f.heads).toEqual(
      f.packaged.descriptor.artifacts.map(item => runtimeArtifactObjectKey(item.sha256))
    );
  });

  it('does not cache a release when artifact verification fails', async () => {
    const f = await fixture();
    let failHeads = true;
    const reader: RuntimeArtifactReader = {
      get: f.reader.get,
      async head(key) {
        if (failHeads) return null;
        return f.reader.head(key);
      },
    };
    await expect(loadRuntimeRelease(f.hash, reader)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    failHeads = false;
    await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
    expect(f.reads).toHaveLength(2);
    expect(f.heads).toHaveLength(f.packaged.descriptor.artifacts.length);
  });

  it('scopes cached and in-flight loads to each storage reader', async () => {
    const f = await fixture();
    await loadRuntimeRelease(f.hash, f.reader);
    const otherReads: string[] = [];
    const otherHeads: string[] = [];
    const other: RuntimeArtifactReader = {
      async get(key) {
        otherReads.push(key);
        return f.reader.get!(key);
      },
      async head(key) {
        otherHeads.push(key);
        return f.reader.head(key);
      },
    };
    await expect(loadRuntimeRelease(f.hash, other)).resolves.toEqual(f.packaged.descriptor);
    expect(otherReads).toEqual([runtimeArtifactReleaseKey(f.hash)]);
    expect(otherHeads).toEqual(
      f.packaged.descriptor.artifacts.map(item => runtimeArtifactObjectKey(item.sha256))
    );

    invalidateRuntimeReleaseCache();
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let readsA = 0;
    let readsB = 0;
    const slowReader = (count: () => void): RuntimeArtifactReader => ({
      async get(key) {
        count();
        await gate;
        return f.reader.get!(key);
      },
      head: key => f.reader.head(key),
    });
    const first = slowReader(() => {
      readsA += 1;
    });
    const second = slowReader(() => {
      readsB += 1;
    });
    const loads = [loadRuntimeRelease(f.hash, first), loadRuntimeRelease(f.hash, second)];
    expect(readsA).toBe(1);
    expect(readsB).toBe(1);
    releaseGate();
    await Promise.all(loads);
  });

  it('bounds in-flight loads and runs excess loads independently', async () => {
    const f = await fixture();
    const entries = Array.from({ length: RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES + 1 }, (_, index) => {
      const bytes = serializeRuntimeRelease({
        ...f.packaged.descriptor,
        protocol: `inflight-${index}`,
      });
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
    });
    const byKey = new Map(
      entries.map(entry => [runtimeArtifactReleaseKey(entry.hash), entry.bytes] as const)
    );
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const gets = new Map<string, number>();
    const reader: RuntimeArtifactReader = {
      head: key => f.reader.head(key),
      async get(key) {
        gets.set(key, (gets.get(key) ?? 0) + 1);
        await gate;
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
    const registered = entries
      .slice(0, RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES)
      .map(entry => loadRuntimeRelease(entry.hash, reader));
    const excessEntry = entries[RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES]!;
    const excess = loadRuntimeRelease(excessEntry.hash, reader);
    const excessAgain = loadRuntimeRelease(excessEntry.hash, reader);
    for (const entry of entries.slice(0, RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES)) {
      expect(gets.get(runtimeArtifactReleaseKey(entry.hash))).toBe(1);
    }
    expect(gets.get(runtimeArtifactReleaseKey(excessEntry.hash))).toBe(2);
    releaseGate();
    await Promise.all([...registered, excess, excessAgain]);
  });

  it('keeps overlapping generations isolated across invalidation', async () => {
    const f = await fixture();
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>(resolve => {
      releaseOld = resolve;
    });
    const newGate = new Promise<void>(resolve => {
      releaseNew = resolve;
    });
    let markOldStarted!: () => void;
    let markNewStarted!: () => void;
    const oldStarted = new Promise<void>(resolve => {
      markOldStarted = resolve;
    });
    const newStarted = new Promise<void>(resolve => {
      markNewStarted = resolve;
    });
    let gets = 0;
    const reader: RuntimeArtifactReader = {
      head: key => f.reader.head(key),
      async get(key) {
        gets += 1;
        const call = gets;
        if (call === 1) {
          markOldStarted();
          await oldGate;
        } else if (call === 2) {
          markNewStarted();
          await newGate;
        }
        return f.reader.get!(key);
      },
    };
    const oldLoad = loadRuntimeRelease(f.hash, reader);
    await oldStarted;
    invalidateRuntimeReleaseCache();
    const newLoad = loadRuntimeRelease(f.hash, reader);
    await newStarted;
    releaseOld();
    await expect(oldLoad).resolves.toEqual(f.packaged.descriptor);
    const coalesced = loadRuntimeRelease(f.hash, reader);
    expect(gets).toBe(2);
    releaseNew();
    await expect(newLoad).resolves.toEqual(f.packaged.descriptor);
    await expect(coalesced).resolves.toEqual(f.packaged.descriptor);
    const headsAfterNew = f.heads.length;
    await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
    expect(gets).toBe(2);
    expect(f.heads).toHaveLength(headsAfterNew);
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

const RESILIENCE_SEED = 0x5eed1234;
const RESILIENCE_TIMEOUT_MS = 17 + (RESILIENCE_SEED % 23);

describe('bounded runtime release preflight resilience', () => {
  it('bounds a stalled get with a transient read step and recovers on the same reader', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let stalled = true;
      let gets = 0;
      const reader: RuntimeArtifactReader = {
        async get(key) {
          gets += 1;
          if (stalled) return new Promise(() => {});
          return f.reader.get!(key);
        },
        head: key => f.reader.head(key),
      };
      const pending = loadRuntimeRelease(f.hash, reader);
      const failed = expect(pending).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RUNTIME_PREFLIGHT_TIMEOUT_MS);
      await failed;
      expect(gets).toBe(1);

      stalled = false;
      await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a partial descriptor stream even when cancellation never settles', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let stalled = true;
      let gets = 0;
      let cancels = 0;
      const reader: RuntimeArtifactReader = {
        async get(key) {
          gets += 1;
          if (!stalled) return f.reader.get!(key);
          return {
            size: f.bytes.byteLength,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(f.bytes.slice(0, 1 + (RESILIENCE_SEED % 16)));
              },
              cancel() {
                cancels += 1;
                return new Promise<void>(() => {});
              },
            }),
          };
        },
        head: key => f.reader.head(key),
      };
      const pending = loadRuntimeRelease(f.hash, reader);
      const failed = expect(pending).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RUNTIME_PREFLIGHT_TIMEOUT_MS);
      await failed;
      expect(gets).toBe(1);
      expect(cancels).toBeGreaterThan(0);

      stalled = false;
      await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a stalled artifact HEAD with the artifact step and recovers on the same reader', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let stalled = true;
      let headStarted!: () => void;
      const headReached = new Promise<void>(resolve => {
        headStarted = resolve;
      });
      const reader: RuntimeArtifactReader = {
        get: f.reader.get,
        async head(key) {
          headStarted();
          if (stalled) return new Promise(() => {});
          return f.reader.head(key);
        },
      };
      const pending = loadRuntimeRelease(f.hash, reader);
      const failed = expect(pending).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_artifact_head',
        transient: true,
      });
      // Let the descriptor read finish so the deadline lands in the HEAD step.
      await headReached;
      await vi.advanceTimersByTimeAsync(RUNTIME_PREFLIGHT_TIMEOUT_MS);
      await failed;

      stalled = false;
      await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a stalled inline descriptor artifact HEAD at the default deadline and recovers', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      const inline = new TextDecoder().decode(f.bytes);
      let stalled = true;
      let heads = 0;
      let markHeadStarted!: () => void;
      const headStarted = new Promise<void>(resolve => {
        markHeadStarted = resolve;
      });
      const reader: RuntimeArtifactReader = {
        get: f.reader.get,
        async head(key) {
          heads += 1;
          if (heads === 1) markHeadStarted();
          if (stalled) return new Promise(() => {});
          return f.reader.head(key);
        },
      };
      const pending = loadRuntimeRelease(inline, reader);
      const failed = expect(pending).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_artifact_head',
        transient: true,
      });
      await headStarted;
      // No explicit deadline: the finite default deadline bounds the inline preflight.
      expect(heads).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(RUNTIME_PREFLIGHT_TIMEOUT_MS);
      await failed;

      stalled = false;
      await expect(loadRuntimeRelease(inline, reader)).resolves.toEqual(f.packaged.descriptor);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts one waiter without cancelling a shared descriptor load another waiter needs', async () => {
    const f = await fixture();
    let cancels = 0;
    let gets = 0;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => {
      markReadStarted = resolve;
    });
    const reader: RuntimeArtifactReader = {
      async get() {
        gets += 1;
        markReadStarted();
        return {
          size: f.bytes.byteLength,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
            },
            cancel() {
              cancels += 1;
            },
          }),
        };
      },
      head: key => f.reader.head(key),
    };
    const abort = new AbortController();
    const reason = new Error('caller cancelled its preflight');
    const aborted = loadRuntimeRelease(f.hash, reader, { signal: abort.signal });
    const remaining = loadRuntimeRelease(f.hash, reader);
    const abortedFailed = expect(aborted).rejects.toBe(reason);
    await readStarted;
    abort.abort(reason);
    await abortedFailed;
    expect(gets).toBe(1);
    expect(cancels).toBe(0);

    streamController.enqueue(f.bytes);
    streamController.close();
    await expect(remaining).resolves.toEqual(f.packaged.descriptor);
    expect(gets).toBe(1);
    expect(cancels).toBe(0);
  });

  it('ignores a late descriptor body and does not cache it after timeout', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let resolveFirst!: (value: { size: number; body: ReadableStream<Uint8Array> }) => void;
      const first = new Promise<{ size: number; body: ReadableStream<Uint8Array> }>(resolve => {
        resolveFirst = resolve;
      });
      let gets = 0;
      let lateCancels = 0;
      const reader: RuntimeArtifactReader = {
        get(key) {
          gets += 1;
          if (gets === 1) return first;
          return f.reader.get!(key);
        },
        head: key => f.reader.head(key),
      };
      const pending = loadRuntimeRelease(f.hash, reader, {
        deadlineAt: Date.now() + RESILIENCE_TIMEOUT_MS,
      });
      const failed = expect(pending).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RESILIENCE_TIMEOUT_MS);
      await failed;

      resolveFirst({
        size: f.bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(f.bytes);
          },
          cancel() {
            lateCancels += 1;
          },
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(lateCancels).toBe(1);

      await expect(loadRuntimeRelease(f.hash, reader)).resolves.toEqual(f.packaged.descriptor);
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a resolved descriptor body when the last waiter aborts before the stream read starts', async () => {
    const f = await fixture();
    let resolveGet!: (value: { size: number; body: ReadableStream<Uint8Array> }) => void;
    const gate = new Promise<{ size: number; body: ReadableStream<Uint8Array> }>(resolve => {
      resolveGet = resolve;
    });
    let cancels = 0;
    const reader: RuntimeArtifactReader = {
      get: () => gate,
      head: key => f.reader.head(key),
    };
    const abort = new AbortController();
    const pending = loadRuntimeRelease(f.hash, reader, { signal: abort.signal });
    const failed = expect(pending).rejects.toHaveProperty('name', 'AbortError');
    resolveGet({
      size: f.bytes.byteLength,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(f.bytes);
        },
        cancel() {
          cancels += 1;
        },
      }),
    });
    // Abort synchronously after resolution so the shared entry is abandoned in the
    // microtasks between the get result and the descriptor stream read.
    abort.abort();
    await failed;
    await Promise.resolve();
    await Promise.resolve();
    expect(cancels).toBe(1);

    await expect(loadRuntimeRelease(f.hash, f.reader)).resolves.toEqual(f.packaged.descriptor);
  });

  it('keeps a replacement in-flight load after a late rejection of an abandoned load', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let rejectFirst!: (reason: unknown) => void;
      const first = new Promise<never>((_, reject) => {
        rejectFirst = reject;
      });
      let resolveSecond!: (value: { size: number; body: ReadableStream<Uint8Array> }) => void;
      const second = new Promise<{ size: number; body: ReadableStream<Uint8Array> }>(resolve => {
        resolveSecond = resolve;
      });
      let gets = 0;
      const reader: RuntimeArtifactReader = {
        get(key) {
          gets += 1;
          if (gets === 1) return first;
          if (gets === 2) return second;
          return f.reader.get!(key);
        },
        head: key => f.reader.head(key),
      };
      const firstLoad = loadRuntimeRelease(f.hash, reader, {
        deadlineAt: Date.now() + RESILIENCE_TIMEOUT_MS,
      });
      const firstFailed = expect(firstLoad).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RESILIENCE_TIMEOUT_MS);
      await firstFailed;
      expect(gets).toBe(1);

      const secondLoad = loadRuntimeRelease(f.hash, reader);
      const coalesced = loadRuntimeRelease(f.hash, reader);
      expect(gets).toBe(2);
      rejectFirst(new Error('late storage failure'));
      await vi.advanceTimersByTimeAsync(0);

      const third = loadRuntimeRelease(f.hash, reader);
      expect(gets).toBe(2);
      resolveSecond({
        size: f.bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(f.bytes);
            controller.close();
          },
        }),
      });
      await expect(Promise.all([secondLoad, coalesced, third])).resolves.toEqual(
        Array.from({ length: 3 }, () => f.packaged.descriptor)
      );
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a shared load alive for remaining waiters and aborts only after the last leaves', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let resolveGet!: (value: { size: number; body: ReadableStream<Uint8Array> }) => void;
      const gate = new Promise<{ size: number; body: ReadableStream<Uint8Array> }>(resolve => {
        resolveGet = resolve;
      });
      let gets = 0;
      let cancels = 0;
      let releaseSecond!: (value: { size: number; body: ReadableStream<Uint8Array> }) => void;
      const second = new Promise<{ size: number; body: ReadableStream<Uint8Array> }>(resolve => {
        releaseSecond = resolve;
      });
      const reader: RuntimeArtifactReader = {
        get() {
          gets += 1;
          if (gets === 1) return gate;
          return second;
        },
        head: key => f.reader.head(key),
      };
      const startedAt = Date.now();
      const early = loadRuntimeRelease(f.hash, reader, {
        deadlineAt: startedAt + RESILIENCE_TIMEOUT_MS,
      });
      const late = loadRuntimeRelease(f.hash, reader, {
        deadlineAt: startedAt + RESILIENCE_TIMEOUT_MS * 4,
      });
      const earlyFailed = expect(early).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RESILIENCE_TIMEOUT_MS);
      await earlyFailed;
      expect(gets).toBe(1);

      resolveGet({
        size: f.bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(f.bytes);
            controller.close();
          },
          cancel() {
            cancels += 1;
          },
        }),
      });
      await expect(late).resolves.toEqual(f.packaged.descriptor);
      expect(gets).toBe(1);
      expect(cancels).toBe(0);

      invalidateRuntimeReleaseCache();
      let stalledCancels = 0;
      const abandoned = loadRuntimeRelease(f.hash, reader, {
        deadlineAt: Date.now() + RESILIENCE_TIMEOUT_MS,
      });
      // The replacement read is delivered by `second`; leave it pending and abandon it.
      const abandonedFailed = expect(abandoned).rejects.toMatchObject({
        name: 'RuntimeReleaseStorageError',
        step: 'runtime_release_read',
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(RESILIENCE_TIMEOUT_MS);
      await abandonedFailed;
      expect(gets).toBe(2);
      // Late resolution of the abandoned second read is cancelled and cannot populate the cache.
      releaseSecond({
        size: f.bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(f.bytes);
          },
          cancel() {
            stalledCancels += 1;
          },
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stalledCancels).toBe(1);

      let freshGets = 0;
      const healthyReader: RuntimeArtifactReader = {
        async get(key) {
          freshGets += 1;
          return f.reader.get!(key);
        },
        head: key => f.reader.head(key),
      };
      await expect(loadRuntimeRelease(f.hash, healthyReader)).resolves.toEqual(
        f.packaged.descriptor
      );
      expect(freshGets).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a launch preflight before the loader deadline and recovers on the next launch', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      let stalled = true;
      let gets = 0;
      const reader: RuntimeArtifactReader = {
        async get(key) {
          gets += 1;
          if (stalled) return new Promise(() => {});
          return f.reader.get!(key);
        },
        head: key => f.reader.head(key),
      };
      const env = {
        WORKER_URL: 'https://worker.test',
        NEXTAUTH_SECRET: 'test-secret',
        RUNTIME_RELEASE_BUCKET: reader as R2Bucket,
      };
      const outerTimeoutMs = RESILIENCE_TIMEOUT_MS;
      const startedAt = Date.now();
      const abort = new AbortController();
      const outer = setTimeout(
        () => abort.abort(new Error('Runtime preflight timed out')),
        outerTimeoutMs
      );
      const first = downloadedStartup({
        env,
        descriptor: f.hash,
        sandboxId: 'sbx_resilience',
        allocationId: crypto.randomUUID(),
        deadlineAt: Date.now() + 300_000,
        signal: abort.signal,
      });
      const firstFailed = expect(first).rejects.toThrow('Runtime preflight timed out');
      await vi.advanceTimersByTimeAsync(outerTimeoutMs);
      clearTimeout(outer);
      await firstFailed;
      expect(gets).toBe(1);
      expect(Date.now() - startedAt).toBe(outerTimeoutMs);
      expect(Date.now() - startedAt).toBeLessThan(RUNTIME_PREFLIGHT_TIMEOUT_MS);

      stalled = false;
      const second = await downloadedStartup({
        env,
        descriptor: f.hash,
        sandboxId: 'sbx_resilience',
        allocationId: crypto.randomUUID(),
        deadlineAt: Date.now() + 300_000,
        signal: new AbortController().signal,
      });
      expect(second.user).toBe('root');
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
