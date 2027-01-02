import type { User } from '@kilocode/db/schema';
import * as z from 'zod';

import { createReviewMemoryGatewayProvider, generateReviewMemoryStructuredOutput } from './llm';

const TestOutputSchema = z.object({
  proposal: z.discriminatedUnion('status', [
    z.object({ status: z.literal('no_change') }),
    z.object({ status: z.literal('propose'), value: z.string() }),
  ]),
});

describe('Review Memory structured model output', () => {
  it('sends JSON Schema through the gateway and returns typed output', async () => {
    let requestBody: unknown;
    const gatewayFetch: typeof fetch = async (_request, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body.');
      requestBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: 'gateway-response-id',
          object: 'chat.completion',
          created: 1_750_204_800,
          model: 'test/model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '{"proposal":{"status":"propose","value":"accepted"}}',
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 5,
            total_tokens: 17,
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    };
    const actor = {
      id: 'test-user-id',
      api_token_pepper: null,
    } as User;
    const provider = await createReviewMemoryGatewayProvider({
      owner: { type: 'user', id: actor.id },
      actor,
      userAgent: 'Review Memory structured output test',
      fetch: gatewayFetch,
    });

    const result = await generateReviewMemoryStructuredOutput({
      model: provider.chatModel('test/model'),
      prompt: 'Return a test result.',
      maxOutputTokens: 100,
      schemaName: 'test_review_memory_output',
      schema: TestOutputSchema,
      validate: output => output,
    });

    expect(result).toEqual({
      output: { proposal: { status: 'propose', value: 'accepted' } },
      tokensIn: 12,
      tokensOut: 5,
    });
    expect(requestBody).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            content: expect.stringContaining('JSON Schema:'),
          }),
        ]),
        response_format: expect.objectContaining({
          type: 'json_schema',
          json_schema: expect.objectContaining({ strict: true }),
        }),
        provider: expect.objectContaining({
          require_parameters: true,
        }),
      })
    );

    const gatewayRequest = requestBody as {
      response_format: {
        json_schema: {
          schema: {
            properties?: {
              proposal?: {
                anyOf?: Array<{
                  properties?: Record<string, { enum?: string[] }>;
                  required?: string[];
                }>;
              };
            };
          };
        };
      };
    };
    const schema = gatewayRequest.response_format.json_schema.schema;
    const proposalSchema = schema.properties?.proposal;
    const proposeBranch = proposalSchema?.anyOf?.find(branch => branch.required?.includes('value'));

    expect(proposalSchema?.anyOf).toHaveLength(2);
    expect(proposeBranch?.properties?.value).toEqual(expect.objectContaining({ type: 'string' }));
    expect(JSON.stringify(proposeBranch?.properties?.value)).not.toContain('null');
    expect(JSON.stringify(schema)).not.toContain('oneOf');
    expect(JSON.stringify(schema)).not.toContain('"const"');
    for (const status of ['no_change', 'propose']) {
      const branch = proposalSchema?.anyOf?.find(
        candidate => candidate.properties?.status?.enum?.[0] === status
      );
      expect(branch?.properties?.status).toEqual({ type: 'string', enum: [status] });
    }
  });

  it('aborts the gateway request when the caller aborts', async () => {
    const controller = new AbortController();
    const fetchStarted = Promise.withResolvers<void>();
    let requestSignal: AbortSignal | undefined;
    const gatewayFetch: typeof fetch = (_request, init) => {
      requestSignal = init?.signal ?? undefined;
      fetchStarted.resolve();
      const response = Promise.withResolvers<Response>();
      const signal = init?.signal;
      const abortError = new DOMException('Aborted', 'AbortError');
      if (signal?.aborted) {
        response.reject(abortError);
      } else {
        signal?.addEventListener('abort', () => response.reject(abortError), { once: true });
      }
      return response.promise;
    };
    const actor = {
      id: 'test-user-id',
      api_token_pepper: null,
    } as User;
    const provider = await createReviewMemoryGatewayProvider({
      owner: { type: 'user', id: actor.id },
      actor,
      userAgent: 'Review Memory abort test',
      fetch: gatewayFetch,
    });

    const pending = generateReviewMemoryStructuredOutput({
      model: provider.chatModel('test/model'),
      prompt: 'Return a test result.',
      maxOutputTokens: 100,
      schemaName: 'test_review_memory_output',
      schema: TestOutputSchema,
      validate: output => output,
      abortSignal: controller.signal,
    });
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    await fetchStarted.promise;
    controller.abort();
    await rejection;

    expect(requestSignal).toBe(controller.signal);
  });
});
