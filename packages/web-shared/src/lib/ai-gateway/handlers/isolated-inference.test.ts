import { describe, expect, test } from '@jest/globals';
import { ReasoningDetailType } from '../custom-llm/reasoning-details';
import { ISOLATED_INFERENCE_MODEL, readIsolatedInferenceBody } from './isolated-inference';

function isolatedRequest(reasoningDetails: unknown[]) {
  return new Request('https://example.test/api/v1/isolated/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ISOLATED_INFERENCE_MODEL,
      messages: [{ role: 'assistant', reasoning_details: reasoningDetails }],
    }),
  });
}

describe('readIsolatedInferenceBody reasoning details', () => {
  test.each(Object.values(ReasoningDetailType))(
    'accepts the canonical %s detail type with the full field set',
    async type => {
      const detail = {
        type,
        id: 'synthetic-id',
        format: 'anthropic-claude-v1',
        index: 0,
        data: 'synthetic-data',
        text: 'synthetic-text',
        summary: 'synthetic-summary',
        signature: 'synthetic-signature',
      };

      const parsed = await readIsolatedInferenceBody(isolatedRequest([detail]));

      expect(parsed).not.toBeNull();
      expect(parsed?.messages).toEqual([{ role: 'assistant', reasoning_details: [detail] }]);
    }
  );

  test('accepts nullable and omitted optional fields', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([
        {
          type: ReasoningDetailType.Text,
          id: null,
          format: null,
          data: null,
          text: null,
          summary: null,
          signature: null,
        },
      ])
    );

    expect(parsed).not.toBeNull();
  });

  test('accepts a detail type added to the canonical vocabulary after module load', async () => {
    const enumRecord = ReasoningDetailType as unknown as Record<string, string>;
    enumRecord['reasoning.synthetic_future'] = 'reasoning.synthetic_future';

    try {
      const parsed = await readIsolatedInferenceBody(
        isolatedRequest([{ type: 'reasoning.synthetic_future', text: 'synthetic-text' }])
      );

      expect(parsed).not.toBeNull();
    } finally {
      delete enumRecord['reasoning.synthetic_future'];
    }
  });

  test('rejects unknown detail types', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([{ type: 'reasoning.unknown', text: 'synthetic-text' }])
    );

    expect(parsed).toBeNull();
  });

  test('rejects unknown fields', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([
        { type: ReasoningDetailType.Text, text: 'synthetic-text', unexpected: true },
      ])
    );

    expect(parsed).toBeNull();
  });
});
