import { afterEach, describe, expect, it, vi } from 'vitest';
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';
import { isolatedInferenceBody } from './isolated-repository-inference.js';

function inferenceRequest(messages: unknown[]): Request {
  return new Request('https://example.test/inference', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: ISOLATED_REPOSITORY_MODEL, messages }),
  });
}

function imageSource(source: unknown): Request {
  return inferenceRequest([
    {
      role: 'user',
      content: [{ type: 'image', source }],
    },
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isolatedInferenceBody base64 image validation', () => {
  it.each(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])(
    'accepts %s base64 image sources',
    async mediaType => {
      const source = { type: 'base64', media_type: mediaType, data: 'iVBORw0KGgo=' };
      const body = await isolatedInferenceBody(imageSource(source));
      expect(body).not.toBeNull();
      expect(JSON.parse(body ?? '{}')).toMatchObject({
        messages: [{ content: [{ type: 'image', source }] }],
      });
    }
  );

  it.each([
    ['unsupported media type', { type: 'base64', media_type: 'image/svg+xml', data: 'AAAA' }],
    ['non-image media type', { type: 'base64', media_type: 'application/json', data: 'AAAA' }],
    ['malformed base64 data', { type: 'base64', media_type: 'image/png', data: 'not base64!' }],
    ['empty base64 data', { type: 'base64', media_type: 'image/png', data: '' }],
    ['non-string data', { type: 'base64', media_type: 'image/png', data: 123 }],
    ['non-string media type', { type: 'base64', media_type: 123, data: 'AAAA' }],
    ['url source type', { type: 'url', media_type: 'image/png', data: 'AAAA' }],
    ['missing data key', { type: 'base64', media_type: 'image/png' }],
    ['missing media_type key', { type: 'base64', data: 'AAAA' }],
    [
      'extra source key',
      { type: 'base64', media_type: 'image/png', data: 'AAAA', url: 'https://example.test' },
    ],
  ])('rejects %s', async (_label, source) => {
    expect(await isolatedInferenceBody(imageSource(source))).toBeNull();
  });

  it('preserves data URL image_url validation', async () => {
    const valid = await isolatedInferenceBody(
      inferenceRequest([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
        },
      ])
    );
    expect(valid).not.toBeNull();

    const invalid = await isolatedInferenceBody(
      inferenceRequest([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,AAAA' } }],
        },
      ])
    );
    expect(invalid).toBeNull();
  });

  it('validates base64 source fields without assembling a data URL', async () => {
    const payload = 'A'.repeat(256);
    const seen: string[] = [];
    const originalTest = RegExp.prototype.test;
    vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, value: unknown) {
      if (typeof value === 'string') seen.push(value);
      return originalTest.call(this, value as string);
    });

    const body = await isolatedInferenceBody(
      imageSource({ type: 'base64', media_type: 'image/png', data: payload })
    );

    expect(body).not.toBeNull();
    expect(seen).toContain(payload);
    expect(seen.some(value => value.startsWith('data:image/'))).toBe(false);
  });
});
