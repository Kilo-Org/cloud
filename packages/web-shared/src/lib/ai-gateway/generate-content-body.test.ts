import { describe, expect, test } from '@jest/globals';
import { normalizeGenerateContentBody } from './generate-content-body';

describe('normalizeGenerateContentBody', () => {
  test('rewrites snake_case field names, so every reader sees the scanned fields', () => {
    expect(
      normalizeGenerateContentBody({
        system_instruction: { parts: [{ text: 'system' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'hi' },
              { inline_data: { mime_type: 'image/png', data: 'AAAA' } },
              { function_response: { name: 'read', response: { file_text: 'x' } } },
            ],
          },
          { role: 'model', parts: [{ function_call: { name: 'read', args: { file_path: 'a' } } }] },
        ],
        tools: [
          {
            function_declarations: [
              {
                name: 'read',
                parameters_json_schema: { properties: { file_path: { type: 'string' } } },
              },
            ],
          },
        ],
        generation_config: { max_output_tokens: 10, thinking_config: { thinking_level: 'LOW' } },
      })
    ).toEqual({
      systemInstruction: { parts: [{ text: 'system' }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'hi' },
            { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            { functionResponse: { name: 'read', response: { file_text: 'x' } } },
          ],
        },
        { role: 'model', parts: [{ functionCall: { name: 'read', args: { file_path: 'a' } } }] },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'read',
              parametersJsonSchema: { properties: { file_path: { type: 'string' } } },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 10, thinkingConfig: { thinkingLevel: 'LOW' } },
    });
  });

  test('wraps a single value of a repeated field in an array', () => {
    expect(
      normalizeGenerateContentBody({
        contents: { role: 'user', parts: { text: 'hi' } },
        system_instruction: { parts: { text: 'system' } },
      })
    ).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { parts: [{ text: 'system' }] },
    });
  });

  test('leaves the gateway provider preferences as they are', () => {
    expect(
      normalizeGenerateContentBody({ contents: [], provider: { data_collection: 'deny' } })
    ).toEqual({ contents: [], provider: { data_collection: 'deny' } });
  });
});
