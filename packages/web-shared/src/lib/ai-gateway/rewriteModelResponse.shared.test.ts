import { beforeEach, describe, test, expect, jest } from '@jest/globals';
import {
  forwardErrorResponse,
  rewriteErrorBodyIds,
  rewriteJsonResponse,
  rewriteResponseMetadata,
  type RequestLogCapture,
  type ResponseUsageContext,
  type ResponseMetadata,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';

function params(response: Response, mutate: (body: { value?: number }) => void) {
  const capture: RequestLogCapture = {
    setGenerationId: jest.fn(),
    setBody: jest.fn(),
    setReadError: jest.fn(),
  };
  return {
    capture,
    args: {
      response,
      headers: new Headers({ 'content-type': 'application/json', 'x-test': 'kept' }),
      vercelRequestId: null,
      capture,
      reasoningEffort: null,
      mutate,
    },
  };
}

function jsonResponse(text: string, init: ResponseInit = {}) {
  return new Response(text, {
    status: 201,
    statusText: 'Created',
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('rewriteJsonResponse', () => {
  test('returns the mutated body with the upstream status and the given headers', async () => {
    const { args, capture } = params(jsonResponse('{"value":1}'), body => {
      body.value = 2;
    });

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(result.statusText).toBe('Created');
    expect(result.headers.get('x-test')).toBe('kept');
    expect(await result.json()).toEqual({ value: 2 });
    expect(capture.setBody).toHaveBeenCalledWith('{"value":1}');
  });

  test.each(['not-json{', ''])('passes the invalid JSON body %j through', async text => {
    const mutate = jest.fn();
    const { args } = params(jsonResponse(text), mutate);

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(await result.text()).toBe(text);
    expect(mutate).not.toHaveBeenCalled();
  });

  test.each(['null', '[{"value":1}]', '"text"', '7', 'false'])(
    'passes the non-object JSON body %s through without mutating it',
    async text => {
      const mutate = jest.fn();
      const { args } = params(jsonResponse(text), mutate);

      const result = await rewriteJsonResponse(args);

      expect(result.status).toBe(201);
      expect(await result.text()).toBe(text);
      expect(mutate).not.toHaveBeenCalled();
    }
  );

  test('ignores a throwing onJsonResponse capture hook', async () => {
    const { args, capture } = params(jsonResponse('{"value":1}'), body => {
      body.value = 2;
    });
    capture.onJsonResponse = () => {
      throw new Error('capture hook failed');
    };

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ value: 2 });
    expect(capture.setBody).toHaveBeenCalledWith('{"value":1}');
  });

  test('returns the read-error response and settles the capture when the body times out', async () => {
    const error = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });
    const mutate = jest.fn();
    const { args, capture } = params(
      new Response(body, { headers: { 'content-type': 'application/json' } }),
      mutate
    );

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(503);
    expect((await result.json()).error_type).toBe('timeout');
    expect(capture.setReadError).toHaveBeenCalledWith(error);
    expect(capture.setBody).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe('rewriteErrorBodyIds', () => {
  const upstreamIds: string[] = [];
  const ids = {
    usageId: '019e0000-0000-7000-8000-000000000001',
    onUpstreamId: (id: string) => upstreamIds.push(id),
  };

  beforeEach(() => {
    upstreamIds.length = 0;
  });

  test('replaces the id and drops the Vercel copies of it', () => {
    const body = {
      id: 'gen-upstream',
      generationId: 'gen-upstream',
      provider_metadata: { gateway: { generationId: 'gen-upstream' } },
      providerMetadata: { gateway: { generationId: 'gen-upstream' } },
      error: { message: 'nope' },
    };
    rewriteErrorBodyIds(body, ids);
    expect(body).toEqual({ id: ids.usageId, error: { message: 'nope' } });
    expect(upstreamIds).toEqual(['gen-upstream']);
  });

  test.each([
    ['provider_metadata', { provider_metadata: { gateway: { generationId: 'gen-vercel' } } }],
    ['providerMetadata', { providerMetadata: { gateway: { generationId: 'gen-vercel' } } }],
    ['generationId', { generationId: 'gen-vercel' }],
  ])('archives the id of %s when the body has no id, and adds none', (_name, fields) => {
    const body = { error: { message: 'nope' }, ...fields };
    rewriteErrorBodyIds(body, ids);
    expect(body).toEqual({ error: { message: 'nope' } });
    expect(upstreamIds).toEqual(['gen-vercel']);
  });

  test('prefers the top-level id over the metadata id', () => {
    rewriteErrorBodyIds(
      { id: 'gen-top', provider_metadata: { gateway: { generationId: 'gen-vercel' } } },
      ids
    );
    expect(upstreamIds).toEqual(['gen-top']);
  });

  test.each([{}, { provider_metadata: 'x' }, { provider_metadata: { gateway: null } }])(
    'archives nothing for %j',
    fields => {
      const body = { ...fields };
      rewriteErrorBodyIds(body, ids);
      expect(body).toEqual({});
      expect(upstreamIds).toEqual([]);
    }
  );
});

describe('forwardErrorResponse', () => {
  const ids = { usageId: 'usage-id', onUpstreamId: jest.fn() };

  test('removes the upstream id copies of a JSON error body, keeping status and headers', async () => {
    const forwarded = await forwardErrorResponse(
      new Response(
        JSON.stringify({
          id: 'gen-upstream',
          generationId: 'gen-upstream',
          provider_metadata: { gateway: { generationId: 'gen-upstream' } },
          error: 'nope',
        }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3' } }
      ),
      ids
    );
    expect(forwarded.status).toBe(429);
    expect(forwarded.headers.get('retry-after')).toBe('3');
    expect(await forwarded.json()).toEqual({ id: 'usage-id', error: 'nope' });
  });

  test('passes a body that is not a JSON object through', async () => {
    const forwarded = await forwardErrorResponse(
      new Response('[{"generationId":"gen"}]', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
      ids
    );
    expect(await forwarded.text()).toBe('[{"generationId":"gen"}]');
  });
});

describe('rewriteResponseMetadata', () => {
  const context = {
    requested_model: 'openai/gpt-5',
    provider: 'openrouter',
    api_kind: 'chat_completions',
    is_free: false,
    user_byok: false,
    pricing: null,
  } satisfies ResponseUsageContext;

  test.each([
    ['provider_metadata', { provider_metadata: { gateway: { cost: '0.25' } } }],
    ['providerMetadata', { providerMetadata: { gateway: { cost: '0.25' } } }],
  ] as const)(
    'strips the %s metadata and generationId, rewrites the model, and does not log',
    (_name, fields) => {
      const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        const value: ResponseMetadata = {
          model: 'upstream/model',
          generationId: 'gen-upstream',
          ...fields,
        };

        rewriteResponseMetadata(value, context);

        expect(value).toEqual({ model: context.requested_model });
        expect(debug).not.toHaveBeenCalled();
      } finally {
        debug.mockRestore();
      }
    }
  );

  test('keeps an exempt model while stripping provider metadata and generationId', () => {
    const value: ResponseMetadata = {
      model: 'upstream/model',
      generationId: 'gen-upstream',
      provider_metadata: { gateway: { cost: '0.25' } },
      providerMetadata: { gateway: { cost: '0.25' } },
    };

    rewriteResponseMetadata(value, { ...context, requested_model: 'openrouter/auto' });

    expect(value).toEqual({ model: 'upstream/model' });
  });
});
