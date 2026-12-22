import { beforeEach } from 'vitest';

let bucket: R2Bucket | undefined;

// The first import below pulls in the test Worker module graph through the
// `cloudflare:test` virtual module. That cold transform can take longer than
// the suite's default hook budget when every shard starts at once, so give
// this hook its own allowance.
const RUNTIME_SETUP_TIMEOUT_MS = 120_000;

// Imported lazily: a top-level `cloudflare:test` import here loads the Worker
// before test files register their `vi.mock` factories.
beforeEach(async () => {
  const [{ env }, { runtimeArtifactObjectKey }, { FAKE_DOWNLOADED_RUNTIME_ENV }] =
    await Promise.all([
      import('cloudflare:test'),
      import('../../../src/sandbox-control/runtime-artifact-keys.js'),
      import('./fake-credentials.js'),
    ]);
  bucket ??= env.RUNTIME_RELEASE_BUCKET;
  if (!bucket) throw new Error('Missing test runtime R2 binding');
  Object.assign(env, FAKE_DOWNLOADED_RUNTIME_ENV, { RUNTIME_RELEASE_BUCKET: bucket });
  for (const hash of ['a'.repeat(64), 'b'.repeat(64)]) {
    await bucket.put(runtimeArtifactObjectKey(hash), new Uint8Array([1]));
  }
}, RUNTIME_SETUP_TIMEOUT_MS);
