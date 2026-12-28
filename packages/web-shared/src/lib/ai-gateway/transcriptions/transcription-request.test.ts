import { describe, it, expect } from '@jest/globals';
import { buildUpstreamBody, TranscriptionRequestSchema } from './transcription-request';

describe('TranscriptionRequestSchema', () => {
  it('accepts an OpenRouter transcription request', () => {
    const result = TranscriptionRequestSchema.parse({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0,
    });

    expect(result).toEqual({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0,
    });
  });

  it('rejects missing audio data', () => {
    expect(() =>
      TranscriptionRequestSchema.parse({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { format: 'wav' },
      })
    ).toThrow();
  });
});

describe('buildUpstreamBody', () => {
  it.each([
    ['array models', { models: ['openai/gpt-4o'] }],
    ['null models', { models: null }],
    ['string models', { models: 'openai/gpt-4o' }],
    ['object models', { models: { model: 'openai/gpt-4o' } }],
    ['empty array models', { models: [] }],
    ['array fallbacks', { fallbacks: [{ model: 'openai/gpt-4o' }] }],
    ['null fallbacks', { fallbacks: null }],
    ['string fallbacks', { fallbacks: 'openai/gpt-4o' }],
    ['object fallbacks', { fallbacks: { model: 'openai/gpt-4o' } }],
    ['empty array fallbacks', { fallbacks: [] }],
    ['array plugins', { plugins: [{ id: 'web' }] }],
    ['null plugins', { plugins: null }],
    ['string plugins', { plugins: 'web' }],
    ['object plugins', { plugins: { id: 'web' } }],
    ['empty array plugins', { plugins: [] }],
    ['array tools', { tools: [{ type: 'web_search' }] }],
    ['null tools', { tools: null }],
    ['string tools', { tools: 'web_search' }],
    ['object tools', { tools: { type: 'web_search' } }],
    ['empty array tools', { tools: [] }],
    ['string tool_choice', { tool_choice: 'auto' }],
    ['null tool_choice', { tool_choice: null }],
    ['object tool_choice', { tool_choice: { type: 'function' } }],
    ['object web_search_options', { web_search_options: { search_context_size: 'high' } }],
    ['null web_search_options', { web_search_options: null }],
  ])('strips unsupported upstream fields (%s)', (_, strippedFields) => {
    const body = TranscriptionRequestSchema.parse({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0,
      provider: { order: ['openai'] },
      safety_identifier: 'safety-id',
      user: 'user-id',
      custom_field: 'kept',
      ...strippedFields,
    });

    expect(buildUpstreamBody(body)).toEqual({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0,
      provider: { order: ['openai'] },
      safety_identifier: 'safety-id',
      user: 'user-id',
      custom_field: 'kept',
    });
  });
});
