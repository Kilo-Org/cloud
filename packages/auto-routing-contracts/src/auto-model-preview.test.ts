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
        variant: 'high',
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
        variant: 'high',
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

  it('parses live benchmark comparisons metadata, threshold taskFit, variants, and benchmarkRuns', () => {
    const available = AutoModelPreviewResultSchema.parse({
      profile: 'efficient',
      task: {
        category: 'Refactoring · Code Cleanup',
        summary: 'Behavior-preserving cleanup.',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: 'Medium',
        risk: { level: 'high' },
        executionMode: 'Code change',
        toolsRequired: true,
      },
      selection: {
        modelID: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet 4.6',
        variant: 'high',
        rationale: null,
      },
      candidates: [
        {
          modelID: 'anthropic/claude-sonnet-4.6',
          modelName: 'Claude Sonnet 4.6',
          variant: 'high',
          estimatedCostUsd: 0.04,
          taskFit: 'meets_threshold',
          benchmarkRuns: 48,
          predicted: true,
          current: false,
        },
        {
          modelID: 'google/gemini-2.5-flash',
          modelName: 'Gemini 2.5 Flash',
          variant: null,
          estimatedCostUsd: 0,
          taskFit: 'below_threshold',
          benchmarkRuns: null,
          predicted: false,
          current: true,
        },
        {
          modelID: 'openai/gpt-5.4',
          modelName: 'GPT-5.4',
          variant: 'medium',
          estimatedCostUsd: null,
          taskFit: null,
          benchmarkRuns: null,
          predicted: false,
          current: false,
        },
      ],
      comparisons: {
        status: 'available',
        tableVersion: 'rt_2026_12_16',
        tableGeneratedAt: '2026-12-16T10:00:00.000Z',
      },
      recommendation: null,
      illustrative: false,
    });

    expect(available.selection?.variant).toBe('high');
    expect(available.candidates[0]?.benchmarkRuns).toBe(48);
    expect(available.candidates[1]?.estimatedCostUsd).toBe(0);
    expect(available.candidates[2]?.taskFit).toBeNull();
    expect(available.comparisons).toEqual({
      status: 'available',
      tableVersion: 'rt_2026_12_16',
      tableGeneratedAt: '2026-12-16T10:00:00.000Z',
    });

    const unavailable = AutoModelPreviewResultSchema.parse({
      ...available,
      candidates: [],
      comparisons: {
        status: 'unavailable',
        reason: 'no_benchmark_numbers',
      },
    });
    expect(unavailable.comparisons).toEqual({
      status: 'unavailable',
      reason: 'no_benchmark_numbers',
    });
  });
});
