import { describe, expect, test } from '@jest/globals';
import packageJson from '../../../../package.json';
import type {
  GatewayRequest,
  GeminiThinkingLevel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { applyReasoningEffortMap, withReasoningEffortMap } from './reasoning-effort-map';
import { getReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-effort';

function generateContent(
  thinkingLevel: string
): Extract<GatewayRequest, { kind: 'generate_content' }> {
  return {
    kind: 'generate_content',
    body: {
      model: 'm',
      contents: [],
      generationConfig: {
        maxOutputTokens: 10,
        thinkingConfig: { includeThoughts: true, thinkingLevel: thinkingLevel as 'HIGH' },
      },
    },
  };
}

describe('applyReasoningEffortMap for generate_content', () => {
  test('maps the thinking level, whatever its case', () => {
    for (const level of ['HIGH', 'high']) {
      const request = generateContent(level);
      applyReasoningEffortMap(request, { high: 'medium' });
      expect(request.body.generationConfig?.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: 'MEDIUM',
      });
    }
  });

  test('turns thinking off with a zero budget for an effort mapped to none', () => {
    const request = generateContent('LOW');
    applyReasoningEffortMap(request, { low: 'none' });
    expect(request.body.generationConfig?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 0,
    });
  });

  test('leaves unmapped and unknown levels alone', () => {
    for (const level of ['LOW', 'THINKING_LEVEL_UNSPECIFIED']) {
      const request = generateContent(level);
      applyReasoningEffortMap(request, { high: 'medium' });
      expect(request.body.generationConfig?.thinkingConfig?.thinkingLevel).toBe(level);
    }
  });

  test('maps a copy without changing the request', () => {
    const request = generateContent('HIGH');
    const mapped = withReasoningEffortMap(request, { high: 'low' });
    expect(mapped.kind === 'generate_content' && mapped.body.generationConfig).toMatchObject({
      maxOutputTokens: 10,
      thinkingConfig: { thinkingLevel: 'LOW' },
    });
    expect(request.body.generationConfig?.thinkingConfig?.thinkingLevel).toBe('HIGH');
  });

  test('maps both Chat Completions effort aliases', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'm',
        messages: [],
        reasoning: { effort: 'high' },
        reasoning_effort: 'low',
      },
    };

    applyReasoningEffortMap(request, { high: 'medium', low: 'max' });

    expect(request.body).toMatchObject({
      reasoning: { effort: 'medium' },
      reasoning_effort: 'max',
    });
  });

  test('maps a Chat Completions copy without changing the request', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'm',
        messages: [],
        reasoning: { effort: 'high' },
        reasoning_effort: 'low',
      },
    };

    const mapped = withReasoningEffortMap(request, { high: 'medium', low: 'max' });

    expect(mapped.body).toMatchObject({
      reasoning: { effort: 'medium' },
      reasoning_effort: 'max',
    });
    expect(request.body).toMatchObject({
      reasoning: { effort: 'high' },
      reasoning_effort: 'low',
    });
  });

  test('ignores prototype-named API kinds', () => {
    for (const kind of ['toString', 'constructor', '__proto__']) {
      const request = {
        kind,
        body: { model: 'm', messages: [] },
      } as unknown as GatewayRequest;

      expect(getReasoningEffort(request)).toBeNull();
      expect(() => applyReasoningEffortMap(request, { high: 'low' })).not.toThrow();
      expect(withReasoningEffortMap(request, { high: 'low' })).toBe(request);
    }
  });

  test('uses the @google/genai 3.9.0 thinking level types', () => {
    expect(packageJson.dependencies['@google/genai']).toBe('3.9.0');
    const level: GeminiThinkingLevel = 'XHIGH';
    expect(level).toBe('XHIGH');
  });
});
