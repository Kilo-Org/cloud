import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ISOLATED_REPOSITORY_MODEL,
  isolatedRepositoryInferenceOperation,
} from '../kilo/isolated-repository-gateway.js';
import { isolatedInferenceBody } from './isolated-repository-inference.js';

describe('isolatedRepositoryInferenceOperation', () => {
  it('accepts only agent-normalized allowed operations', () => {
    expect(isolatedRepositoryInferenceOperation('/api/v1/chat/completions')).toBe(
      'chat/completions'
    );
    expect(isolatedRepositoryInferenceOperation('/api/v1/messages')).toBe('messages');
    expect(isolatedRepositoryInferenceOperation('/api/v1/responses')).toBe('responses');
    for (const path of [
      '/api/v1/isolated/messages',
      '/api/v1/embeddings',
      '/api/v1/messages/',
      '/api/v1/messages?stream=true',
    ]) {
      expect(isolatedRepositoryInferenceOperation(path)).toBeNull();
    }
  });
});

function inferenceRequest(content: unknown): Request {
  return new Request('https://example.test/api/isolated-repository-inference', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ISOLATED_REPOSITORY_MODEL,
      messages: [{ role: 'user', content }],
    }),
  });
}

function imageSource(mediaType: string, data: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data, ...extra },
  };
}

describe('isolatedInferenceBody image source validation', () => {
  const originalRegExpTest = RegExp.prototype.test;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts base64 image sources for every allowed media type', async () => {
    for (const mediaType of ['image/jpeg', 'image/png', 'image/gif', 'image/webp']) {
      const body = await isolatedInferenceBody(
        inferenceRequest(imageSource(mediaType, 'aGVsbG8='))
      );
      expect(body).not.toBeNull();
    }
  });

  it('rejects unsupported media types, malformed data, and extra source keys', async () => {
    for (const invalid of [
      imageSource('image/svg+xml', 'aGVsbG8='),
      imageSource('text/plain', 'aGVsbG8='),
      imageSource('image/png', 'not base64!'),
      imageSource('image/png', ''),
      imageSource('image/png', 'aGVsbG8=', { url: 'https://example.com/image.png' }),
      { type: 'image', source: { type: 'url', media_type: 'image/png', data: 'aGVsbG8=' } },
    ]) {
      expect(await isolatedInferenceBody(inferenceRequest(invalid))).toBeNull();
    }
  });

  it('preserves image_url data URL media type and character rules', async () => {
    expect(
      await isolatedInferenceBody(
        inferenceRequest({
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,aGVsbG8=' },
        })
      )
    ).not.toBeNull();
    for (const url of [
      'data:image/svg+xml;base64,aGVsbG8=',
      'data:text/plain;base64,aGVsbG8=',
      'https://example.com/image.png',
      'data:image/png;base64,not base64!',
    ]) {
      expect(
        await isolatedInferenceBody(inferenceRequest({ type: 'image_url', image_url: { url } }))
      ).toBeNull();
    }
  });

  it('validates a multi-megabyte base64 image within the request body cap', async () => {
    const data = 'A'.repeat(3 * 1024 * 1024);
    const body = await isolatedInferenceBody(inferenceRequest(imageSource('image/png', data)));
    expect(body).not.toBeNull();
  });

  it('checks source media type and payload without reconstructing a data URL for regex matching', async () => {
    const data = 'A'.repeat(1024 * 1024);
    const testedLengths: number[] = [];
    vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (
      this: RegExp,
      input: string
    ): boolean {
      if (typeof input === 'string') testedLengths.push(input.length);
      return originalRegExpTest.call(this, input);
    });

    const body = await isolatedInferenceBody(inferenceRequest(imageSource('image/png', data)));

    expect(body).not.toBeNull();
    expect(testedLengths.length).toBeGreaterThan(0);
    expect(Math.max(...testedLengths)).toBeLessThanOrEqual(data.length);
  });

  it('checks an image_url payload without matching the full data URL', async () => {
    const data = 'A'.repeat(1024 * 1024);
    const testedLengths: number[] = [];
    vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (
      this: RegExp,
      input: string
    ): boolean {
      if (typeof input === 'string') testedLengths.push(input.length);
      return originalRegExpTest.call(this, input);
    });

    const body = await isolatedInferenceBody(
      inferenceRequest({
        type: 'image_url',
        image_url: { url: `data:image/webp;base64,${data}` },
      })
    );

    expect(body).not.toBeNull();
    expect(testedLengths.length).toBeGreaterThan(0);
    expect(Math.max(...testedLengths)).toBeLessThanOrEqual(data.length);
  });
});
