import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_READ_MAX_COMPRESSED_BYTES,
  ARCHIVE_READ_MAX_INFLATED_BYTES,
  ArchiveConflictError,
  archiveObjectKey,
  gzipJson,
  putImmutable,
  readArchivedObject,
  readArchivedObjectBounded,
  writeArchivedBatch,
} from '../src/relay/archive';
import { GENESIS_HASH, chainHash } from '../src/relay/chain';
import { auditBatch, env, readArchived, uniqueStream } from './helpers';

/** A bucket that refuses every write, like the live bucket under a lock rule. */
function lockedBucket(base: R2Bucket) {
  return {
    put: async () => {
      throw new Error('The object is locked');
    },
    head: (key: string) => base.head(key),
    get: (key: string) => base.get(key),
    list: (options?: R2ListOptions) => base.list(options),
  };
}

describe('readArchivedObjectBounded', () => {
  it('rejects a compressed body over the cap without reading it', async () => {
    const key = 'streams/bounded-test/compressed.json.gz';
    const body = new Uint8Array(ARCHIVE_READ_MAX_COMPRESSED_BYTES + 1);
    await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');

    expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, key)).toMatchObject({
      kind: 'corrupt',
      detail: 'compressed_size',
    });
  });

  it('rejects an object that inflates past the cap', async () => {
    const key = 'streams/bounded-test/inflated.json.gz';
    // Compresses to a few KB but inflates past the cap, like a corrupt or hostile object.
    const body = await gzipJson({ padding: 'x'.repeat(ARCHIVE_READ_MAX_INFLATED_BYTES) });
    expect(body.byteLength).toBeLessThan(ARCHIVE_READ_MAX_COMPRESSED_BYTES);
    await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');

    expect(await readArchivedObjectBounded(env.AUDIT_ARCHIVE, key)).toMatchObject({
      kind: 'corrupt',
      detail: 'inflated_size',
    });
  });
});

describe('writeArchivedBatch', () => {
  it('writes one gzip object and treats a locked key with the same hash as success', async () => {
    const stream = uniqueStream('archive-same');
    const batch = auditBatch(1, 2, stream);
    const object = {
      batch,
      prevHash: GENESIS_HASH,
      hash: await chainHash(GENESIS_HASH, batch),
    };

    expect(await writeArchivedBatch(env.AUDIT_ARCHIVE, object)).toBe('written');
    expect(await writeArchivedBatch(lockedBucket(env.AUDIT_ARCHIVE), object)).toBe('existing');
    expect(await readArchived(stream, 2)).toEqual(object);
  });

  it('fails when the locked key holds a different hash', async () => {
    const stream = uniqueStream('archive-conflict');
    const batch = auditBatch(1, 2, stream);
    const hash = await chainHash(GENESIS_HASH, batch);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, { batch, prevHash: GENESIS_HASH, hash });

    const different = { batch, prevHash: GENESIS_HASH, hash: 'f'.repeat(64) };
    await expect(writeArchivedBatch(lockedBucket(env.AUDIT_ARCHIVE), different)).rejects.toThrow(
      ArchiveConflictError
    );
    expect(await readArchived(stream, 2)).toEqual({ batch, prevHash: GENESIS_HASH, hash });
  });

  it('fails when the locked key holds an object that does not decode', async () => {
    const stream = uniqueStream('archive-corrupt');
    const batch = auditBatch(1, 2, stream);
    await env.AUDIT_ARCHIVE.put(archiveObjectKey(stream, 2), 'not a gzip frame');

    const object = { batch, prevHash: GENESIS_HASH, hash: await chainHash(GENESIS_HASH, batch) };
    await expect(writeArchivedBatch(lockedBucket(env.AUDIT_ARCHIVE), object)).rejects.toThrow(
      ArchiveConflictError
    );
    expect(await readArchivedObject(env.AUDIT_ARCHIVE, archiveObjectKey(stream, 2))).toMatchObject({
      kind: 'corrupt',
    });
  });
});

describe('putImmutable', () => {
  it('writes a free key and never replaces a taken one, even without a lock rule', async () => {
    const key = `${uniqueStream('immutable')}/object`;
    const original = new TextEncoder().encode('original');

    expect(await putImmutable(env.AUDIT_ARCHIVE, key, original, 'text/plain')).toBe('written');
    expect(
      await putImmutable(env.AUDIT_ARCHIVE, key, new TextEncoder().encode('rewrite'), 'text/plain')
    ).toBe('existing');
    const stored = await env.AUDIT_ARCHIVE.get(key);
    expect(await stored?.text()).toBe('original');
  });

  it('rejects a different batch at a taken key on a bucket with no lock rule', async () => {
    const stream = uniqueStream('archive-unlocked');
    const batch = auditBatch(1, 2, stream);
    const hash = await chainHash(GENESIS_HASH, batch);
    expect(
      await writeArchivedBatch(env.AUDIT_ARCHIVE, { batch, prevHash: GENESIS_HASH, hash })
    ).toBe('written');
    expect(
      await writeArchivedBatch(env.AUDIT_ARCHIVE, { batch, prevHash: GENESIS_HASH, hash })
    ).toBe('existing');

    const forged = auditBatch(1, 2, stream);
    const forgedHash = await chainHash(GENESIS_HASH, forged);
    await expect(
      writeArchivedBatch(env.AUDIT_ARCHIVE, {
        batch: forged,
        prevHash: GENESIS_HASH,
        hash: forgedHash,
      })
    ).rejects.toThrow(ArchiveConflictError);
    expect((await readArchived(stream, 2)).hash).toBe(hash);
  });
});
