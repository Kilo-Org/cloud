import { describe, it, expect } from '@jest/globals';
import { TranscriptionRequestSchema, buildUpstreamBody } from './transcription-request';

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

  it('strips unknown upstream fields from parsed requests', () => {
    const result = TranscriptionRequestSchema.parse({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      models: ['openai/gpt-4o-mini-transcribe'],
      fallbacks: [{ model: 'anthropic/claude-3-haiku' }],
      plugins: [{ id: 'web' }],
      tools: [{ type: 'function' }],
      tool_choice: 'auto',
    });

    expect(result).toEqual({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
    });
  });
});

describe('buildUpstreamBody', () => {
  it('emits only allowlisted transcription fields', () => {
    const result = buildUpstreamBody({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0.5,
      provider: { order: ['openai'] },
      safety_identifier: 'safety-id',
      user: 'safety-id',
      models: ['openai/gpt-4o-mini-transcribe'],
      fallbacks: [{ model: 'anthropic/claude-3-haiku' }],
      plugins: [{ id: 'web' }],
      tools: [{ type: 'function' }],
      tool_choice: 'auto',
    } as never);

    expect(result).toEqual({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0.5,
      provider: { order: ['openai'] },
      safety_identifier: 'safety-id',
      user: 'safety-id',
    });
  });
});
