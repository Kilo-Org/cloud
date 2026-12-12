import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fixtureRuntime } from '../../test/runtime-installer/fixtures.js';
import {
  loadRuntimeRelease,
  RuntimeReleaseStorageError,
  type RuntimeArtifactReader,
} from './runtime-release-loader.js';
import { downloadedStartup, RUNTIME_RELEASE_FAULT_ENV } from './downloaded-startup.js';
import { RUNTIME_DESCRIPTOR_MAX_BYTES, serializeRuntimeRelease } from './runtime-release.js';
import { runtimeArtifactObjectKey, runtimeArtifactReleaseKey } from './runtime-artifact-keys.js';

async function fixture() {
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
    expect(f.reads).toHaveLength(2);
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
});
