import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import kimiCoding from './kimi-coding';

import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportCompatHackMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportCompatHackMock.mockClear();
});

describe('Kimi Code direct BYOK provider', () => {
  it('exposes its coding model without recommending it', async () => {
    expect(await kimiCoding.models()).toMatchObject([
      {
        id: 'kimi-for-coding',
        name: 'Kimi for Coding',
        flags: ['vision', 'reasoning'],
        context_length: 262144,
        max_completion_tokens: 32768,
      },
    ]);
  });
});

describe('Kimi Code compat hack reports', () => {
  function transform(reasoningEffort: 'none' | 'high' | undefined) {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'kimi-for-coding', messages: [], reasoning_effort: reasoningEffort },
    };
    kimiCoding.transformRequest({
      provider: {},
      model: 'kimi-coding/kimi-for-coding',
      request,
      extraHeaders: {},
    } as unknown as Parameters<typeof kimiCoding.transformRequest>[0]);
    return request;
  }

  it('reports when reasoning_effort none is removed', () => {
    const request = transform('none');

    expect(request.body).not.toHaveProperty('reasoning_effort');
    expect(reportCompatHackMock).toHaveBeenCalledWith('kimi-coding-reasoning-effort-none-removed', {
      model: 'kimi-for-coding',
    });
  });

  it('does not report when no reasoning_effort none is sent', () => {
    transform(undefined);

    expect(reportCompatHackMock).not.toHaveBeenCalledWith(
      'kimi-coding-reasoning-effort-none-removed',
      expect.anything()
    );
  });
});
