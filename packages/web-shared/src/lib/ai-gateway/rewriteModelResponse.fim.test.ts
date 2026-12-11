import { beforeEach, describe, expect, test } from '@jest/globals';
import { rewriteModelResponse_Fim } from './rewriteModelResponse.fim';

const upstreamIds: string[] = [];
const responseIds = {
  usageId: '019e0000-0000-7000-8000-000000000001',
  onUpstreamId: (id: string) => upstreamIds.push(id),
};

beforeEach(() => {
  upstreamIds.length = 0;
});

function stream(body: string, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

describe('rewriteModelResponse_Fim', () => {
  test('replaces the id of a JSON body and keeps the status and forwarded headers', async () => {
    const rewritten = await rewriteModelResponse_Fim({
      response: new Response(JSON.stringify({ id: 'cmpl-1', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-internal': 'dropped' },
      }),
      responseIds,
    });
    expect(rewritten.status).toBe(200);
    expect(rewritten.headers.get('content-type')).toContain('application/json');
    expect(rewritten.headers.has('x-internal')).toBe(false);
    expect(await rewritten.json()).toEqual({ id: responseIds.usageId, choices: [] });
    expect(upstreamIds).toEqual(['cmpl-1']);
  });

  test.each([
    ['an array', '[{"id":"cmpl-1"}]'],
    ['a string', '"cmpl-1"'],
    ['invalid JSON', '{"id":'],
  ])('passes %s JSON body through', async (_name, body) => {
    const rewritten = await rewriteModelResponse_Fim({
      response: new Response(body, { headers: { 'content-type': 'application/json' } }),
      responseIds,
    });
    expect(await rewritten.text()).toBe(body);
    expect(upstreamIds).toEqual([]);
  });

  test.each([
    ['an error JSON body without an id', Response.json({ error: 'x' }, { status: 500 })],
    [
      'another content type',
      new Response('{"id":"cmpl-1"}', { headers: { 'content-type': 'text/plain' } }),
    ],
  ])('passes %s through', async (_name, response) => {
    const expected = await response.clone().text();
    const rewritten = await rewriteModelResponse_Fim({ response, responseIds });
    expect(rewritten.status).toBe(response.status);
    expect(await rewritten.text()).toBe(expected);
    expect(upstreamIds).toEqual([]);
  });

  test('drops the Vercel copies of the id from an error JSON body', async () => {
    const rewritten = await rewriteModelResponse_Fim({
      response: Response.json(
        {
          generationId: 'gen-vercel',
          provider_metadata: { gateway: { generationId: 'gen-vercel' } },
          error: { message: 'x' },
        },
        { status: 429 }
      ),
      responseIds,
    });
    expect(await rewritten.json()).toEqual({ error: { message: 'x' } });
    expect(upstreamIds).toEqual(['gen-vercel']);
  });

  test('rewrites the events of an error stream, keeping status and headers', async () => {
    const response = stream(
      ': keep-alive\n\n' +
        'event: error\ndata: {"id":"cmpl-1","generationId":"gen-vercel","error":{"message":"x"}}\n\n' +
        'data: [DONE]\n\n',
      429
    );
    response.headers.set('retry-after', '3');
    const rewritten = await rewriteModelResponse_Fim({ response, responseIds });
    expect(rewritten.status).toBe(429);
    expect(rewritten.headers.get('retry-after')).toBe('3');
    expect(rewritten.headers.get('content-type')).toContain('text/event-stream');
    expect(await rewritten.text()).toBe(
      ': KILO PROCESSING\n\n' +
        `event: error\ndata: {"id":"${responseIds.usageId}","error":{"message":"x"}}\n\n` +
        'data: [DONE]\n\n'
    );
    expect(upstreamIds).toEqual(['cmpl-1']);
  });

  test('replaces only the id of an error JSON body', async () => {
    const rewritten = await rewriteModelResponse_Fim({
      response: Response.json({ id: 'cmpl-1', error: { message: 'x' } }, { status: 429 }),
      responseIds,
    });
    expect(rewritten.status).toBe(429);
    expect(await rewritten.json()).toEqual({ id: responseIds.usageId, error: { message: 'x' } });
    expect(upstreamIds).toEqual(['cmpl-1']);
  });

  test('forwards a last stream event that has no trailing blank line', async () => {
    const rewritten = await rewriteModelResponse_Fim({
      response: stream('data: {"id":"cmpl-1","n":1}\n\ndata: {"id":"cmpl-1","n":2}'),
      responseIds,
    });
    expect(await rewritten.text()).toBe(
      `data: {"id":"${responseIds.usageId}","n":1}\n\n` +
        `data: {"id":"${responseIds.usageId}","n":2}\n\n`
    );
  });

  test('rewrites stream events, keeping event lines, multi-line data and the end marker', async () => {
    const rewritten = await rewriteModelResponse_Fim({
      response: stream(
        'event: chunk\ndata: {"id":"cmpl-1","n":1}\n\n' +
          'data: {"id":"cmpl-1","n":2}\n\n' +
          'data: {"n":3}\n\n' +
          'data: [1,2]\n\n' +
          'data: line one\ndata: line two\n\n' +
          'data: [DONE]\n\n'
      ),
      responseIds,
    });
    expect(await rewritten.text()).toBe(
      `event: chunk\ndata: {"id":"${responseIds.usageId}","n":1}\n\n` +
        `data: {"id":"${responseIds.usageId}","n":2}\n\n` +
        'data: {"n":3}\n\n' +
        'data: [1,2]\n\n' +
        'data: line one\ndata: line two\n\n' +
        'data: [DONE]\n\n'
    );
    expect(upstreamIds).toEqual(['cmpl-1', 'cmpl-1']);
  });
});
