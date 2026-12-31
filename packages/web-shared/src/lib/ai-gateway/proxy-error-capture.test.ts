import { describe, it, expect, beforeEach } from '@jest/globals';
import { after } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { applyUpstreamErrorPolicy } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-policy';
import { captureProxyError } from './proxy-error-capture';

// `captureProxyError` schedules its reporting through `next/server`'s
// `after()` post-response hook, which only works in a request context. Replace
// it with an immediate invocation so the test can await the work synchronously.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn((work: Promise<unknown> | (() => Promise<unknown>)) => {
    void (typeof work === 'function' ? work() : work);
  }),
}));

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

const mockedErrorExceptInTest = jest.fn();
const mockedWarnExceptInTest = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  errorExceptInTest: (...args: unknown[]) => mockedErrorExceptInTest(...args),
  warnExceptInTest: (...args: unknown[]) => mockedWarnExceptInTest(...args),
}));

describe('captureProxyError', () => {
  beforeEach(() => {
    mockedErrorExceptInTest.mockClear();
    mockedWarnExceptInTest.mockClear();
    jest.mocked(captureMessage).mockClear();
    jest.mocked(captureException).mockClear();
  });

  async function capturedErrorData() {
    for (
      let attempt = 0;
      attempt < 20 && mockedErrorExceptInTest.mock.calls.length === 0;
      attempt++
    ) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(mockedErrorExceptInTest).toHaveBeenCalledTimes(1);
    return mockedErrorExceptInTest.mock.calls[0][1] as Record<string, unknown>;
  }

  async function capturedWarnData() {
    for (
      let attempt = 0;
      attempt < 20 && mockedWarnExceptInTest.mock.calls.length === 0;
      attempt++
    ) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(mockedWarnExceptInTest).toHaveBeenCalledTimes(1);
    return mockedWarnExceptInTest.mock.calls[0][1] as Record<string, unknown>;
  }

  it.each([400, 401, 402, 403, 404, 429])(
    'logs untracked upstream %s at warn level without cloning the response body',
    async status => {
      const response = Response.json({ error: 'upstream rejected request' }, { status });
      const cloneSpy = jest.spyOn(response, 'clone');

      const replacement = await applyUpstreamErrorPolicy({
        response,
        providerId: 'openrouter',
        isUserByok: true,
        user: { id: 'synthetic-user' },
        request: { model: 'vendor/model', messages: [{ role: 'user', content: 'synthetic' }] },
        organizationId: undefined,
        model: 'vendor/model',
      });

      const data = await capturedWarnData();
      expect(data).toMatchObject({
        status,
        model: 'vendor/model',
        requestFields: 'messages,model',
        messageFields: 'content,role',
      });
      expect(data).not.toHaveProperty('responseBodyReadLength');
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(mockedErrorExceptInTest).not.toHaveBeenCalled();
      expect(mockedWarnExceptInTest).toHaveBeenCalledWith(
        `openrouter returned error ${status}`,
        expect.anything()
      );
      expect(captureMessage).not.toHaveBeenCalled();
      expect(replacement).toBeUndefined();
      expect(await response.json()).toEqual({ error: 'upstream rejected request' });
    }
  );

  it.each(
    [500, 502, 503, 504].flatMap(status =>
      [false, true].map(isUserByok => ({ status, isUserByok }))
    )
  )(
    'keeps upstream $status diagnostics in logs without Sentry events with BYOK=$isUserByok',
    async ({ status, isUserByok }) => {
      const response = Response.json({ error: 'upstream unavailable' }, { status });
      const replacement = await applyUpstreamErrorPolicy({
        response,
        providerId: 'openrouter',
        isUserByok,
        user: { id: 'user-1' },
        request: { model: 'vendor/model' },
        organizationId: undefined,
        model: 'vendor/model',
      });

      const data = await capturedErrorData();
      expect(data).toMatchObject({
        status,
        model: 'vendor/model',
        responseBodyReadLength: JSON.stringify({ error: 'upstream unavailable' }).length,
      });
      expect(mockedErrorExceptInTest).toHaveBeenCalledWith(
        `openrouter returned error ${status}`,
        expect.anything()
      );
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(replacement).toBeUndefined();
      expect(await response.json()).toEqual({ error: 'upstream unavailable' });
    }
  );

  it('alerts Sentry on a platform 403 key-limit response without logging the raw message text', async () => {
    const leakedMessage =
      'Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/synthetic-key-hash $250.02 of $250.00 used.';
    const response = Response.json(
      { error: { code: 403, message: leakedMessage, metadata: { provider_name: 'upstage' } } },
      { status: 403 }
    );
    let deferred: (() => Promise<unknown>) | Promise<unknown> | undefined;
    jest.mocked(after).mockImplementationOnce((work: unknown) => {
      deferred = work as (() => Promise<unknown>) | Promise<unknown>;
    });

    const replacement = await applyUpstreamErrorPolicy({
      response,
      providerId: 'custom-public',
      isUserByok: false,
      user: { id: 'synthetic-user' },
      request: { model: 'upstage/solar-mini-4-5' },
      organizationId: undefined,
      model: 'upstage/solar-mini-4-5',
      gatewayModel: 'upstage/solar-mini-4-5-free',
    });
    // Simulate Next.js `after()`: the handler cancels the original upstream body before `after()`
    // runs its diagnostic read.
    await response.body?.cancel();
    await (typeof deferred === 'function' ? deferred() : deferred);

    const data = await capturedErrorData();
    expect(replacement?.status).toBe(503);
    expect(mockedErrorExceptInTest).toHaveBeenCalledWith(
      'custom-public returned 403 Key limit exceeded',
      expect.objectContaining({
        status: 403,
        gatewayModel: 'upstage/solar-mini-4-5-free',
        upstreamErrorCode: '403',
        upstreamProviderName: 'upstage',
      })
    );
    expect(JSON.stringify(data)).not.toContain('openrouter.ai');
    expect(JSON.stringify(data)).not.toContain('synthetic-key-hash');
    expect(captureMessage).toHaveBeenCalledWith(
      'custom-public returned 403 Key limit exceeded',
      expect.objectContaining({ level: 'error' })
    );
  });

  it('logs the gateway model, BYOK providers, and request field names', async () => {
    await captureProxyError({
      errorMessage: 'direct-byok returned error 500',
      user: { id: 'user-1' },
      request: {
        model: 'glm-5.3-flash',
        reasoning: { effort: 'high' },
        messages: [
          { role: 'user', content: 'secret prompt' },
          { role: 'assistant', content: 'hi', reasoning: 'secret thoughts' },
        ],
      },
      response: new Response('{"error":"unknown field"}', {
        status: 500,
        statusText: 'Bad Request',
        headers: { 'content-type': 'application/json' },
      }),
      organizationId: undefined,
      model: 'glm-5.3-flash',
      gatewayModel: 'opencode-go/glm-5.3-flash',
      byokProviderIds: ['opencode-go'],
      trackInSentry: false,
    });

    const data = await capturedErrorData();
    expect(data).toMatchObject({
      model: 'glm-5.3-flash',
      gatewayModel: 'opencode-go/glm-5.3-flash',
      byokProviderIds: 'opencode-go',
      requestFields: 'messages,model,reasoning',
      messageFields: 'content,reasoning,role',
      responseBodyReadLength: '{"error":"unknown field"}'.length,
    });
    expect(JSON.stringify(data)).not.toContain('secret');
  });

  async function captureResponsesError(
    request: unknown,
    response = Response.json({ error: {} }, { status: 500 })
  ) {
    await captureProxyError({
      errorMessage: 'openai-chatgpt returned error 400',
      user: { id: 'synthetic-user' },
      request,
      response,
      organizationId: undefined,
      model: 'openai/gpt-6.1-sol',
      trackInSentry: false,
    });
    return capturedErrorData();
  }

  it('logs Responses item types, sorted field unions, and message content types without values', async () => {
    const data = await captureResponsesError({
      model: 'openai/gpt-6.1-sol',
      input: [
        'private string',
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'private prompt' },
            { type: 'input_image', image_url: 'private image' },
            { type: 'input_text', text: 'private prompt' },
          ],
        },
        { role: 'assistant', content: [{ type: 'output_text', text: 'private output' }] },
        { type: 'message', role: 'assistant', status: 'completed', content: 'private output' },
        { type: 'reasoning', id: 'private-id', encrypted_content: 'private encrypted content' },
        {
          type: 'function_call',
          name: 'private-tool',
          call_id: 'private-id',
          arguments: 'private arguments',
        },
        { type: 'future_item', content: [{ type: 'not_a_message_part' }] },
      ],
    });

    expect(data).toMatchObject({
      requestFields: 'input,model',
      inputItemTypes: 'function_call,future_item,message,reasoning,string',
      inputItemFields:
        'function_call:arguments,call_id,name,type;future_item:content,type;message:content,role,status,type;reasoning:encrypted_content,id,type;string:',
      inputContentPartTypes: 'input_image,input_text,output_text',
    });
    expect(JSON.stringify(data)).not.toContain('private');
    expect(data).not.toHaveProperty('messageFields');
  });

  it('bounds shape diagnostics to 512 characters and the item-type list to 12 entries', async () => {
    const key = 'synthetic_field_'.repeat(40);
    const data = await captureResponsesError({
      [key]: 'private value',
      messages: [{ [key]: 'private value' }],
      input: [
        ...Array.from({ length: 20 }, (_, index) => ({
          type: `item_${index}`,
          [key]: 'private value',
        })),
        {
          type: 'message',
          content: [{ type: 'synthetic_content_type_'.repeat(40), text: 'private prompt' }],
        },
      ],
    });

    for (const field of [
      'requestFields',
      'messageFields',
      'inputItemTypes',
      'inputItemFields',
      'inputContentPartTypes',
    ]) {
      expect(typeof data[field]).toBe('string');
      expect(String(data[field]).length).toBeLessThanOrEqual(512);
    }
    expect(String(data.inputItemTypes).split(',')).toHaveLength(12);
    expect(JSON.stringify(data)).not.toContain('private');
  });

  it.each([null, 42, [], true, { type: null }, { type: 42 }])(
    'handles malformed input items without logging their values: %j',
    async item => {
      const data = await captureResponsesError({
        input: [item, { type: 'message', content: [null, 42, { type: null }] }],
      });

      expect(data.inputItemTypes).toBe('message,unknown');
      expect(data.inputContentPartTypes).toBe('');
    }
  );

  it('does not describe a plain Responses input string', async () => {
    const data = await captureResponsesError({ input: 'private prompt' });

    expect(data).not.toHaveProperty('inputItemTypes');
    expect(data).not.toHaveProperty('inputItemFields');
    expect(data).not.toHaveProperty('inputContentPartTypes');
    expect(JSON.stringify(data)).not.toContain('private');
  });

  it('extracts upstream error.param and error.code from the same response read', async () => {
    const response = Response.json(
      {
        error: {
          message: 'rejected',
          param: 'input[3].call_id',
          code: 'string_above_max_length',
        },
      },
      { status: 500 }
    );
    const data = await captureResponsesError({ input: [] }, response);

    expect(data).toMatchObject({
      upstreamErrorParam: 'input[3].call_id',
      upstreamErrorCode: 'string_above_max_length',
    });
    expect(response.bodyUsed).toBe(false);
    expect(await response.json()).toMatchObject({ error: { param: 'input[3].call_id' } });
  });

  it('extracts error fields after the first 4k and bounds them to 512 characters', async () => {
    const data = await captureResponsesError(
      {},
      Response.json(
        {
          padding: 'x'.repeat(4096),
          error: { param: 'a'.repeat(600), code: 'b'.repeat(600) },
        },
        { status: 500 }
      )
    );

    expect(data.upstreamErrorParam).toBe('a'.repeat(512));
    expect(data.upstreamErrorCode).toBe('b'.repeat(512));
  });

  it.each([
    [
      'OpenAI',
      {
        error: {
          message: 'm',
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      },
      {
        upstreamErrorType: 'invalid_request_error',
        upstreamErrorParam: 'model',
        upstreamErrorCode: 'model_not_found',
      },
    ],
    [
      'Anthropic',
      { type: 'error', error: { type: 'overloaded_error', message: 'm' } },
      { upstreamErrorType: 'overloaded_error' },
    ],
    [
      'OpenRouter',
      {
        error: { code: 402, message: 'm', metadata: { provider_name: 'Fake Provider', raw: 'x' } },
      },
      { upstreamErrorCode: '402', upstreamProviderName: 'Fake Provider' },
    ],
    [
      'Google',
      { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'm' } },
      { upstreamErrorCode: '429', upstreamErrorStatus: 'RESOURCE_EXHAUSTED' },
    ],
  ])('extracts the %s error schema fields', async (_provider, body, expected) => {
    const data = await captureResponsesError({}, Response.json(body, { status: 500 }));

    expect(data).toMatchObject(expected);
  });

  it('sends no upstream response text to Sentry or the server log', async () => {
    const fakeKey = ['sk', '-proj-', 'fake'.repeat(8)].join('');
    const body = {
      error: {
        message: `invalid key ${fakeKey} for user`,
        echo: `Bearer ${fakeKey}`,
        code: 'invalid_api_key',
      },
    };
    await captureProxyError({
      errorMessage: 'openai returned error 401',
      user: { id: 'synthetic-user' },
      request: {},
      response: Response.json(body, { status: 401 }),
      organizationId: undefined,
      model: 'openai/gpt-6.1-sol',
      trackInSentry: true,
    });

    const logged = await capturedErrorData();
    expect(logged).toMatchObject({ upstreamErrorCode: 'invalid_api_key' });
    expect(JSON.stringify(logged)).not.toContain(fakeKey);
    expect(JSON.stringify(logged)).not.toContain('invalid key');

    expect(captureMessage).toHaveBeenCalledTimes(1);
    const sentExtra = jest.mocked(captureMessage).mock.calls[0]?.[1];
    expect(sentExtra).toMatchObject({
      extra: {
        upstreamErrorCode: 'invalid_api_key',
        responseBodyReadLength: JSON.stringify(body).length,
      },
    });
    const sent = JSON.stringify(sentExtra);
    expect(sent).not.toContain(fakeKey);
    expect(sent).not.toContain('invalid key');
  });

  it('reads only a bounded prefix of a large error body', async () => {
    const chunk = new TextEncoder().encode(`${'x '.repeat(32 * 1024)}`);
    let pulledChunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks > 1024) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, { status: 502 });

    const data = await captureResponsesError({}, response);
    await response.body?.cancel();

    expect(data).not.toHaveProperty('first4kOfResponse');
    expect(pulledChunks).toBeLessThan(8);
    expect(cancelled).toBe(true);
  });

  it('does not parse error JSON beyond the 16 KiB diagnostic limit', async () => {
    const response = Response.json(
      { padding: 'x'.repeat(16 * 1024), error: { param: 'input', code: 'unknown_parameter' } },
      { status: 500 }
    );
    const data = await captureResponsesError({}, response);

    expect(data).not.toHaveProperty('upstreamErrorParam');
    expect(data).not.toHaveProperty('upstreamErrorCode');
    expect(await response.json()).toMatchObject({ error: { param: 'input' } });
  });

  it.each(['not JSON', 'null', '[]', '{"error":null}', '{"error":{"param":null,"code":{}}}'])(
    'does not extract malformed error fields from %s',
    async body => {
      const data = await captureResponsesError({}, new Response(body, { status: 500 }));

      expect(data).not.toHaveProperty('upstreamErrorParam');
      expect(data).not.toHaveProperty('upstreamErrorCode');
    }
  );

  it('omits optional fields that add no information', async () => {
    await captureProxyError({
      errorMessage: 'openrouter returned error 400',
      user: { id: 'user-1' },
      request: null,
      response: new Response('', { status: 500 }),
      organizationId: undefined,
      model: 'vendor/model',
      gatewayModel: 'vendor/model',
      byokProviderIds: null,
      trackInSentry: false,
    });

    const data = await capturedErrorData();
    expect(data).not.toHaveProperty('gatewayModel');
    expect(data).not.toHaveProperty('byokProviderIds');
    expect(data).not.toHaveProperty('requestFields');
    expect(data).not.toHaveProperty('messageFields');
  });
});
