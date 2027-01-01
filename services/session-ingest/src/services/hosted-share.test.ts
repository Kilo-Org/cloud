import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import {
  decodeSessionTranscriptClaims,
  SESSION_TRANSCRIPT_CLAIMS_HEADER,
  type SessionTranscriptClaims,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { decodeJwt } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testSts } from '../sts-test-fixture';
import {
  MAX_TRANSCRIPT_SUBREQUESTS,
  MAX_TRANSCRIPT_TOTAL_BYTES,
  readHostedShareTranscript,
  readHostedSessionRevision,
  type HostedShareEnv,
} from './hosted-share';

const SECRET = 'next-auth-secret-for-tests-32-bytes';
const SESSION_ID = 'ses_12345678901234567890123456';
const USER_ID = 'oauth/hosted-share-owner';
const CREATED_AT = '2026-08-19T09:00:00.000Z';
const SHARED_AT = Date.parse('2026-08-19T10:00:00.000Z');

function envWith(binding: Fetcher | undefined): HostedShareEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts({ NEXTAUTH_SECRET: SECRET }),
    ...(binding === undefined ? {} : { SESSION_SYNC: binding }),
  };
}

function stsEnvWith(
  binding: Fetcher,
  mintTokens: (request: MintRequest) => Promise<MintResult>
): HostedShareEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: { ...testSts({ NEXTAUTH_SECRET: SECRET }), mintTokens } as HostedShareEnv['STS'],
    SESSION_SYNC: binding,
    WORKER_ENV: 'production',
  };
}

function issuingMint(token = 'sts-token') {
  return async (request: MintRequest): Promise<MintResult> => ({
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token,
      jti: 'jti',
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    })),
  });
}

function state(revision: number, position: number) {
  return {
    version: 1,
    sessionID: SESSION_ID,
    deleted: false,
    position,
    revision,
  };
}

function entity(kind: string, id: string, revision: number, value: unknown) {
  return {
    kind,
    id,
    revision,
    value,
  };
}

function page(entities: unknown[], revision: number, position: number) {
  return {
    version: 1,
    sessionID: SESSION_ID,
    revision,
    position,
    entities,
    next: null,
  };
}

function sessionEntityWith(revision: number, title: string) {
  return entity('session', SESSION_ID, revision, {
    id: SESSION_ID,
    origin: { directory: '/workspace' },
    title,
    time: { created: 1, updated: 2 },
  });
}

const sessionEntity = sessionEntityWith(1, 'Hosted chat');

/** A published user message committed at revision 4. */
const publishedMessage = entity('message', 'msg_published', 4, {
  seq: 0,
  message: { id: 'msg_published', type: 'user', time: { created: 10 }, text: 'published' },
});
const publishedPart = entity('message-part', 'msg_published/0', 4, {
  messageID: 'msg_published',
  ordinal: 0,
  position: 1,
  part: { type: 'text', text: 'published' },
});

/**
 * A message committed after publication at revision 6. Its producer timestamp is earlier than the
 * published message on purpose: only the committed revision may decide what a frozen share shows.
 */
const lateMessage = entity('message', 'msg_late', 6, {
  seq: 1,
  message: { id: 'msg_late', type: 'user', time: { created: 1 }, text: 'late' },
});
const latePart = entity('message-part', 'msg_late/0', 6, {
  messageID: 'msg_late',
  ordinal: 0,
  position: 2,
  part: { type: 'text', text: 'late' },
});

function sessionSyncBinding(options: {
  withLateBatch: boolean;
  session?: unknown;
  extraEntities?: unknown[];
  blobs?: Record<string, Uint8Array>;
}): {
  binding: Fetcher;
  paths: string[];
  signals: Array<AbortSignal | null | undefined>;
  headers: Array<Record<string, string>>;
} {
  const paths: string[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const headers: Array<Record<string, string>> = [];
  const binding = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      paths.push(url.pathname);
      signals.push(init?.signal);
      headers.push(
        init?.headers !== undefined &&
          !Array.isArray(init.headers) &&
          !(init.headers instanceof Headers)
          ? { ...init.headers }
          : {}
      );
      if (url.pathname === `/v1/sessions/${SESSION_ID}`) {
        return Response.json(state(6, 2));
      }
      if (url.pathname === `/v1/sessions/${SESSION_ID}/entities`) {
        const entities: unknown[] = options.withLateBatch
          ? [
              options.session ?? sessionEntity,
              publishedMessage,
              publishedPart,
              lateMessage,
              latePart,
            ]
          : [options.session ?? sessionEntity, publishedMessage, publishedPart];
        entities.push(...(options.extraEntities ?? []));
        return Response.json(page(entities, 6, 2));
      }
      const blob = options.blobs?.[url.pathname];
      if (blob) return new Response(blob);
      return Response.json({ error: { code: 'not_found', message: 'not found' } }, { status: 404 });
    },
  } as unknown as Fetcher;
  return {
    binding,
    paths,
    signals,
    headers,
  };
}

const identity = { sessionId: SESSION_ID, userId: USER_ID, organizationId: null };
const publication = {
  title: 'Hosted chat',
  createdAt: CREATED_AT,
  sharedAtMs: SHARED_AT,
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('hosted share transcript', () => {
  it('serves native messages up to the recorded publication revision without a cumulative diff', async () => {
    const { binding } = sessionSyncBinding({ withLateBatch: true });

    const read = await readHostedShareTranscript(envWith(binding), {
      ...identity,
      ...publication,
      includeNewMessages: false,
      syncRevision: 4,
    });

    expect(read.kind).toBe('snapshot');
    if (read.kind !== 'snapshot') throw new Error('expected a snapshot');
    const body = JSON.parse(read.body) as {
      info: { id: string };
      messages: { info: { id: string } }[];
      sessionDiff: unknown[];
    };
    expect(body.info.id).toBe(SESSION_ID);
    // The revision-6 assistant message is excluded even though its producer time is earlier.
    expect(body.messages.map(message => message.info.id)).toEqual(['msg_published']);
    expect(body.sessionDiff).toEqual([]);
  });

  it('synthesizes a publication header when a post-publish rename advanced the session entity', async () => {
    const { binding } = sessionSyncBinding({
      withLateBatch: true,
      session: sessionEntityWith(6, 'Renamed after publish'),
    });

    const read = await readHostedShareTranscript(envWith(binding), {
      ...identity,
      ...publication,
      includeNewMessages: false,
      syncRevision: 4,
    });

    expect(read.kind).toBe('snapshot');
    if (read.kind !== 'snapshot') throw new Error('expected a snapshot');
    // Pre-publication messages still project without a metadata failure.
    expect(read.body).toContain('msg_published');
    expect(read.body).not.toContain('msg_late');
    // The newer session entity and its title never reach the public body.
    expect(read.body).not.toContain('Renamed after publish');
    expect(JSON.parse(read.body).info).toEqual({ id: SESSION_ID });
  });

  it('fails closed when a frozen hosted share has no publication revision', async () => {
    const { binding, paths } = sessionSyncBinding({ withLateBatch: true });

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: false,
        syncRevision: null,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'revision_missing' });
    expect(paths).toEqual([]);
  });

  it('serves the current content for a live hosted share', async () => {
    const { binding } = sessionSyncBinding({ withLateBatch: true });

    const read = await readHostedShareTranscript(envWith(binding), {
      ...identity,
      ...publication,
      includeNewMessages: true,
      syncRevision: null,
    });

    expect(read.kind).toBe('snapshot');
    if (read.kind !== 'snapshot') throw new Error('expected a snapshot');
    const body = JSON.parse(read.body) as { messages: { info: { id: string } }[] };
    expect(body.messages.map(message => message.info.id)).toEqual(['msg_published', 'msg_late']);
  });

  it('fails a public read closed when the entity response exceeds its bound', async () => {
    const { binding } = sessionSyncBinding({
      withLateBatch: false,
      extraEntities: [
        entity('message', 'msg_oversized', 4, {
          id: 'msg_oversized',
          type: 'user',
          time: { created: 3 },
          text: 'x'.repeat(9 * 1024 * 1024),
        }),
      ],
    });

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: true,
        syncRevision: null,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
  });

  it('fails closed when paginated entity responses exceed the aggregate byte cap', async () => {
    const chunkText = 'x'.repeat(Math.floor(MAX_TRANSCRIPT_TOTAL_BYTES / 2) + 512 * 1024);
    const fetchedCursors: Array<string | null> = [];
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === `/v1/sessions/${SESSION_ID}`) {
          return Response.json(state(6, 2));
        }
        if (url.pathname === `/v1/sessions/${SESSION_ID}/entities`) {
          const cursor = url.searchParams.get('cursor');
          fetchedCursors.push(cursor);
          if (cursor === null) {
            return Response.json({
              ...page(
                [
                  sessionEntity,
                  entity('message', 'msg_p1', 4, {
                    seq: 0,
                    message: { id: 'msg_p1', type: 'user', time: { created: 10 }, text: chunkText },
                  }),
                ],
                6,
                2
              ),
              next: 'page-2',
            });
          }
          return Response.json(
            page(
              [
                entity('message', 'msg_p2', 4, {
                  seq: 1,
                  message: { id: 'msg_p2', type: 'user', time: { created: 11 }, text: chunkText },
                }),
              ],
              6,
              2
            )
          );
        }
        return Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        );
      },
    } as unknown as Fetcher;

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: true,
        syncRevision: null,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
    expect(fetchedCursors).toEqual([null, 'page-2']);
  });

  it('fails closed when multiple attachments exceed the aggregate byte cap', async () => {
    const halfPlus = Math.floor(MAX_TRANSCRIPT_TOTAL_BYTES / 2) + 1024;
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const bytesA = new Uint8Array(halfPlus);
    const bytesB = new Uint8Array(halfPlus);
    const fileMessage = entity('message', 'msg_files', 4, {
      seq: 1,
      message: {
        id: 'msg_files',
        type: 'user',
        time: { created: 11 },
        files: [
          { mime: 'image/png', uri: `media:${hashA}`, source: { type: 'inline' } },
          { mime: 'image/png', uri: `media:${hashB}`, source: { type: 'inline' } },
        ],
      },
    });
    const assetA = entity('asset', 'asset-a', 4, {
      entity: { kind: 'message', id: 'msg_files' },
      pointer: '/message/files/0',
      reference: `media:${hashA}`,
      mime: 'image/png',
      blob: { hash: hashA, bytes: bytesA.byteLength },
    });
    const assetB = entity('asset', 'asset-b', 4, {
      entity: { kind: 'message', id: 'msg_files' },
      pointer: '/message/files/1',
      reference: `media:${hashB}`,
      mime: 'image/png',
      blob: { hash: hashB, bytes: bytesB.byteLength },
    });
    const { binding } = sessionSyncBinding({
      withLateBatch: false,
      extraEntities: [fileMessage, assetA, assetB],
      blobs: {
        [`/v1/sessions/${SESSION_ID}/blobs/${hashA}`]: bytesA,
        [`/v1/sessions/${SESSION_ID}/blobs/${hashB}`]: bytesB,
      },
    });

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: false,
        syncRevision: 4,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
  });

  it('fails closed when entity pagination exceeds the subrequest cap', async () => {
    let requests = 0;
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        requests += 1;
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === `/v1/sessions/${SESSION_ID}`) {
          return Response.json(state(6, 2));
        }
        if (url.pathname === `/v1/sessions/${SESSION_ID}/entities`) {
          return Response.json({
            ...page(
              requests === 2
                ? [sessionEntity]
                : [
                    entity('message', `msg_page_${requests}`, 4, {
                      seq: requests,
                      message: {
                        id: `msg_page_${requests}`,
                        type: 'user',
                        time: { created: requests },
                        text: 'ok',
                      },
                    }),
                  ],
              6,
              2
            ),
            next: `cursor-${requests}`,
          });
        }
        return Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        );
      },
    } as unknown as Fetcher;

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: true,
        syncRevision: null,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
    expect(requests).toBe(MAX_TRANSCRIPT_SUBREQUESTS);
  });

  it('bounds peak aggregate buffering across concurrent JSON entity blob reads', async () => {
    const chunkBytes = 256 * 1024;
    const chunksPerBlob = 12; // 3 MiB per blob, 4 concurrent blobs = 12 MiB > 8 MiB total cap.
    const hashes = ['1', '2', '3', '4'].map(char => char.repeat(64));
    const blobEntities = hashes.map((hash, index) => ({
      kind: 'message',
      id: `msg_blob_${index}`,
      revision: 4,
      blob: { hash, bytes: chunkBytes * chunksPerBlob },
    }));
    const chunk = new Uint8Array(chunkBytes).fill(0x78); // 'x'
    let totalPulledBytes = 0;
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === `/v1/sessions/${SESSION_ID}`) {
          return Response.json(state(6, 2));
        }
        if (url.pathname === `/v1/sessions/${SESSION_ID}/entities`) {
          return Response.json(page([sessionEntity, ...blobEntities], 6, 2));
        }
        if (url.pathname.startsWith(`/v1/sessions/${SESSION_ID}/blobs/`)) {
          let emitted = 0;
          const stream = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (emitted >= chunksPerBlob) {
                  controller.close();
                  return;
                }
                emitted += 1;
                totalPulledBytes += chunk.byteLength;
                controller.enqueue(chunk);
              },
            },
            { highWaterMark: 0 }
          );
          return new Response(stream);
        }
        return Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        );
      },
    } as unknown as Fetcher;

    await expect(
      readHostedShareTranscript(envWith(binding), {
        ...identity,
        ...publication,
        includeNewMessages: true,
        syncRevision: null,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
    // Cumulative chunks pulled across all 4 concurrent readers stay bounded near the aggregate cap
    // (at most the cap plus one already-pulled chunk per concurrent reader, never 4x the cap).
    expect(totalPulledBytes).toBeLessThanOrEqual(MAX_TRANSCRIPT_TOTAL_BYTES + chunkBytes * 4);
  });

  it('cancels a public read when the viewer disconnects before it starts', async () => {
    const { binding, paths } = sessionSyncBinding({ withLateBatch: true });
    const controller = new AbortController();
    controller.abort();

    await expect(
      readHostedShareTranscript(
        envWith(binding),
        {
          ...identity,
          ...publication,
          includeNewMessages: true,
          syncRevision: null,
        },
        undefined,
        controller.signal
      )
    ).resolves.toEqual({ kind: 'unavailable', reason: 'read_failed' });
    // The native reader rejects on the aborted signal before it sends any request.
    expect(paths).toEqual([]);
  });

  it('reads published attachments through the bounded asset reader', async () => {
    const hash = 'e'.repeat(64);
    const bytes = new Uint8Array([1, 2, 3]);
    const fileMessage = entity('message', 'msg_file', 4, {
      seq: 1,
      message: {
        id: 'msg_file',
        type: 'user',
        time: { created: 11 },
        files: [{ mime: 'image/png', uri: `media:${hash}`, source: { type: 'inline' } }],
      },
    });
    const asset = entity('asset', 'asset-file', 4, {
      entity: { kind: 'message', id: 'msg_file' },
      pointer: '/message/files/0',
      reference: `media:${hash}`,
      mime: 'image/png',
      blob: { hash, bytes: bytes.byteLength },
    });
    const { binding, paths } = sessionSyncBinding({
      withLateBatch: false,
      extraEntities: [fileMessage, asset],
      blobs: { [`/v1/sessions/${SESSION_ID}/blobs/${hash}`]: bytes },
    });

    const read = await readHostedShareTranscript(envWith(binding), {
      ...identity,
      ...publication,
      includeNewMessages: false,
      syncRevision: 4,
    });

    expect(read.kind).toBe('snapshot');
    if (read.kind !== 'snapshot') throw new Error('expected a snapshot');
    expect(paths).toContain(`/v1/sessions/${SESSION_ID}/blobs/${hash}`);
    expect(read.body).toContain('data:image/png;base64,AQID');
  });

  it('reports an unavailable transcript without a Session Sync binding', async () => {
    await expect(
      readHostedShareTranscript(envWith(undefined), {
        ...identity,
        ...publication,
        includeNewMessages: false,
        syncRevision: 4,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'unconfigured' });
  });
});

describe('hosted share entity JSON blobs', () => {
  const entityBlobHash = 'f'.repeat(64);
  const entityBlobPath = `/v1/sessions/${SESSION_ID}/blobs/${entityBlobHash}`;
  const entityBlobBytes = new TextEncoder().encode(
    JSON.stringify({
      seq: 1,
      message: {
        id: 'msg_entity_blob',
        type: 'user',
        time: { created: 11 },
        text: 'entity blob text',
      },
    })
  );

  function entityBlobBinding(respond: () => Response, advertisedBytes: number) {
    const paths: string[] = [];
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        paths.push(url.pathname);
        if (url.pathname === `/v1/sessions/${SESSION_ID}`) {
          return Response.json(state(6, 2));
        }
        if (url.pathname === `/v1/sessions/${SESSION_ID}/entities`) {
          return Response.json(
            page(
              [
                sessionEntity,
                {
                  kind: 'message',
                  id: 'msg_entity_blob',
                  revision: 4,
                  blob: { hash: entityBlobHash, bytes: advertisedBytes },
                },
              ],
              6,
              2
            )
          );
        }
        if (url.pathname === entityBlobPath) return respond();
        return Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        );
      },
    } as unknown as Fetcher;
    return { binding, paths };
  }

  function readEntityBlobShare(binding: Fetcher) {
    return readHostedShareTranscript(envWith(binding), {
      ...identity,
      ...publication,
      includeNewMessages: true,
      syncRevision: null,
    });
  }

  it('reads an exact-size entity JSON blob through the budgeted reader', async () => {
    const { binding, paths } = entityBlobBinding(
      () => new Response(entityBlobBytes),
      entityBlobBytes.byteLength
    );

    const read = await readEntityBlobShare(binding);

    expect(read.kind).toBe('snapshot');
    if (read.kind !== 'snapshot') throw new Error('expected a snapshot');
    expect(read.body).toContain('entity blob text');
    expect(paths).toContain(entityBlobPath);
  });

  it.each([
    ['a missing body', () => new Response(null), entityBlobBytes.byteLength],
    ['an oversized body', () => new Response(entityBlobBytes), entityBlobBytes.byteLength - 1],
    ['a short body', () => new Response(entityBlobBytes), entityBlobBytes.byteLength + 1],
    ['invalid UTF-8', () => new Response(new Uint8Array([0xff])), 1],
  ])('fails closed for an entity JSON blob with %s', async (_label, respond, advertised) => {
    const { binding, paths } = entityBlobBinding(respond, advertised);

    await expect(readEntityBlobShare(binding)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'read_failed',
    });
    expect(paths).toContain(entityBlobPath);
  });
});

describe('hosted share production transcript credentials', () => {
  it('sends the STS bearer and claims header in production', async () => {
    const { binding, headers } = sessionSyncBinding({ withLateBatch: false });

    await expect(
      readHostedSessionRevision(stsEnvWith(binding, issuingMint()), identity)
    ).resolves.toBe(6);

    const sent = headers[0];
    expect(sent?.authorization).toBe('Bearer sts-token');
    const claims = decodeSessionTranscriptClaims(
      sent?.[SESSION_TRANSCRIPT_CLAIMS_HEADER] ?? ''
    ) as SessionTranscriptClaims;
    expect(claims.sub).toBe(USER_ID);
    expect(claims.sessionID).toBe(SESSION_ID);
    expect(claims.env).toBe('production');
    expect(claims.exp - claims.iat).toBe(60);
  });

  it('propagates the organization identity in the STS claims header', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const { binding, headers } = sessionSyncBinding({ withLateBatch: false });

    await expect(
      readHostedSessionRevision(stsEnvWith(binding, issuingMint()), {
        ...identity,
        organizationId,
      })
    ).resolves.toBe(6);

    const claims = decodeSessionTranscriptClaims(
      headers[0]?.[SESSION_TRANSCRIPT_CLAIMS_HEADER] ?? ''
    ) as SessionTranscriptClaims;
    expect(claims.organizationID).toBe(organizationId);
    expect(claims.sub).toBe(USER_ID);
    expect(claims.sessionID).toBe(SESSION_ID);
  });

  it('sends the STS bearer and claims header on entities and blob subrequests', async () => {
    const hash = 'e'.repeat(64);
    const bytes = new Uint8Array([1, 2, 3]);
    const fileMessage = entity('message', 'msg_file', 4, {
      seq: 1,
      message: {
        id: 'msg_file',
        type: 'user',
        time: { created: 11 },
        files: [{ mime: 'image/png', uri: `media:${hash}`, source: { type: 'inline' } }],
      },
    });
    const asset = entity('asset', 'asset-file', 4, {
      entity: { kind: 'message', id: 'msg_file' },
      pointer: '/message/files/0',
      reference: `media:${hash}`,
      mime: 'image/png',
      blob: { hash, bytes: bytes.byteLength },
    });
    const { binding, paths, headers } = sessionSyncBinding({
      withLateBatch: false,
      extraEntities: [fileMessage, asset],
      blobs: { [`/v1/sessions/${SESSION_ID}/blobs/${hash}`]: bytes },
    });

    const read = await readHostedShareTranscript(stsEnvWith(binding, issuingMint()), {
      ...identity,
      ...publication,
      includeNewMessages: false,
      syncRevision: 4,
    });

    expect(read.kind).toBe('snapshot');
    expect(paths).toContain(`/v1/sessions/${SESSION_ID}/entities`);
    expect(paths).toContain(`/v1/sessions/${SESSION_ID}/blobs/${hash}`);
    expect(headers.length).toBe(paths.length);
    expect(headers.length).toBeGreaterThan(1);
    for (const sent of headers) {
      expect(sent.authorization).toBe('Bearer sts-token');
      const claims = decodeSessionTranscriptClaims(
        sent[SESSION_TRANSCRIPT_CLAIMS_HEADER] ?? ''
      ) as SessionTranscriptClaims;
      expect(claims.sessionID).toBe(SESSION_ID);
      expect(claims.sub).toBe(USER_ID);
    }
  });

  it('answers the unavailable share result when STS is retryably unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { binding, paths } = sessionSyncBinding({ withLateBatch: false });
    const unavailable = async (): Promise<MintResult> => ({
      status: 'unavailable',
      retryAfterSeconds: 1,
    });

    await expect(
      readHostedShareTranscript(stsEnvWith(binding, unavailable), {
        ...identity,
        ...publication,
        includeNewMessages: false,
        syncRevision: 4,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'unconfigured' });
    expect(paths).toEqual([]);
  });

  it('keeps the legacy SessionTranscript credential by default', async () => {
    const { binding, headers } = sessionSyncBinding({ withLateBatch: false });

    await expect(readHostedSessionRevision(envWith(binding), identity)).resolves.toBe(6);
    expect(headers[0]?.authorization).toMatch(/^SessionTranscript /);
    expect(headers[0]?.[SESSION_TRANSCRIPT_CLAIMS_HEADER]).toBeUndefined();
  });

  it.each([
    [undefined, 'production'],
    ['staging', 'production'],
    ['development', 'development'],
  ] as const)(
    'normalizes WORKER_ENV %s to the legacy credential env %s',
    async (workerEnv, expected) => {
      const { binding, headers } = sessionSyncBinding({ withLateBatch: false });
      const env: HostedShareEnv = {
        ...envWith(binding),
        ...(workerEnv === undefined ? {} : { WORKER_ENV: workerEnv }),
      };

      await expect(readHostedSessionRevision(env, identity)).resolves.toBe(6);
      const authorization = headers[0]?.authorization ?? '';
      expect(authorization).toMatch(/^SessionTranscript /);
      expect(decodeJwt(authorization.split(' ')[1] ?? '').env).toBe(expected);
    }
  );
});

describe('hosted share workspace path redaction', () => {
  it.each([
    [
      'worktree',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
    [
      'code-review session',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
    [
      'personal session',
      '/workspace/oauth-google-1234/sessions/workspace_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
  ])(
    'redacts private %s workspace directory from hosted share assistant and user-only transcripts',
    async (_kind, privateDir) => {
      const sessionWithPrivateDir = entity('session', SESSION_ID, 1, {
        id: SESSION_ID,
        origin: { directory: privateDir },
        title: 'Hosted chat',
        time: { created: 1, updated: 2 },
      });
      const userMsg = entity('message', 'msg_user', 2, {
        seq: 0,
        message: {
          id: 'msg_user',
          type: 'user',
          time: { created: 10 },
          text: `Inspect ${privateDir}/src/index.ts`,
        },
      });
      const userPart = entity('message-part', 'msg_user/0', 2, {
        messageID: 'msg_user',
        ordinal: 0,
        position: 1,
        part: { type: 'text', text: `Inspect ${privateDir}/src/index.ts` },
      });
      const assistantMsg = entity('message', 'msg_asst', 3, {
        seq: 1,
        message: {
          id: 'msg_asst',
          type: 'assistant',
          time: { created: 20 },
          content: [{ type: 'text', text: `Edited ${privateDir}/src/index.ts` }],
        },
      });

      const { binding } = sessionSyncBinding({
        withLateBatch: false,
        session: sessionWithPrivateDir,
        extraEntities: [userMsg, userPart, assistantMsg],
      });

      const result = await readHostedShareTranscript(envWith(binding), {
        ...identity,
        includeNewMessages: true,
        syncRevision: null,
        title: 'Hosted chat',
        createdAt: CREATED_AT,
        sharedAtMs: SHARED_AT,
      });

      expect(result.kind).toBe('snapshot');
      if (result.kind !== 'snapshot') return;
      expect(result.body).not.toContain(privateDir);
      expect(result.body).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
      expect(result.body).not.toContain('oauth-google-1234');
      expect(result.body).not.toContain('bot-code-review-');
      expect(result.body).not.toContain('worktrees/worktree_');
      expect(result.body).toContain('/cloud-agent/workspace/src/index.ts');

      const parsed = JSON.parse(result.body) as {
        messages: Array<{ info: { role: string; path?: { cwd: string; root: string } } }>;
      };
      const assistant = parsed.messages.find(message => message.info.role === 'assistant');
      expect(assistant?.info.path).toEqual({
        cwd: '/cloud-agent/workspace',
        root: '/cloud-agent/workspace',
      });
    }
  );

  it('redacts private workspace directory even when a hosted share has only user messages', async () => {
    const privateDir =
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e';
    const sessionWithPrivateDir = entity('session', SESSION_ID, 1, {
      id: SESSION_ID,
      origin: { directory: privateDir },
      title: 'User only',
      time: { created: 1, updated: 2 },
    });
    const userMsg = entity('message', 'msg_user_only', 2, {
      seq: 0,
      message: {
        id: 'msg_user_only',
        type: 'user',
        time: { created: 10 },
        text: `Check ${privateDir}/README.md`,
      },
    });
    const userPart = entity('message-part', 'msg_user_only/0', 2, {
      messageID: 'msg_user_only',
      ordinal: 0,
      position: 1,
      part: { type: 'text', text: `Check ${privateDir}/README.md` },
    });

    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname.endsWith('/entities')) {
          return Response.json(page([sessionWithPrivateDir, userMsg, userPart], 2, 1));
        }
        return Response.json(state(2, 1));
      },
    } as unknown as Fetcher;

    const result = await readHostedShareTranscript(envWith(binding), {
      ...identity,
      includeNewMessages: true,
      syncRevision: null,
      title: 'User only',
      createdAt: CREATED_AT,
      sharedAtMs: SHARED_AT,
    });

    expect(result.kind).toBe('snapshot');
    if (result.kind !== 'snapshot') return;
    expect(result.body).not.toContain(privateDir);
    expect(result.body).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
    expect(result.body).toContain('/cloud-agent/workspace/README.md');
  });
});

describe('hosted share revision', () => {
  it('reads the committed revision from Session Sync', async () => {
    const { binding } = sessionSyncBinding({ withLateBatch: false });
    await expect(readHostedSessionRevision(envWith(binding), identity)).resolves.toBe(6);
  });

  it('answers null when the state read fails', async () => {
    const binding = {
      fetch: async () => {
        throw new Error('unavailable');
      },
    } as unknown as Fetcher;
    await expect(readHostedSessionRevision(envWith(binding), identity)).resolves.toBeNull();
  });
});
