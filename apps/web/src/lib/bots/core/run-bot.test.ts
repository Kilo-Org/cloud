import { sendProxiedChatCompletion } from '@kilocode/web-shared/lib/ai-gateway/proxied-chat-completion';
import { runBot } from './run-bot';

jest.mock('@kilocode/web-shared/lib/ai-gateway/proxied-chat-completion', () => ({
  sendProxiedChatCompletion: jest.fn(),
}));

afterEach(() => {
  jest.restoreAllMocks();
});

it('keeps generated response text out of logs', async () => {
  const content = 'A synthetic model response.';
  jest.mocked(sendProxiedChatCompletion).mockResolvedValue({
    ok: true,
    data: { choices: [{ message: { content } }] },
  });
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

  const result = await runBot({
    authToken: 'test-token',
    model: 'test-model',
    systemPrompt: 'Respond to the request.',
    userMessage: 'Write a sample response.',
    toolExecutor: jest.fn(),
    requestOptions: { version: '0.0.0', userAgent: 'test' },
  });

  expect(result.response).toBe(content);
  expect(log).toHaveBeenCalledWith('[BotEngine] Final response length:', content.length);
  expect(JSON.stringify(log.mock.calls)).not.toContain(content);
});

it('ends the run on a direct tool response without sending it back to the model', async () => {
  const direct = 'One-time link: https://example.test/consent?state=fixture';
  const completion = jest.mocked(sendProxiedChatCompletion);
  completion.mockReset();
  completion.mockResolvedValue({
    ok: true,
    data: {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: 'call-1', type: 'function', function: { name: 'spawn', arguments: '{}' } },
            ],
          },
        },
      ],
    },
  } as never);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);

  const result = await runBot({
    authToken: 'test-token',
    model: 'test-model',
    systemPrompt: 'Respond to the request.',
    userMessage: 'Start a session.',
    tools: [
      {
        type: 'function',
        function: { name: 'spawn', parameters: { type: 'object', properties: {} } },
      },
    ],
    toolExecutor: async () => ({ content: '', directResponse: direct }),
    requestOptions: { version: '0.0.0', userAgent: 'test' },
  });

  expect(result.response).toBe(direct);
  expect(completion).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(completion.mock.calls)).not.toContain(direct);
});
