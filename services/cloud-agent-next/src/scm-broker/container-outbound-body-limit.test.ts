import { describe, expect, it } from 'vitest';
import {
  CONTAINER_OUTBOUND_REQUEST_BODY_LIMIT_BYTES,
  containerOutboundBodyLimitCause,
  containerOutboundBodyLimitResponse,
  countForwardedRequestBodyBytes,
  declaredRequestBodyBytes,
  isManagedReceivePackPost,
} from './container-outbound-body-limit.js';

const LIMIT_BYTES = 104_857_600;

describe('container outbound request-body limit', () => {
  it('names Cloudflare 100 MiB default', () => {
    expect(CONTAINER_OUTBOUND_REQUEST_BODY_LIMIT_BYTES).toBe(LIMIT_BYTES);
  });

  it('reads the declared Content-Length and ignores absent or malformed values', () => {
    const withLength = new Request('https://github.com/o/r.git/git-receive-pack', {
      method: 'POST',
      headers: { 'Content-Length': String(LIMIT_BYTES + 1) },
      body: 'synthetic-pack',
    });
    const malformed = new Request('https://github.com/o/r.git/git-receive-pack', {
      method: 'POST',
      headers: { 'Content-Length': 'not-a-count' },
      body: 'synthetic-pack',
    });
    expect(declaredRequestBodyBytes(withLength)).toBe(LIMIT_BYTES + 1);
    expect(declaredRequestBodyBytes(malformed)).toBeNull();
    expect(
      declaredRequestBodyBytes(new Request('https://github.com/o/r.git/info/refs'))
    ).toBeNull();
  });

  it('selects only a receive-pack POST for the push classification', () => {
    const post = (url: string) => new Request(url, { method: 'POST', body: 'synthetic' });
    expect(isManagedReceivePackPost(post('https://github.com/o/r.git/git-receive-pack'))).toBe(
      true
    );
    expect(isManagedReceivePackPost(post('https://gitlab.com/o/r.git/git-receive-pack'))).toBe(
      true
    );
    expect(isManagedReceivePackPost(post('https://bitbucket.org/o/r.git/git-receive-pack'))).toBe(
      true
    );
    expect(
      isManagedReceivePackPost(new Request('https://github.com/o/r.git/git-receive-pack'))
    ).toBe(false);
    expect(
      isManagedReceivePackPost(
        new Request('https://github.com/o/r.git/info/refs?service=git-receive-pack')
      )
    ).toBe(false);
    expect(isManagedReceivePackPost(post('https://github.com/o/r.git/git-upload-pack'))).toBe(
      false
    );
    expect(
      isManagedReceivePackPost(post('https://github.com/o/r.git/info/lfs/objects/batch'))
    ).toBe(false);
  });

  it('counts the bytes handed to the upstream request without changing them', async () => {
    const request = new Request('https://github.com/o/r.git/git-receive-pack', {
      method: 'POST',
      body: 'synthetic-pack',
    });
    const counted = countForwardedRequestBodyBytes(request);
    expect(counted).toBeDefined();
    await expect(counted?.request.text()).resolves.toBe('synthetic-pack');
    expect(counted?.forwardedBodyBytes()).toBe('synthetic-pack'.length);
    expect(
      countForwardedRequestBodyBytes(new Request('https://github.com/o/r.git/info/refs'))
    ).toBe(undefined);
  });

  it('classifies an observed 413 whose declared length exceeds the limit', () => {
    expect(
      containerOutboundBodyLimitCause(413, LIMIT_BYTES, {
        declaredBodyBytes: LIMIT_BYTES + 1,
        forwardedBodyBytes: 0,
      })
    ).toEqual({
      bodyLimitBytes: LIMIT_BYTES,
      declaredBodyBytes: LIMIT_BYTES + 1,
      forwardedBodyBytes: 0,
    });
  });

  it('classifies an observed 413 whose streamed body reached the limit', () => {
    expect(
      containerOutboundBodyLimitCause(413, LIMIT_BYTES, {
        declaredBodyBytes: null,
        forwardedBodyBytes: LIMIT_BYTES,
      })
    ).toEqual({
      bodyLimitBytes: LIMIT_BYTES,
      declaredBodyBytes: null,
      forwardedBodyBytes: LIMIT_BYTES,
    });
  });

  it('keeps a 413 without byte evidence on the shared upstream cause', () => {
    expect(
      containerOutboundBodyLimitCause(413, LIMIT_BYTES, {
        declaredBodyBytes: LIMIT_BYTES,
        forwardedBodyBytes: LIMIT_BYTES - 1,
      })
    ).toBeUndefined();
    expect(
      containerOutboundBodyLimitCause(413, LIMIT_BYTES, {
        declaredBodyBytes: null,
        forwardedBodyBytes: 0,
      })
    ).toBeUndefined();
  });

  it('never classifies another status', () => {
    expect(
      containerOutboundBodyLimitCause(500, LIMIT_BYTES, {
        declaredBodyBytes: LIMIT_BYTES + 1,
        forwardedBodyBytes: LIMIT_BYTES,
      })
    ).toBeUndefined();
  });

  it('answers 413 with the limit and the remedy in the body', async () => {
    const response = containerOutboundBodyLimitResponse(LIMIT_BYTES);
    expect(response.status).toBe(413);
    const body = await response.text();
    expect(body).toContain(`${LIMIT_BYTES} bytes (100 MiB)`);
    expect(body).toContain('Push in smaller commit batches');
  });
});
