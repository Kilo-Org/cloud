import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT,
  InternalReadProxyManageResultSchema,
  InternalReadProxyR2GetResultSchema,
  InternalReadProxyR2HeadResultSchema,
  InternalReadProxyR2ListResultSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  isInternalReadProxyAuditEvent,
  type AuditEvent,
  type BundleResult,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { auditShardStub, readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { awsClientForCredentials, connectR2, isKeyAllowedByPrefixes } from '../../src/r2/client';
import { sha256Hex } from '../../src/token-ledger';
import { fakeAuthDeps, withMintBindingFor } from './fake-auth';

const RUNTIME = 'cloud-agent-runtime';
const ARCHIVE = 'kilocode-sessions';
const RESTRICTED = ['kilo-audit-archive', 'user-data-export'] as const;
const ACCOUNT = 'e115e769bcdd4c3d66af59d3332cb394';
const SAMPLE_TIME = '2026-12-10T00:00:00.000Z';
const ACCESS_ID = ['fake', 'access', 'id'].join('-');
const SECRET = ['fake', 'signing', 'secret'].join('-');
function bundle(withSigningSecret = true): BundleResult {
  return {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: {
      IRP_R2_ACCESS_KEY_ID: { value: ACCESS_ID, version: 1 },
      ...(withSigningSecret ? { IRP_R2_SECRET_ACCESS_KEY: { value: SECRET, version: 1 } } : {}),
    },
    missing: withSigningSecret ? [] : ['IRP_R2_SECRET_ACCESS_KEY'],
  };
}
const getBundle = vi.fn(async () => bundle());
const configuredEnv = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  ...env,
  STS: {
    mintTokens: async () => {
      throw new Error('test auth must use fakeAuthDeps');
    },
    getBundle,
  },
} satisfies Env;

async function post(
  path: string,
  body: unknown,
  {
    token = 'fake-sts',
    fetchImpl = vi.fn(async () => {
      throw new Error('no upstream request expected');
    }),
    workerEnv = configuredEnv,
    subject = 'r2-admin',
  }: { token?: string; fetchImpl?: typeof fetch; workerEnv?: Env; subject?: string } = {}
) {
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`https://internal-read-proxy.test${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    workerEnv,
    ctx,
    { authDeps: () => withMintBindingFor(fakeAuthDeps({}, subject), path, body), fetch: fetchImpl }
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await response.json() };
}

const mintInput = { service: 'r2', name: 'R2 CLI', permissionGeneration: 1 };

let subjectSeq = 0;
function nextSubject(): string {
  subjectSeq += 1;
  return `r2-admin-${subjectSeq}`;
}

async function mint(allowedBuckets: string[], subject = nextSubject()) {
  const result = await post(PATHS.tokensMint, { ...mintInput, allowedBuckets }, { subject });

  expect(result.status).toBe(201);
  const data = InternalReadProxyManageResultSchema.parse(result.body);
  if (data.status !== 'minted') throw new Error(`expected minted, got ${data.status}`);
  return data;
}

async function mintGrants(
  allowedGrants: { bucket: string; prefixes: string[] }[],
  subject = nextSubject()
) {
  const result = await post(PATHS.tokensMint, { ...mintInput, allowedGrants }, { subject });

  expect(result.status).toBe(201);
  const data = InternalReadProxyManageResultSchema.parse(result.body);
  if (data.status !== 'minted') throw new Error(`expected minted, got ${data.status}`);
  return data;
}

function signedRequest(
  input: Parameters<typeof fetch>[0],
  method: string,
  host: string,
  path: string
) {
  if (!(input instanceof Request)) throw new Error('expected a signed Request');
  const url = new URL(input.url);
  expect(url.protocol).toBe('https:');
  expect(url.hostname).toBe(host);
  expect(url.pathname).toBe(path);
  expect(input.method).toBe(method);
  expect(input.redirect).toBe('manual');
  expect(input.headers.get('authorization')).toContain(`Credential=${ACCESS_ID}/`);
  expect(input.headers.get('authorization')).toContain('/auto/s3/aws4_request');
  return { request: input, url };
}

function listResponse(inner: string) {
  return new Response(
    `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${inner}</ListBucketResult>`
  );
}

const auditConfig = readConfig(env);

async function auditEvents(tokenId: string) {
  const readRows = (_instance: unknown, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray();
  const rows = await Promise.all([
    runInDurableObject(tokenLedgerStub(env, auditConfig, 'r2'), readRows),
    ...([0, 1, 2, 3] as const).map(shard =>
      runInDurableObject(auditShardStub(env, auditConfig, shard), readRows)
    ),
  ]);
  return rows
    .flat()
    .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
    .filter(event => event.data.attributes.tokenId === tokenId);
}

describe('R2 read proxy', () => {
  it('reuses the AwsClient for identical credentials and rotates on change', () => {
    const first = awsClientForCredentials('cache-access-id', 'cache-secret-one');
    expect(awsClientForCredentials('cache-access-id', 'cache-secret-one')).toBe(first);
    const rotated = awsClientForCredentials('cache-access-id', 'cache-secret-two');
    expect(rotated).not.toBe(first);
    expect(awsClientForCredentials('other-access-id', 'cache-secret-two')).not.toBe(rotated);
    const restored = awsClientForCredentials('cache-access-id', 'cache-secret-two');
    expect(restored).not.toBe(rotated);
    expect(awsClientForCredentials('cache-access-id', 'cache-secret-two')).toBe(restored);
  });

  it('requires a nonempty bucket binding and round-trips the deduplicated grant', async () => {
    for (const body of [mintInput, { ...mintInput, allowedBuckets: [] }]) {
      expect(await post(PATHS.tokensMint, body)).toMatchObject({
        status: 400,
        body: { status: 'invalid_request' },
      });
    }
    const listSubject = nextSubject();
    const { summary } = await mint([RUNTIME, ARCHIVE, RUNTIME], listSubject);
    expect(summary.allowedBuckets).toEqual([RUNTIME, ARCHIVE]);
    const listed = await post(PATHS.tokensList, { service: 'r2' }, { subject: listSubject });
    expect(InternalReadProxyManageResultSchema.parse(listed.body)).toEqual({
      status: 'listed',
      tokens: [summary],
    });
  });

  it('refuses every unbound R2 operation before secret lookup or S3', async () => {
    const { token, summary } = await mint([RUNTIME]);
    const fetchImpl = vi.fn();
    const secretReadsBefore = getBundle.mock.calls.length;
    for (const [path, body] of [
      [PATHS.r2List, { bucket: ARCHIVE }],
      [PATHS.r2Head, { bucket: 'session-sync', key: 'secret' }],
      [PATHS.r2Get, { bucket: ARCHIVE, key: 'object' }],
    ] as const) {
      expect(await post(path, body, { token, fetchImpl })).toEqual({
        status: 403,
        body: { status: 'forbidden', reason: 'bucket_not_allowed' },
      });
    }
    expect(getBundle.mock.calls.length).toBe(secretReadsBefore);
    expect(fetchImpl).not.toHaveBeenCalled();
    const events = await auditEvents(summary.tokenId);
    expect(
      events
        .filter(event => event.type.endsWith('.query.denied'))
        .map(event => event.data.attributes)
    ).toEqual([
      {
        service: 'r2',
        tokenId: summary.tokenId,
        operation: 'list',
        reason: 'bucket_not_allowed',
        target: ARCHIVE,
      },
      {
        service: 'r2',
        tokenId: summary.tokenId,
        operation: 'head',
        reason: 'bucket_not_allowed',
        target: 'session-sync',
      },
      {
        service: 'r2',
        tokenId: summary.tokenId,
        operation: 'get',
        reason: 'bucket_not_allowed',
        target: ARCHIVE,
      },
    ]);
    expect(events.some(event => event.type.endsWith('.query.admitted'))).toBe(false);
  });

  it('matches keys against granted prefixes, with the whole-bucket prefix admitting every key', () => {
    expect(isKeyAllowedByPrefixes('sessions/org-1/a.json', ['sessions/org-1/'])).toBe(true);
    expect(isKeyAllowedByPrefixes('sessions/org-1/', ['sessions/org-1/'])).toBe(true);
    expect(isKeyAllowedByPrefixes('sessions/org-2/a.json', ['sessions/org-1/'])).toBe(false);
    expect(isKeyAllowedByPrefixes('sessions/', ['sessions/org-1/'])).toBe(false);
    expect(isKeyAllowedByPrefixes('', ['sessions/org-1/'])).toBe(false);
    expect(isKeyAllowedByPrefixes('sessions/org-1', ['sessions/org-1/'])).toBe(false);
    expect(isKeyAllowedByPrefixes('anything/at/all', [''])).toBe(true);
    expect(isKeyAllowedByPrefixes('anything/at/all', [])).toBe(false);
  });

  it('fails closed in connectR2 when the token carries no grants for the bucket', async () => {
    const fetchImpl = vi.fn();
    const secretReadsBefore = getBundle.mock.calls.length;
    for (const allowedGrants of [
      undefined,
      [{ bucket: 'cloud-agent-runtime' as const, prefixes: [''] }],
    ]) {
      expect(
        await connectR2(configuredEnv, fetchImpl, ARCHIVE, allowedGrants, {
          waitUntil: () => undefined,
        })
      ).toEqual({ status: 'forbidden', reason: 'bucket_not_allowed', target: ARCHIVE });
    }
    expect(getBundle.mock.calls.length).toBe(secretReadsBefore);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces v2 prefix grants on get, head, and list before any upstream fetch', async () => {
    const { token, summary } = await mintGrants([
      { bucket: ARCHIVE, prefixes: ['sessions/org-1/'] },
    ]);
    expect(summary.allowedBuckets).toEqual([ARCHIVE]);
    expect(summary.allowedGrants).toEqual([{ bucket: ARCHIVE, prefixes: ['sessions/org-1/'] }]);
    const objectXml = (key: string) =>
      `<Contents><Key>${key}</Key><Size>1</Size><ETag>"e1"</ETag><LastModified>${SAMPLE_TIME}</LastModified></Contents>`;
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const request = input as Request;
      const url = new URL(request.url);
      if (url.searchParams.has('list-type')) {
        return listResponse(`
          <IsTruncated>false</IsTruncated>
          ${objectXml('sessions/org-1/sub/a.json')}
          ${objectXml('sessions/org-2/evil.json')}
          <CommonPrefixes><Prefix>sessions/org-1/sub/deep/</Prefix></CommonPrefixes>
          <CommonPrefixes><Prefix>sessions/org-2/</Prefix></CommonPrefixes>
        `);
      }
      if (request.method === 'HEAD') {
        return new Response(null, {
          headers: {
            'content-length': '5',
            etag: '"object-etag"',
            'last-modified': 'Thu, 10 Dec 2026 00:00:00 GMT',
            'content-type': 'text/plain',
          },
        });
      }
      return new Response('hello', {
        headers: { 'content-length': '5', 'content-type': 'text/plain' },
      });
    });

    const allowedGet = await post(
      PATHS.r2Get,
      { bucket: ARCHIVE, key: 'sessions/org-1/a.json' },
      { token, fetchImpl: upstream }
    );
    expect(allowedGet.status).toBe(200);
    expect(InternalReadProxyR2GetResultSchema.parse(allowedGet.body)).toMatchObject({
      status: 'ok',
      bucket: ARCHIVE,
      key: 'sessions/org-1/a.json',
      bodyBase64: 'aGVsbG8=',
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    upstream.mockClear();

    const forbidden = { status: 'forbidden', reason: 'prefix_not_allowed' };
    expect(
      await post(
        PATHS.r2Get,
        { bucket: ARCHIVE, key: 'sessions/org-2/a.json' },
        { token, fetchImpl: upstream }
      )
    ).toEqual({ status: 403, body: forbidden });
    expect(
      await post(
        PATHS.r2Head,
        { bucket: ARCHIVE, key: 'other/a.json' },
        { token, fetchImpl: upstream }
      )
    ).toEqual({ status: 403, body: forbidden });
    expect(await post(PATHS.r2List, { bucket: ARCHIVE }, { token, fetchImpl: upstream })).toEqual({
      status: 403,
      body: forbidden,
    });
    expect(
      await post(
        PATHS.r2List,
        { bucket: ARCHIVE, prefix: 'sessions/' },
        { token, fetchImpl: upstream }
      )
    ).toEqual({ status: 403, body: forbidden });
    expect(
      await post(
        PATHS.r2List,
        { bucket: ARCHIVE, prefix: 'sessions/org-2/' },
        { token, fetchImpl: upstream }
      )
    ).toEqual({ status: 403, body: forbidden });
    expect(upstream).not.toHaveBeenCalled();

    const allowedHead = await post(
      PATHS.r2Head,
      { bucket: ARCHIVE, key: 'sessions/org-1/a.json' },
      { token, fetchImpl: upstream }
    );
    expect(allowedHead.status).toBe(200);
    expect(InternalReadProxyR2HeadResultSchema.parse(allowedHead.body)).toMatchObject({
      status: 'ok',
      bucket: ARCHIVE,
      key: 'sessions/org-1/a.json',
      size: 5,
    });
    upstream.mockClear();

    const allowedList = await post(
      PATHS.r2List,
      { bucket: ARCHIVE, prefix: 'sessions/org-1/sub/' },
      { token, fetchImpl: upstream }
    );
    expect(allowedList.status).toBe(200);
    expect(InternalReadProxyR2ListResultSchema.parse(allowedList.body)).toMatchObject({
      status: 'ok',
      bucket: ARCHIVE,
      objects: [{ key: 'sessions/org-1/sub/a.json' }],
      prefixes: ['sessions/org-1/sub/deep/'],
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy whole-bucket tokens working across every prefix', async () => {
    const { token } = await mint([ARCHIVE]);
    const upstream = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const request = input as Request;
      const url = new URL(request.url);
      if (url.searchParams.has('list-type')) {
        return listResponse(`
          <IsTruncated>false</IsTruncated>
          <Contents><Key>other/a.json</Key><Size>1</Size><ETag>"e1"</ETag><LastModified>${SAMPLE_TIME}</LastModified></Contents>
          <CommonPrefixes><Prefix>sessions/</Prefix></CommonPrefixes>
        `);
      }
      return new Response('hello', {
        headers: { 'content-length': '5', 'content-type': 'text/plain' },
      });
    });
    const get = await post(
      PATHS.r2Get,
      { bucket: ARCHIVE, key: 'other/a.json' },
      { token, fetchImpl: upstream }
    );
    expect(get.status).toBe(200);
    expect(InternalReadProxyR2GetResultSchema.parse(get.body)).toMatchObject({
      status: 'ok',
      key: 'other/a.json',
    });
    for (const body of [{ bucket: ARCHIVE }, { bucket: ARCHIVE, prefix: 'sessions/' }]) {
      const list = await post(PATHS.r2List, body, { token, fetchImpl: upstream });
      expect(list.status).toBe(200);
      expect(InternalReadProxyR2ListResultSchema.parse(list.body)).toMatchObject({
        status: 'ok',
        objects: [{ key: 'other/a.json' }],
        prefixes: ['sessions/'],
      });
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it('denies restricted export and audit buckets at mint, request, and legacy-token lookup', async () => {
    for (const bucket of RESTRICTED) {
      expect(
        await post(PATHS.tokensMint, { ...mintInput, allowedBuckets: [bucket] })
      ).toMatchObject({ status: 400, body: { status: 'invalid_request' } });
      const { token } = await mint([RUNTIME]);
      const fetchImpl = vi.fn();
      expect(await post(PATHS.r2List, { bucket }, { token, fetchImpl })).toMatchObject({
        status: 400,
        body: { status: 'invalid_request' },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    // A token minted before the exclusion (row rewritten to a restricted grant) is refused
    // at live lookup even for an ordinary bucket.
    const { token, summary } = await mint([RUNTIME]);
    const ledger = tokenLedgerStub(env, auditConfig, 'r2');
    await runInDurableObject(ledger, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE read_proxy_token SET allowed_resources = ? WHERE token_id = ?',
        JSON.stringify(['kilo-audit-archive']),
        summary.tokenId
      );
    });
    const fetchImpl = vi.fn();
    expect(await post(PATHS.r2List, { bucket: RUNTIME }, { token, fetchImpl })).toEqual({
      status: 401,
      body: { status: 'unauthorized' },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { binding: null, description: 'missing' },
    { binding: '{', description: 'malformed' },
    { binding: '[]', description: 'empty' },
  ])(
    'does not consume rate or mark usage for a $description bucket binding',
    async ({ binding }) => {
      const { token, summary } = await mint([RUNTIME]);
      const ledger = tokenLedgerStub(env, auditConfig, 'r2');
      await runInDurableObject(ledger, (_instance, state) => {
        state.storage.sql.exec(
          'UPDATE read_proxy_token SET allowed_resources = ? WHERE token_id = ?',
          binding,
          summary.tokenId
        );
      });

      const fetchImpl = vi.fn();
      expect(await post(PATHS.r2List, { bucket: RUNTIME }, { token, fetchImpl })).toEqual({
        status: 401,
        body: { status: 'unauthorized' },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      const persisted = await runInDurableObject(ledger, (_instance, state) => ({
        token: state.storage.sql
          .exec('SELECT last_used_at FROM read_proxy_token WHERE token_id = ?', summary.tokenId)
          .toArray(),
        rate: state.storage.sql
          .exec('SELECT count FROM token_rate_window WHERE token_id = ?', summary.tokenId)
          .toArray(),
      }));
      expect(persisted).toEqual({ token: [{ last_used_at: null }], rate: [] });
    }
  );

  it('rejects dot segments before contacting S3', async () => {
    const { token } = await mint([RUNTIME]);
    const fetchImpl = vi.fn();
    for (const key of ['../kilo-audit-archive/x', './x']) {
      for (const path of [PATHS.r2Head, PATHS.r2Get]) {
        expect(await post(path, { bucket: RUNTIME, key }, { token, fetchImpl })).toMatchObject({
          status: 400,
          body: { status: 'invalid_request' },
        });
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('defaults the list limit to the shared R2 contract bound', async () => {
    const { token, summary } = await mint([RUNTIME]);
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const { url } = signedRequest(
        input,
        'GET',
        `${ACCOUNT}.r2.cloudflarestorage.com`,
        `/${RUNTIME}`
      );
      expect(url.searchParams.get('list-type')).toBe('2');
      expect(url.searchParams.get('max-keys')).toBe(
        String(INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT)
      );
      return listResponse('<IsTruncated>false</IsTruncated>');
    });
    const response = await post(PATHS.r2List, { bucket: RUNTIME }, { token, fetchImpl });
    expect(response.status).toBe(200);
    expect(InternalReadProxyR2ListResultSchema.parse(response.body)).toMatchObject({
      status: 'ok',
      bucket: RUNTIME,
    });
    const events = await auditEvents(summary.tokenId);
    const admitted = events.find(event => event.type.endsWith('.query.admitted'));
    const auditPayload = JSON.stringify({
      operation: 'list',
      bucket: RUNTIME,
      maxKeys: INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT,
      hasPrefix: false,
      hasCursor: false,
    });
    expect(admitted?.data.attributes).toMatchObject({
      target: RUNTIME,
      requestPreview: `r2.list bucket=${RUNTIME} maxKeys=${INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT}`,
      requestLength: auditPayload.length,
      requestSha256: await sha256Hex(auditPayload),
    });
  });

  it('lists in the bound bucket and decodes fixed S3 XML fields and opaque cursors', async () => {
    const { token, summary } = await mint([RUNTIME, ARCHIVE]);
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const { url } = signedRequest(
        input,
        'GET',
        `${ACCOUNT}.r2.cloudflarestorage.com`,
        `/${ARCHIVE}`
      );
      expect(Object.fromEntries(url.searchParams)).toEqual({
        'list-type': '2',
        'max-keys': '5',
        prefix: 'path &/',
        delimiter: '/',
        'continuation-token': 'prior+=/ &',
      });
      return listResponse(`
        <IsTruncated>true</IsTruncated>
        <Contents><Key>A&amp;B&lt;C&gt;&quot;&apos;&#47;&#x1FA81;&amp;lt;</Key><Size>4</Size><ETag>&quot;object-etag&quot;</ETag><LastModified>${SAMPLE_TIME}</LastModified></Contents>
        <CommonPrefixes><Prefix>folder&amp;files/</Prefix></CommonPrefixes>
        <NextContinuationToken>next&amp;+==</NextContinuationToken>
      `);
    });
    const response = await post(
      PATHS.r2List,
      { bucket: ARCHIVE, prefix: 'path &/', delimiter: '/', cursor: 'prior+=/ &', limit: 5 },
      { token, fetchImpl }
    );
    expect(response.status).toBe(200);
    expect(InternalReadProxyR2ListResultSchema.parse(response.body)).toMatchObject({
      status: 'ok',
      bucket: ARCHIVE,
      objects: [{ key: `A&B<C>"'/🪁&lt;`, size: 4, etag: '"object-etag"', uploaded: SAMPLE_TIME }],
      prefixes: ['folder&files/'],
      truncated: true,
      nextCursor: 'next&+==',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const events = await auditEvents(summary.tokenId);
    const admitted = events.find(event => event.type.endsWith('.query.admitted'));
    const auditPayload = JSON.stringify({
      operation: 'list',
      bucket: ARCHIVE,
      maxKeys: 5,
      prefix: 'path &/',
      delimiter: '/',
      cursor: 'prior+=/ &',
      hasPrefix: true,
      hasCursor: true,
    });
    expect(admitted?.data.attributes).toMatchObject({
      target: ARCHIVE,
      requestPreview: `r2.list bucket=${ARCHIVE} maxKeys=5`,
      requestLength: auditPayload.length,
      requestSha256: await sha256Hex(auditPayload),
    });
    expect(JSON.stringify(events)).not.toContain('path &/');
  });

  it('returns only selected HEAD metadata and GET bytes, and never audits data or credentials', async () => {
    const { token, summary } = await mint([RUNTIME]);
    const marker = ['xaat', ''].join('-');
    const privateFolder = 'reader@example.test';
    const key = `dir+!/${privateFolder}/report(1).txt'*/${marker}`;
    const upstreamPath = `/${RUNTIME}/dir%2B%21/reader%40example.test/report%281%29.txt%27%2A/${marker}`;
    const host = `${ACCOUNT}.r2.cloudflarestorage.com`;
    const headers = {
      'content-type': 'application/octet-stream',
      'last-modified': 'Thu, 10 Dec 2026 00:00:00 GMT',
      etag: '"object-etag"',
      'x-amz-meta-private': 'never expose metadata headers',
    };
    const headFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      signedRequest(input, 'HEAD', host, upstreamPath);
      return new Response(null, { headers: { ...headers, 'content-length': '9' } });
    });
    const head = await post(
      PATHS.r2Head,
      { bucket: RUNTIME, key },
      { token, fetchImpl: headFetch }
    );
    expect(head.status).toBe(200);
    expect(InternalReadProxyR2HeadResultSchema.parse(head.body)).toEqual({
      status: 'ok',
      bucket: RUNTIME,
      key,
      size: 9,
      etag: '"object-etag"',
      uploaded: SAMPLE_TIME,
      contentType: headers['content-type'],
      durationMs: expect.any(Number),
    });
    const getFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const { request } = signedRequest(input, 'GET', host, upstreamPath);
      expect(request.headers.get('range')).toBe('bytes=2-5');
      return new Response(Uint8Array.of(0, 128, 255, 7), {
        status: 206,
        headers: { ...headers, 'content-range': 'bytes 2-5/9' },
      });
    });
    const get = await post(
      PATHS.r2Get,
      { bucket: RUNTIME, key, offset: 2, length: 4 },
      { token, fetchImpl: getFetch }
    );
    expect(get.status).toBe(200);
    expect(InternalReadProxyR2GetResultSchema.parse(get.body)).toMatchObject({
      status: 'ok',
      bucket: RUNTIME,
      key,
      size: 9,
      offset: 2,
      length: 4,
      bodyBase64: 'AID/Bw==',
      contentType: headers['content-type'],
    });

    const events = await auditEvents(summary.tokenId);
    expect(events).toHaveLength(5);
    expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
    expect(
      events.find(event => event.type.endsWith('.token.issued'))?.data.attributes.allowedBuckets
    ).toEqual([RUNTIME]);
    for (const operation of ['head', 'get']) {
      const auditPayload = JSON.stringify({
        operation,
        bucket: RUNTIME,
        key,
        ...(operation === 'get' ? { offset: 2, length: 4 } : {}),
      });
      const requestSha256 = await sha256Hex(auditPayload);
      const queries = events.filter(event => event.data.attributes.operation === operation);
      expect(queries.map(event => event.type)).toEqual([
        'ai.kilo.internal_read_proxy.query.admitted',
        'ai.kilo.internal_read_proxy.query.executed',
      ]);
      for (const event of queries) {
        expect(event.data.attributes).toMatchObject({
          target: RUNTIME,
          requestPreview:
            operation === 'head'
              ? `r2.head bucket=${RUNTIME}`
              : `r2.get bucket=${RUNTIME} offset=2 length=4`,
          requestLength: auditPayload.length,
          requestSha256,
        });
      }
    }
    const archived = JSON.stringify(events);
    for (const hidden of [
      token,
      privateFolder,
      marker,
      ACCESS_ID,
      SECRET,
      'AID/Bw==',
      'x-amz-meta-private',
    ]) {
      expect(archived).not.toContain(hidden);
    }
  });

  it('refuses redirects, overlong reads, and inconsistent partial responses', async () => {
    const { token } = await mint([RUNTIME]);
    const list = { bucket: RUNTIME };
    const get = { bucket: RUNTIME, key: 'object', offset: 2, length: 1 };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { location: 'https://redirect.test/' } })
      )
      .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '2097153' } }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '1026' } }))
      .mockResolvedValueOnce(
        new Response('b', { status: 206, headers: { 'content-range': 'bytes 1-1/4' } })
      );
    expect(await post(PATHS.r2List, list, { token, fetchImpl })).toMatchObject({
      status: 503,
      body: { status: 'unavailable' },
    });
    expect(await post(PATHS.r2List, list, { token, fetchImpl })).toEqual({
      status: 413,
      body: { status: 'response_too_large' },
    });
    expect(await post(PATHS.r2Get, get, { token, fetchImpl })).toEqual({
      status: 413,
      body: { status: 'response_too_large' },
    });
    expect(await post(PATHS.r2Get, get, { token, fetchImpl })).toMatchObject({
      status: 503,
      body: { status: 'unavailable' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('caps the serialized listing even when the upstream XML fits', async () => {
    const { token, summary } = await mint([RUNTIME]);
    const contents = Array.from({ length: 1000 }, (_, index) => {
      const key = `${String(index).padStart(3, '0')}${'\\'.repeat(1021)}`;
      return `<Contents><Key>${key}</Key><Size>1</Size><ETag>&quot;object-etag&quot;</ETag><LastModified>${SAMPLE_TIME}</LastModified></Contents>`;
    }).join('');
    const fetchImpl = vi.fn(async () =>
      listResponse(`<IsTruncated>false</IsTruncated>${contents}`)
    );
    const error = { status: 'response_too_large' };
    expect(await post(PATHS.r2List, { bucket: RUNTIME }, { token, fetchImpl })).toEqual({
      status: 413,
      body: error,
    });
    const events = await auditEvents(summary.tokenId);
    expect(
      events.find(event => event.type.endsWith('.query.failed'))?.data.attributes
    ).toMatchObject({
      resultStatus: error.status,
      bytesOut: JSON.stringify(error).length,
    });
  });

  it('slices a short 200 response, handles a 416, and defaults to a 64 KiB range', async () => {
    const { token } = await mint([RUNTIME]);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('abcd'))
      .mockResolvedValueOnce(new Response(null, { status: 416 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const object = { bucket: RUNTIME, key: 'object' };
    const slice = await post(
      PATHS.r2Get,
      { ...object, offset: 2, length: 1 },
      { token, fetchImpl }
    );
    expect(slice).toMatchObject({
      status: 200,
      body: { offset: 2, length: 1, size: 4, bodyBase64: 'Yw==' },
    });
    const offEnd = await post(PATHS.r2Get, { ...object, offset: 10 }, { token, fetchImpl });
    expect(offEnd).toMatchObject({ status: 400, body: { status: 'invalid_request' } });
    const empty = await post(PATHS.r2Get, object, { token, fetchImpl });
    expect(empty).toMatchObject({
      status: 200,
      body: { offset: 0, length: 0, size: 0, bodyBase64: '' },
    });
    const input = fetchImpl.mock.calls[2]?.[0];
    expect(input instanceof Request && input.headers.get('range')).toBe('bytes=0-65535');
  });

  it('accepts a 416 for a zero-byte object only at offset zero', async () => {
    const { token } = await mint([RUNTIME]);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('<Error/>', {
          status: 416,
          headers: { 'content-range': 'bytes */0', 'content-type': 'application/xml' },
        })
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 416, headers: { 'content-range': 'bytes */0' } })
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 416, headers: { 'content-range': 'bytes */9' } })
      );
    const object = { bucket: RUNTIME, key: 'object' };
    const empty = await post(PATHS.r2Get, object, { token, fetchImpl });
    expect(empty.status).toBe(200);
    expect(InternalReadProxyR2GetResultSchema.parse(empty.body)).toMatchObject({
      status: 'ok',
      bucket: RUNTIME,
      key: 'object',
      size: 0,
      offset: 0,
      length: 0,
      bodyBase64: '',
      contentType: 'application/octet-stream',
    });
    for (const offset of [1, 0]) {
      expect(await post(PATHS.r2Get, { ...object, offset }, { token, fetchImpl })).toMatchObject({
        status: 400,
        body: { status: 'invalid_request' },
      });
    }
  });

  it('uses HEAD to verify an empty object when R2 omits Content-Range on 416', async () => {
    const { token } = await mint([RUNTIME]);
    const bucket = RUNTIME;
    const head = (size: string) =>
      new Response(null, { headers: { 'content-length': size, 'content-type': 'text/plain' } });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 416 }))
      .mockResolvedValueOnce(head('0'))
      .mockResolvedValueOnce(new Response(null, { status: 416 }))
      .mockResolvedValueOnce(head('1'));
    const empty = await post(PATHS.r2Get, { bucket, key: 'empty' }, { token, fetchImpl });
    expect(empty.status).toBe(200);
    expect(InternalReadProxyR2GetResultSchema.parse(empty.body)).toMatchObject({
      status: 'ok',
      bucket,
      key: 'empty',
      size: 0,
      offset: 0,
      length: 0,
      bodyBase64: '',
      contentType: 'text/plain',
    });
    const host = `${ACCOUNT}.r2.cloudflarestorage.com`;
    const path = `/${bucket}/empty`;
    const [getCall, headCall] = fetchImpl.mock.calls;
    if (!getCall || !headCall) throw new Error('expected GET followed by HEAD');
    const { request } = signedRequest(getCall[0], 'GET', host, path);
    expect(request.headers.get('range')).toBe('bytes=0-65535');
    const fallback = signedRequest(headCall[0], 'HEAD', host, path);
    expect(fallback.request.headers.has('range')).toBe(false);

    expect(
      await post(PATHS.r2Get, { bucket, key: 'nonempty' }, { token, fetchImpl })
    ).toMatchObject({
      status: 400,
      body: { status: 'invalid_request' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('returns not_configured when the binding or either signing credential is missing', async () => {
    const { token } = await mint([RUNTIME]);
    const fetchImpl = vi.fn();
    const missingSigningSecret = {
      ...configuredEnv,
      STS: { ...configuredEnv.STS, getBundle: async () => bundle(false) },
    };
    for (const workerEnv of [env, missingSigningSecret]) {
      expect(
        await post(PATHS.r2List, { bucket: RUNTIME }, { token, fetchImpl, workerEnv })
      ).toEqual({
        status: 503,
        body: { status: 'not_configured' },
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('includes raw key in R2 requestSha256 while keeping previews redacted', async () => {
    const { token, summary } = await mint([RUNTIME]);
    const { tokenId } = summary;
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': '2', 'content-type': 'text/plain' },
        })
    );
    expect(
      (await post(PATHS.r2Get, { bucket: RUNTIME, key: 'a/secret-1' }, { token, fetchImpl })).status
    ).toBe(200);
    expect(
      (await post(PATHS.r2Get, { bucket: RUNTIME, key: 'a/secret-2' }, { token, fetchImpl })).status
    ).toBe(200);
    const config = readConfig(env);
    const events: AuditEvent[] = [];
    // Admitted events commit in the ledger outbox.
    const rows = await runInDurableObject(tokenLedgerStub(env, config, 'r2'), (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
    );
    for (const row of rows) {
      const parsed = JSON.parse(row.event) as AuditEvent;
      if (
        parsed.type === 'ai.kilo.internal_read_proxy.query.admitted' &&
        parsed.data.attributes?.tokenId === tokenId
      ) {
        events.push(parsed);
      }
    }
    expect(events.length).toBeGreaterThanOrEqual(2);
    const hashes = events.slice(-2).map(e => e.data.attributes?.requestSha256);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(JSON.stringify(events)).not.toContain('secret-1');
    expect(JSON.stringify(events)).not.toContain('secret-2');
  });
});
