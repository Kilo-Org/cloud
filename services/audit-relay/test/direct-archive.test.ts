import type { AuditBatch } from '@kilocode/sts-contracts';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeDirectBatchKey,
  directBatchKey,
  writeDirectBatch,
} from '../src/relay/direct-archive';
import { canonicalJson } from '../src/relay/canonical';
import { auditBatch, env, uniqueStream } from './helpers';

async function sha256OfUtf8(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

describe('writeDirectBatch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the key, digest, and stored gzip payload identical for multi-byte UTF-8', async () => {
    const stream = uniqueStream('direct-utf8');
    const base = auditBatch(1, 1, stream);
    const batch: AuditBatch = {
      ...base,
      events: base.events.map(event => ({
        ...event,
        data: {
          ...event.data,
          attributes: { ...event.data.attributes, note: 'café 你好 🚀' },
        },
      })),
    };
    const canonical = canonicalJson(batch);
    const digest = await sha256OfUtf8(canonical);
    const expectedKey = `streams/${stream}/batches/0000000000000001-0000000000000001-${digest}.gz`;

    const written = await writeDirectBatch(env.AUDIT_ARCHIVE, batch);
    expect(written).toEqual({ archive: 'written', key: expectedKey, digest });
    expect(await directBatchKey(stream, batch)).toBe(expectedKey);
    expect(describeDirectBatchKey(stream, expectedKey)).toMatchObject({
      fromSeq: 1,
      toSeq: 1,
      digest,
    });

    const stored = await env.AUDIT_ARCHIVE.get(expectedKey);
    if (stored === null) throw new Error('missing direct archive object');
    const body = new Uint8Array(await stored.arrayBuffer());
    expect(gunzipSync(body).toString()).toBe(canonical);

    expect(await writeDirectBatch(env.AUDIT_ARCHIVE, batch)).toEqual({
      archive: 'existing',
      key: expectedKey,
      digest,
    });
  });

  it('rejects unsafe or inverted sequence ranges with TypeError', async () => {
    const stream = uniqueStream('direct-range');
    const base = auditBatch(1, 1, stream);
    for (const [fromSeq, toSeq] of [
      [0, 1],
      [5, 4],
      [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1],
    ]) {
      const batch = { ...base, fromSeq, toSeq };
      await expect(writeDirectBatch(env.AUDIT_ARCHIVE, batch)).rejects.toThrow(TypeError);
    }
  });

  it('encodes canonical JSON once and starts hash and gzip concurrently', async () => {
    const stream = uniqueStream('direct-work-count');
    const batch = auditBatch(1, 1, stream);
    const OriginalTextEncoder = TextEncoder;
    let encoderConstructions = 0;
    class CountingTextEncoder extends OriginalTextEncoder {
      constructor() {
        super();
        encoderConstructions += 1;
      }
    }

    const OriginalCompressionStream = CompressionStream;
    let compressionStarts = 0;
    let compressionStartedWhileDigestPending = false;
    let digestPending = false;
    let releaseDigest!: () => void;
    const digestGate = new Promise<void>(resolve => {
      releaseDigest = resolve;
    });
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, data) => {
      digestPending = true;
      return digestGate.then(() => {
        digestPending = false;
        return realDigest(algorithm, data);
      });
    });
    class TrackingCompressionStream extends OriginalCompressionStream {
      constructor(format: ConstructorParameters<typeof OriginalCompressionStream>[0]) {
        if (digestPending) {
          compressionStarts += 1;
          compressionStartedWhileDigestPending = true;
        }
        super(format);
      }
    }

    vi.stubGlobal('TextEncoder', CountingTextEncoder);
    vi.stubGlobal('CompressionStream', TrackingCompressionStream);
    try {
      const pending = writeDirectBatch(env.AUDIT_ARCHIVE, batch);
      const observed = { compressionStarts, compressionStartedWhileDigestPending };
      releaseDigest();
      await pending;
      expect(observed).toEqual({
        compressionStarts: 1,
        compressionStartedWhileDigestPending: true,
      });
      expect(encoderConstructions).toBe(1);
    } finally {
      releaseDigest();
      digestSpy.mockRestore();
    }
  });
});
