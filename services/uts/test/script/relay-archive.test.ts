import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readArchive } from '../../scripts/relay-archive';

const batch = {
  schemaVersion: 1,
  stream: 'uts:development:0',
  fromSeq: 1,
  toSeq: 1,
  events: [
    {
      specversion: '1.0',
      id: '00000000-0000-0000-0000-000000000000',
      source: 'kilo:uts:development',
      type: 'ai.kilo.uts.token.issued',
      time: '2026-01-01T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: {
        classUid: 6003,
        activityId: 1,
        outcome: 'success',
        actor: { kind: 'user', id: 'oauth/e2e' },
        attributes: {},
      },
    },
  ],
};

function writeBlob(root: string, bucket: string, blobId: string, value: unknown): void {
  const file = join(root, bucket, 'blobs', blobId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(JSON.stringify(value)));
}

function writeMetadata(
  root: string,
  name: string,
  rows: Array<{ key: string; blobId: string | null }>
): void {
  const dir = join(root, 'miniflare-R2BucketObject');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, name));
  try {
    db.exec(`
      CREATE TABLE _mf_objects (
        key TEXT PRIMARY KEY,
        blob_id TEXT
      );
      CREATE TABLE _mf_multipart_parts (
        upload_id TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        blob_id TEXT NOT NULL,
        object_key TEXT,
        PRIMARY KEY (upload_id, part_number)
      );
    `);
    const insertObject = db.prepare('INSERT INTO _mf_objects (key, blob_id) VALUES (?, ?)');
    for (const row of rows) insertObject.run(row.key, row.blobId);
  } finally {
    db.close();
  }
}

const dirs: string[] = [];

function makeRoot(): string {
  const work = mkdtempSync(join(tmpdir(), 'relay-archive-test-'));
  dirs.push(work);
  const root = join(work, 'v3', 'r2');
  mkdirSync(root, { recursive: true });
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const testEventId = (seq: number): string =>
  `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;

describe('readArchive', () => {
  it('reads stream objects from Miniflare R2 SQLite metadata and skips dead-letter objects', () => {
    const root = makeRoot();
    const archivedBlob = 'archive-blob-id';
    const deadLetterBlob = 'dead-letter-blob-id';
    const orphanBlob = 'orphan-blob-id';
    writeBlob(root, 'probe-bucket', archivedBlob, batch);
    writeBlob(root, 'probe-bucket', deadLetterBlob, batch);
    writeBlob(root, 'probe-bucket', orphanBlob, batch);
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/fixture.gz', blobId: archivedBlob },
      { key: 'dead-letter/uts:development:0/message.gz', blobId: deadLetterBlob },
    ]);
    // Miniflare also leaves a metadata database next to the object databases.
    const metadata = new DatabaseSync(join(root, 'miniflare-R2BucketObject', 'metadata.sqlite'));
    metadata.exec('CREATE TABLE _cf_ALARM (actor_id TEXT PRIMARY KEY)');
    metadata.close();

    const result = readArchive(root);

    expect(result.objects).toBe(1);
    expect(result.conflicts).toBe(0);
    expect(result.archived.get('uts:development:0')?.get(1)).toBe(batch.events[0]?.id);
  });

  it('reassembles a multipart R2 object from its part blobs', () => {
    const root = makeRoot();
    const gzipped = gzipSync(JSON.stringify(batch));
    const split = Math.floor(gzipped.length / 2);
    const first = 'first-part-blob-id';
    const second = 'second-part-blob-id';
    for (const [blobId, part] of [
      [first, gzipped.subarray(0, split)],
      [second, gzipped.subarray(split)],
    ] as const) {
      const file = join(root, 'probe-bucket', 'blobs', blobId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, part);
    }
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/multipart.gz', blobId: null },
    ]);
    const db = new DatabaseSync(join(root, 'miniflare-R2BucketObject', 'fixture-r2-object.sqlite'));
    const insertPart = db.prepare(
      'INSERT INTO _mf_multipart_parts (upload_id, part_number, blob_id, object_key) VALUES (?, ?, ?, ?)'
    );
    insertPart.run('upload-id', 2, second, 'streams/uts:development:0/batches/multipart.gz');
    insertPart.run('upload-id', 1, first, 'streams/uts:development:0/batches/multipart.gz');
    db.close();

    const result = readArchive(root);

    expect(result.objects).toBe(1);
    expect(result.conflicts).toBe(0);
    expect(result.archived.get('uts:development:0')?.get(1)).toBe(batch.events[0]?.id);
  });

  it('reads a strict legacy ArchivedBatchSchema envelope and counts its events', () => {
    const root = makeRoot();
    const envelope = {
      batch,
      prevHash: 'a'.repeat(64),
      hash: 'b'.repeat(64),
    };
    writeBlob(root, 'probe-bucket', 'legacy-blob-id', envelope);
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/legacy.gz', blobId: 'legacy-blob-id' },
    ]);

    const result = readArchive(root);

    expect(result.objects).toBe(1);
    expect(result.conflicts).toBe(0);
    expect(result.archived.get('uts:development:0')?.get(1)).toBe(batch.events[0]?.id);
  });

  it('rejects malformed legacy ArchivedBatchSchema envelopes', () => {
    const root = makeRoot();
    const valid = { batch, prevHash: 'a'.repeat(64), hash: 'b'.repeat(64) };
    const malformed = [
      { batch, prevHash: 'a'.repeat(64) },
      { batch, hash: 'b'.repeat(64) },
      { ...valid, hash: 'b'.repeat(63) },
      { ...valid, hash: 'g'.repeat(64) },
      { ...valid, prevHash: 'A'.repeat(64) },
      { ...valid, extra: true },
      { ...valid, batch: { ...batch, toSeq: 2 } },
    ];
    malformed.forEach((value, index) => {
      const blobId = `malformed-blob-${index}`;
      writeBlob(root, 'probe-bucket', blobId, value);
    });
    writeMetadata(
      root,
      'fixture-r2-object.sqlite',
      malformed.map((_, index) => ({
        key: `streams/uts:development:0/batches/malformed-${index}.gz`,
        blobId: `malformed-blob-${index}`,
      }))
    );

    const result = readArchive(root);

    expect(result.objects).toBe(0);
    expect(result.conflicts).toBe(0);
    expect(result.archived.size).toBe(0);
  });

  it('skips legacy envelopes whose inner batch is not on a uts stream', () => {
    const root = makeRoot();
    const envelope = {
      batch: { ...batch, stream: 'sts:production:0' },
      prevHash: 'a'.repeat(64),
      hash: 'b'.repeat(64),
    };
    writeBlob(root, 'probe-bucket', 'non-uts-blob-id', envelope);
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/sts:production:0/batches/non-uts.gz', blobId: 'non-uts-blob-id' },
    ]);

    const result = readArchive(root);

    expect(result.objects).toBe(0);
    expect(result.archived.size).toBe(0);
  });

  it('excludes direct non-uts batches while retaining valid uts batches', () => {
    const root = makeRoot();
    const utsBlobId = 'uts-blob-id';
    writeBlob(root, 'probe-bucket', utsBlobId, batch);
    writeBlob(root, 'probe-bucket', 'sts-blob-id', { ...batch, stream: 'sts:development:0' });
    writeBlob(root, 'probe-bucket', 'uts-other-blob-id', {
      ...batch,
      stream: 'uts-other:0',
    });
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/uts.gz', blobId: utsBlobId },
      { key: 'streams/sts:development:0/batches/sts.gz', blobId: 'sts-blob-id' },
      { key: 'streams/uts-other:0/batches/other.gz', blobId: 'uts-other-blob-id' },
    ]);

    const result = readArchive(root);

    expect(result.objects).toBe(1);
    expect(result.conflicts).toBe(0);
    expect([...result.archived.keys()]).toEqual(['uts:development:0']);
    expect(result.archived.get('sts:development:0')).toBeUndefined();
    expect(result.archived.get('uts-other:0')).toBeUndefined();
    expect(result.archived.get('uts:development:0')?.get(1)).toBe(batch.events[0]?.id);
  });

  it('maps multi-event batches to contiguous sequence offsets', () => {
    const root = makeRoot();
    const event = batch.events[0]!;
    const first = {
      ...batch,
      fromSeq: 5,
      toSeq: 7,
      events: [
        { ...event, id: testEventId(5) },
        { ...event, id: testEventId(6) },
        { ...event, id: testEventId(7) },
      ],
    };
    const second = {
      ...batch,
      fromSeq: 10,
      toSeq: 11,
      events: [
        { ...event, id: testEventId(10) },
        { ...event, id: testEventId(11) },
      ],
    };
    writeBlob(root, 'probe-bucket', 'first-blob-id', first);
    writeBlob(root, 'probe-bucket', 'second-blob-id', second);
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/first.gz', blobId: 'first-blob-id' },
      { key: 'streams/uts:development:0/batches/second.gz', blobId: 'second-blob-id' },
    ]);

    const result = readArchive(root);

    const seqs = result.archived.get('uts:development:0')!;
    expect(result.objects).toBe(2);
    expect(result.conflicts).toBe(0);
    expect([...seqs.keys()].sort((a, b) => a - b)).toEqual([5, 6, 7, 10, 11]);
    expect(seqs.get(5)).toBe(testEventId(5));
    expect(seqs.get(7)).toBe(testEventId(7));
    expect(seqs.get(10)).toBe(testEventId(10));
    expect(seqs.get(11)).toBe(testEventId(11));
  });

  it('counts overlapping sequences as conflicts and logs mismatched event ids', () => {
    const root = makeRoot();
    const event = batch.events[0]!;
    const first = {
      ...batch,
      fromSeq: 1,
      toSeq: 3,
      events: [
        { ...event, id: testEventId(1) },
        { ...event, id: testEventId(2) },
        { ...event, id: testEventId(3) },
      ],
    };
    const second = {
      ...batch,
      fromSeq: 2,
      toSeq: 4,
      events: [
        { ...event, id: testEventId(2) },
        { ...event, id: testEventId(23) },
        { ...event, id: testEventId(4) },
      ],
    };
    writeBlob(root, 'probe-bucket', 'first-blob-id', first);
    writeBlob(root, 'probe-bucket', 'second-blob-id', second);
    writeMetadata(root, 'fixture-r2-object.sqlite', [
      { key: 'streams/uts:development:0/batches/first.gz', blobId: 'first-blob-id' },
      { key: 'streams/uts:development:0/batches/second.gz', blobId: 'second-blob-id' },
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = readArchive(root);

      expect(result.objects).toBe(2);
      expect(result.conflicts).toBe(2);
      const seqs = result.archived.get('uts:development:0')!;
      expect(seqs.get(2)).toBe(testEventId(2));
      expect(seqs.get(3)).toBe(testEventId(23));
      expect(seqs.get(4)).toBe(testEventId(4));
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith('MISMATCH uts:development:0 seq 3');
    } finally {
      log.mockRestore();
    }
  });
});
