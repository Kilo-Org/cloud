import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import { registerControlLogRoutes } from './log-routes.js';
import { mintControlLogUploadGrant } from './sandbox-transfer-grant.js';

const logging = vi.hoisted(() => {
  const calls: Record<string, unknown>[] = [];
  const logger = {
    withTags: vi.fn(() => logger),
    withFields: vi.fn((fields: Record<string, unknown>) => {
      calls.push(fields);
      return logger;
    }),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { logger, calls };
});
vi.mock('../logger.js', () => ({ logger: logging.logger }));

function rejectionReasons(): unknown[] {
  return logging.calls
    .filter(fields => fields.logTag === 'control_log_upload')
    .map(fields => fields.reason);
}

const secret = 'test-secret';
const identity = {
  sandboxId: 'sandbox_logs',
  allocationId: 'allocation_logs',
  wrapperInstanceId: crypto.randomUUID(),
};
const batchId = crypto.randomUUID();

function fixture() {
  const isLogUploadAuthorized = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const reserveLogUpload = vi.fn().mockResolvedValue('admitted');
  const getByName = vi.fn(() => ({ isLogUploadAuthorized, reserveLogUpload }));
  const put = vi.fn();
  const env = {
    NEXTAUTH_SECRET: secret,
    SANDBOX_CONTROL: { getByName },
    R2_BUCKET: { put },
  } as unknown as Env;
  const app = new Hono<HonoContext>();
  registerControlLogRoutes(app);
  function upload(grant = mintControlLogUploadGrant(identity, secret)) {
    return app.request(
      `http://worker.test/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/files.tar.gz`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${grant}`, 'Content-Type': 'application/gzip' },
        body: 'synthetic archive',
      },
      env
    );
  }
  return { isLogUploadAuthorized, reserveLogUpload, getByName, put, upload, app, env };
}

afterEach(() => {
  vi.useRealTimers();
  logging.calls.length = 0;
});

describe('control log authorization failures', () => {
  it.each(['admission', 'storage'] as const)(
    'fails closed when %s authorization fails',
    async at => {
      const f = fixture();
      if (at === 'storage') f.isLogUploadAuthorized.mockResolvedValueOnce(true);
      f.isLogUploadAuthorized.mockRejectedValueOnce(new Error('allocation unavailable'));
      const response = await f.upload();
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('Log authorization unavailable');
      expect(f.put).not.toHaveBeenCalled();
      expect(rejectionReasons()).toEqual(['admission_unavailable']);
      expect(JSON.stringify(logging.calls)).not.toContain('synthetic archive');
    }
  );

  it('logs quota_unavailable when the reservation RPC fails', async () => {
    const f = fixture();
    f.reserveLogUpload.mockRejectedValueOnce(new Error('reservation unavailable'));
    const response = await f.upload();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Log quota unavailable');
    expect(f.put).not.toHaveBeenCalled();
    expect(rejectionReasons()).toEqual(['quota_unavailable']);
  });

  it('fails closed on an unknown reservation answer', async () => {
    const f = fixture();
    f.reserveLogUpload.mockResolvedValueOnce('unexpected');
    const response = await f.upload();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Log quota unavailable');
    expect(f.put).not.toHaveBeenCalled();
    expect(rejectionReasons()).toEqual(['reservation_unknown']);
  });

  it.each(['archive', 'batch'] as const)(
    'logs storage_unavailable for a failed %s write',
    async kind => {
      const f = fixture();
      f.put.mockRejectedValueOnce(new Error('bucket unavailable (10001)'));
      const response =
        kind === 'archive'
          ? await f.upload()
          : await f.app.request(
              `http://worker.test/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/${batchId}`,
              {
                method: 'PUT',
                headers: {
                  Authorization: `Bearer ${mintControlLogUploadGrant(identity, secret)}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  version: 1,
                  sequence: 0,
                  droppedRecords: 0,
                  records: [
                    { timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } },
                  ],
                }),
              },
              f.env
            );
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('Log storage unavailable');
      expect(rejectionReasons()).toEqual(['storage_unavailable']);
      expect(logging.logger.withTags).toHaveBeenCalledWith({ path: 'control-log-upload' });
      expect(logging.calls).toContainEqual(
        expect.objectContaining({ kind, reason: 'r2_10001', errorCode: 10001 })
      );
    }
  );

  it('records the grant rejection reason without any credential', async () => {
    const f = fixture();
    const response = await f.upload('invalid-grant');
    expect(response.status).toBe(401);
    expect(rejectionReasons()).toEqual(['grant']);
    expect(JSON.stringify(logging.calls)).not.toContain('invalid-grant');
  });

  it('bounds an unavailable allocation read', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.isLogUploadAuthorized.mockReturnValue(new Promise(() => {}));
    const response = f.upload();
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await response).status).toBe(503);
    expect(f.put).not.toHaveBeenCalled();
  });

  it('uses bounded native retries and refuses an allocation read that still fails', async () => {
    const f = fixture();
    f.isLogUploadAuthorized.mockRejectedValueOnce(
      Object.assign(new Error('transient allocation error'), { retryable: true })
    );
    const response = await f.upload();
    expect(response.status).toBe(503);
    expect(f.getByName).toHaveBeenCalledExactlyOnceWith(identity.sandboxId, {
      retry: { timeoutMs: expect.any(Number) },
    });
    expect(f.isLogUploadAuthorized).toHaveBeenCalledOnce();
    expect(f.put).not.toHaveBeenCalled();
    expect(rejectionReasons()).toEqual(['admission_unavailable']);
  });

  it.each([
    'invalid-grant',
    mintControlLogUploadGrant({ ...identity, allocationId: 'another-allocation' }, secret),
  ])('rejects invalid or mismatched grants before resolving an allocation', async grant => {
    const f = fixture();
    const response = await f.upload(grant);
    expect([401, 403]).toContain(response.status);
    expect(f.getByName).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
  });
});

describe('upload quota admission precedes buffering', () => {
  const endpoints = [
    ['files.tar.gz', 'application/gzip', 'archive'],
    [batchId, 'application/json', 'batch'],
  ] as const;
  const url = (suffix: string) =>
    `http://worker.test/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/${suffix}`;
  const headers = (type: string) => ({
    Authorization: `Bearer ${mintControlLogUploadGrant(identity, secret)}`,
    'Content-Type': type,
  });
  it.each(endpoints)('rejects exhausted quota without reading %s', async (suffix, type) => {
    const f = fixture();
    f.reserveLogUpload.mockResolvedValue('rate_exhausted');
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
      controller.close()
    );
    const body = new ReadableStream({ pull }, { highWaterMark: 0 });
    const request = new Request(url(suffix), {
      method: 'PUT',
      headers: headers(type),
      body,
      duplex: 'half',
    } as RequestInit);
    const response = await f.app.request(request, undefined, f.env);
    expect(response.status).toBe(429);
    expect(await response.text()).toBe('Log upload rate exceeded');
    expect(pull).not.toHaveBeenCalled();
    expect(f.reserveLogUpload).toHaveBeenCalledOnce();
    expect(f.put).not.toHaveBeenCalled();
  });
  it.each(endpoints)(
    'distinguishes an inactive allocation from rate exhaustion for %s',
    async (suffix, type) => {
      const f = fixture();
      f.reserveLogUpload.mockResolvedValue('inactive');
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
        controller.close()
      );
      const body = new ReadableStream({ pull }, { highWaterMark: 0 });
      const response = await f.app.request(
        new Request(url(suffix), {
          method: 'PUT',
          headers: headers(type),
          body,
          duplex: 'half',
        } as RequestInit),
        undefined,
        f.env
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('Log allocation inactive');
      expect(pull).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
    }
  );
  it.each(endpoints)('charges a streamed overflow attempt for %s', async (suffix, type, kind) => {
    const f = fixture();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          expect(f.reserveLogUpload).toHaveBeenCalledOnce();
          controller.enqueue(new Uint8Array([1, 2]));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const request = new Request(url(suffix), {
      method: 'PUT',
      headers: { ...headers(type), 'Content-Length': '1' },
      body,
      duplex: 'half',
    } as RequestInit);
    const response = await f.app.request(request, undefined, f.env);
    expect(response.status).toBe(413);
    expect(f.reserveLogUpload).toHaveBeenCalledWith(identity, 1, kind);
    expect(f.put).not.toHaveBeenCalled();
  });
  it('charges a stalled upload before its read deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const request = new Request(url('files.tar.gz'), {
      method: 'PUT',
      headers: { ...headers('application/gzip'), 'Content-Length': '1' },
      body: new ReadableStream(),
      duplex: 'half',
    } as RequestInit);
    const pending = f.app.request(request, undefined, f.env);
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await pending).status).toBe(408);
    expect(f.reserveLogUpload).toHaveBeenCalledWith(identity, 1, 'archive');
    expect(f.put).not.toHaveBeenCalled();
  });
});

describe('upload rejection reasons at the route owner', () => {
  const grant = mintControlLogUploadGrant(identity, secret);
  const url = (suffix: string) =>
    `http://worker.test/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/${suffix}`;
  const stream = (chunks: Uint8Array[] = []) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
    });

  it.each([
    ['a wrong content type', batchId, { 'Content-Type': 'text/plain' }, '{}', 415, 'content_type'],
    [
      'a compressed body',
      batchId,
      { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      '{}',
      415,
      'content_encoding',
    ],
    [
      'an invalid declared length',
      batchId,
      { 'Content-Type': 'application/json', 'Content-Length': 'x' },
      undefined,
      400,
      'content_length',
    ],
    [
      'a malformed batch',
      batchId,
      { 'Content-Type': 'application/json' },
      '{',
      400,
      'body_invalid',
    ],
    [
      'an empty body',
      'files.tar.gz',
      { 'Content-Type': 'application/gzip' },
      undefined,
      400,
      'missing_body',
    ],
    [
      'an invalid log identity',
      'not-a-log-id',
      { 'Content-Type': 'application/json' },
      '{}',
      400,
      'log_identity',
    ],
  ] as const)(
    'logs %s with only status and reason',
    async (_name, suffix, headers, text, status, reason) => {
      const f = fixture();
      const response = await f.app.request(
        new Request(url(suffix), {
          method: 'PUT',
          headers: { Authorization: `Bearer ${grant}`, ...headers },
          body: text === undefined ? stream() : text,
          ...(text === undefined ? { duplex: 'half' } : {}),
        } as RequestInit),
        undefined,
        f.env
      );
      expect(response.status).toBe(status);
      expect(rejectionReasons()).toEqual([reason]);
      expect(logging.calls.filter(fields => fields.logTag === 'control_log_upload')).toEqual([
        { logTag: 'control_log_upload', status, reason },
      ]);
      expect(f.put).not.toHaveBeenCalled();
    }
  );

  it('logs a streamed overflow as body_too_large without the body', async () => {
    const f = fixture();
    const response = await f.app.request(
      new Request(url(batchId), {
        method: 'PUT',
        headers: { Authorization: `Bearer ${grant}`, 'Content-Type': 'application/json' },
        body: stream([new Uint8Array(256 * 1024), new Uint8Array(1)]),
        duplex: 'half',
      } as RequestInit),
      undefined,
      f.env
    );
    expect(response.status).toBe(413);
    expect(rejectionReasons()).toEqual(['body_too_large']);
    expect(f.put).not.toHaveBeenCalled();
  });

  it('logs the route-owned reasons without the grant or a body', async () => {
    const f = fixture();
    await f.upload('invalid-grant');
    f.isLogUploadAuthorized.mockRejectedValueOnce(new Error('allocation unavailable'));
    await f.upload();
    const serialized = JSON.stringify(logging.calls);
    expect(serialized).not.toContain('invalid-grant');
    expect(serialized).not.toContain('synthetic archive');
    for (const fields of logging.calls) {
      expect(Object.keys(fields).sort()).toEqual(['logTag', 'reason', 'status']);
    }
  });
});
