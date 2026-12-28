jest.mock('dotenv/config', () => ({}));
jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel', () => ({
  VERCEL_AI_GATEWAY: {
    apiKey: 'VERCEL_AI_GATEWAY_API_KEY',
    apiUrl: 'https://example.test/v1',
  },
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider', () => ({
  resolveProviderApiKey: jest.fn(),
}));

import OpenAI from 'openai';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { exitCodeForOutcome } from '@/scripts/lib/script-outcome';
import { run } from '@/scripts/byok/test';

const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test.each([
  ['missing', []],
  ['empty', ['']],
])(
  'returns a failing exit code without side effects when the API key is %s',
  async (_name, args) => {
    process.argv = ['node', 'script', ...args];
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const outcome = await run();

    expect(outcome).toEqual({ exitCode: 1 });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Anthropic API key is required'));
    expect(resolveProviderApiKey).not.toHaveBeenCalled();
    expect(OpenAI).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  }
);
