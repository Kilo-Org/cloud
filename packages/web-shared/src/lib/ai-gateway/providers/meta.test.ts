import { beforeEach, describe, expect, it } from '@jest/globals';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { dropMuseReasoningDisable } from '@kilocode/web-shared/lib/ai-gateway/providers/meta';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportMock.mockClear();
});

describe('dropMuseReasoningDisable', () => {
  it('removes and reports a reasoning disable', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'meta/muse-spark-1.3',
        messages: [],
        reasoning_effort: 'none',
        reasoning: { enabled: false },
      },
    };

    dropMuseReasoningDisable(request);

    expect(request.body).toEqual({ model: 'meta/muse-spark-1.3', messages: [] });
    expect(reportMock).toHaveBeenCalledWith('muse-reasoning-disable-removed', {
      model: 'meta/muse-spark-1.3',
      kind: 'chat_completions',
      removed: ['reasoning_effort', 'reasoning.enabled'],
    });
  });

  it('reports a disabled thinking setting of a messages request', () => {
    dropMuseReasoningDisable({
      kind: 'messages',
      body: {
        model: 'meta/muse-spark-1.3',
        max_tokens: 1,
        messages: [],
        thinking: { type: 'disabled' },
      },
    });

    expect(reportMock).toHaveBeenCalledWith('muse-reasoning-disable-removed', {
      model: 'meta/muse-spark-1.3',
      kind: 'messages',
      removed: ['thinking'],
    });
  });

  it('does not report valid reasoning settings or other models', () => {
    dropMuseReasoningDisable({
      kind: 'chat_completions',
      body: { model: 'meta/muse-spark-1.3', messages: [], reasoning_effort: 'high' },
    });
    dropMuseReasoningDisable({
      kind: 'chat_completions',
      body: { model: 'openai/gpt-5', messages: [], reasoning_effort: 'none' },
    });

    expect(reportMock).not.toHaveBeenCalled();
  });
});
