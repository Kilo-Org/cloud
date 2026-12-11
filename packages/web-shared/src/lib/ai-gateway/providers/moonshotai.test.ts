import { beforeEach, describe, expect, it } from '@jest/globals';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { applyMoonshotModelSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/moonshotai';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportMock.mockClear();
});

describe('applyMoonshotModelSettings', () => {
  it('removes and reports sampling parameters', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'moonshotai/kimi-k3', messages: [], temperature: 0.3, top_p: 0.5 },
    };

    applyMoonshotModelSettings(request);

    expect(request.body).toEqual({ model: 'moonshotai/kimi-k3', messages: [] });
    expect(reportMock).toHaveBeenCalledWith('kimi-sampling-params-removed', {
      model: 'moonshotai/kimi-k3',
      kind: 'chat_completions',
      removed: ['temperature', 'top_p'],
    });
  });

  it('reports the removed generation config fields', () => {
    const request: GatewayRequest = {
      kind: 'generate_content',
      body: { model: 'moonshotai/kimi-k3', contents: [], generationConfig: { topP: 0.5 } },
    };

    applyMoonshotModelSettings(request);

    expect(reportMock).toHaveBeenCalledWith('kimi-sampling-params-removed', {
      model: 'moonshotai/kimi-k3',
      kind: 'generate_content',
      removed: ['generationConfig.topP'],
    });
  });

  it('does not report a request without sampling parameters', () => {
    applyMoonshotModelSettings({
      kind: 'chat_completions',
      body: { model: 'moonshotai/kimi-k3', messages: [] },
    });

    expect(reportMock).not.toHaveBeenCalled();
  });
});
