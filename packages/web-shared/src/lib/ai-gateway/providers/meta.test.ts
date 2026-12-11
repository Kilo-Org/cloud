import { describe, expect, it } from '@jest/globals';
import { dropMuseReasoningDisable } from '@kilocode/web-shared/lib/ai-gateway/providers/meta';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

describe('dropMuseReasoningDisable', () => {
  it('removes a reasoning disable and returns the removed fields', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'meta/muse-spark-1.3',
        messages: [],
        reasoning_effort: 'none',
        reasoning: { enabled: false },
      },
    };

    expect(dropMuseReasoningDisable(request)).toEqual(['reasoning_effort', 'reasoning.enabled']);
    expect(request.body).toEqual({ model: 'meta/muse-spark-1.3', messages: [] });
  });

  it('returns a removed disabled thinking setting of a messages request', () => {
    expect(
      dropMuseReasoningDisable({
        kind: 'messages',
        body: {
          model: 'meta/muse-spark-1.3',
          max_tokens: 1,
          messages: [],
          thinking: { type: 'disabled' },
        },
      })
    ).toEqual(['thinking']);
  });

  it('removes nothing for valid reasoning settings or other models', () => {
    expect(
      dropMuseReasoningDisable({
        kind: 'chat_completions',
        body: { model: 'meta/muse-spark-1.3', messages: [], reasoning_effort: 'high' },
      })
    ).toEqual([]);
    expect(
      dropMuseReasoningDisable({
        kind: 'chat_completions',
        body: { model: 'openai/gpt-5', messages: [], reasoning_effort: 'none' },
      })
    ).toEqual([]);
  });
});
