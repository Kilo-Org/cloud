import { describe, expect, it } from 'vitest';
import { AutoModelPreviewInputSchema, AutoModelPreviewResultSchema } from './index';

describe('auto-model-preview contracts', () => {
  it('trims valid preview input and rejects empty or whitespace-only prompts', () => {
    const parsed = AutoModelPreviewInputSchema.parse({
      prompt: '  Refactor the authentication helper  ',
      agent: 'code',
      currentModel: {
        providerID: 'kilo',
        id: 'anthropic/claude-opus-4.6',
        name: 'Claude Opus 4.6',
      },
      profile: 'efficient',
    });

    expect(parsed).toEqual({
      prompt: 'Refactor the authentication helper',
      agent: 'code',
      currentModel: {
        providerID: 'kilo',
        id: 'anthropic/claude-opus-4.6',
        name: 'Claude Opus 4.6',
      },
      profile: 'efficient',
    });

    expect(AutoModelPreviewInputSchema.safeParse({ prompt: '   \n\t  ' }).success).toBe(false);
  });

  it('parses preview results with nullable attributes and optional current candidate flag', () => {
    const parsed = AutoModelPreviewResultSchema.parse({
      profile: 'efficient',
      task: {
        category: 'Code refactoring & tests',
        summary: 'Updating existing code and adding test coverage',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: null,
        risk: { level: 'high', detail: 'authentication' },
        executionMode: 'Code change',
        toolsRequired: null,
      },
      selection: {
        modelID: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet',
        rationale: 'Strong coding performance at a lower estimated cost.',
      },
      candidates: [
        {
          modelID: 'anthropic/claude-sonnet-4.6',
          modelName: 'Claude Sonnet',
          estimatedCostUsd: 0.04,
          taskFit: 'high',
          predicted: true,
        },
        {
          modelID: 'acme/custom-coder',
          modelName: 'Acme Coder',
          estimatedCostUsd: null,
          taskFit: 'high',
          predicted: false,
          current: true,
        },
      ],
      recommendation: {
        suggestedProfile: 'frontier',
        reason: 'for this security-sensitive change.',
      },
      illustrative: true,
    });

    expect(parsed.attributes.reasoningComplexity).toBeNull();
    expect(parsed.candidates[1]?.estimatedCostUsd).toBeNull();
  });

  it('allows a null selection and empty candidates when the live gateway returns no eligible pick', () => {
    const parsed = AutoModelPreviewResultSchema.parse({
      profile: 'frontier',
      task: {
        category: 'Planning & Design · Technical Planning',
        summary: 'Producing an implementation plan before editing code.',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: 'High',
        risk: { level: 'medium' },
        executionMode: 'Answer only',
        toolsRequired: false,
      },
      selection: null,
      candidates: [],
      recommendation: null,
      illustrative: false,
    });

    expect(parsed.selection).toBeNull();
    expect(parsed.candidates).toEqual([]);
    expect(parsed.illustrative).toBe(false);
  });
});
