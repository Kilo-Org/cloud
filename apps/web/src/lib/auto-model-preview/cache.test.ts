import { describe, expect, it } from '@jest/globals';
import type {
  AutoModelPreviewProfile,
  AutoModelPreviewResult,
} from '@kilocode/auto-routing-contracts';
import { createAutoModelPreviewCache } from './cache';

function makeResult(profile: AutoModelPreviewProfile, prompt: string): AutoModelPreviewResult {
  return {
    profile,
    task: {
      category: 'Implementation · Feature Development',
      summary: `Preview for ${prompt}`,
    },
    attributes: {
      contextComplexity: 'Medium',
      reasoningComplexity: 'Medium',
      risk: { level: 'low' },
      executionMode: 'Code change',
      toolsRequired: true,
    },
    selection: {
      modelID:
        profile === 'frontier' ? 'anthropic/claude-opus-4.6' : 'google/gemini-2.5-flash-lite',
      modelName: profile === 'frontier' ? 'Claude Opus 4.6' : 'Gemini 2.5 Flash Lite',
      rationale: null,
    },
    candidates: [],
    recommendation: null,
    illustrative: false,
  };
}

describe('createAutoModelPreviewCache', () => {
  it('serves repeated identical prompts from cache even when invoked a dozen times', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache();
    const compute = (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      return makeResult(input.profile, input.prompt);
    };

    const results: AutoModelPreviewResult[] = [];
    for (let idx = 0; idx < 12; idx++) {
      const prompt = idx % 2 === 0 ? 'Refactor auth helper' : '  Refactor auth helper \n';
      results.push(await cache.getOrCompute('user-1:', { prompt, profile: 'efficient' }, compute));
    }

    expect(calls).toBe(1);
    expect(results).toHaveLength(12);
    expect(results.every(item => item === results[0])).toBe(true);
  });

  it('keys cache entries by scope, normalized prompt, and profile', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache();
    const compute = (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      return makeResult(input.profile, input.prompt);
    };

    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Refactor auth helper', profile: 'efficient' },
      compute
    );
    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Refactor auth helper', profile: 'frontier' },
      compute
    );
    await cache.getOrCompute(
      'user-1:org-1',
      { prompt: 'Refactor auth helper', profile: 'efficient' },
      compute
    );
    await cache.getOrCompute(
      'user-1:',
      {
        prompt: 'Refactor auth helper',
        profile: 'efficient',
        currentModel: { model: 'anthropic/claude-opus-4.6', variant: 'high' },
      },
      compute
    );
    await cache.getOrCompute(
      'user-1:',
      {
        prompt: 'Refactor auth helper',
        profile: 'efficient',
        currentModel: { model: 'anthropic/claude-opus-4.6', variant: 'medium' },
      },
      compute
    );

    // Repeating previous entries hits the cache (including case-insensitive currentModel).
    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Refactor auth helper', profile: 'frontier' },
      compute
    );
    await cache.getOrCompute(
      'user-1:org-1',
      { prompt: 'Refactor auth helper', profile: 'efficient' },
      compute
    );
    await cache.getOrCompute(
      'user-1:',
      {
        prompt: 'Refactor auth helper',
        profile: 'efficient',
        currentModel: { model: ' Anthropic/Claude-Opus-4.6 ', variant: ' high ' },
      },
      compute
    );

    expect(calls).toBe(5);
  });

  it('expires cached entries after TTL', async () => {
    let now = 1_000;
    let calls = 0;
    const cache = createAutoModelPreviewCache({ ttlMs: 5_000, now: () => now });
    const compute = (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      return makeResult(input.profile, input.prompt);
    };

    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Fix login crash', profile: 'efficient' },
      compute
    );
    now += 4_999;
    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Fix login crash', profile: 'efficient' },
      compute
    );
    expect(calls).toBe(1);

    now += 1;
    await cache.getOrCompute(
      'user-1:',
      { prompt: 'Fix login crash', profile: 'efficient' },
      compute
    );
    expect(calls).toBe(2);
  });

  it('evicts least-recently-used entries when maxEntries is exceeded', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache({ maxEntries: 2 });
    const compute = (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      return makeResult(input.profile, input.prompt);
    };

    await cache.getOrCompute('user-1:', { prompt: 'Prompt A', profile: 'efficient' }, compute);
    await cache.getOrCompute('user-1:', { prompt: 'Prompt B', profile: 'efficient' }, compute);
    // Touch Prompt A so Prompt B becomes least recently used.
    await cache.getOrCompute('user-1:', { prompt: 'Prompt A', profile: 'efficient' }, compute);
    expect(calls).toBe(2);

    // Inserting Prompt C evicts Prompt B, keeping Prompt A cached.
    await cache.getOrCompute('user-1:', { prompt: 'Prompt C', profile: 'efficient' }, compute);
    expect(calls).toBe(3);

    await cache.getOrCompute('user-1:', { prompt: 'Prompt A', profile: 'efficient' }, compute);
    expect(calls).toBe(3);

    await cache.getOrCompute('user-1:', { prompt: 'Prompt B', profile: 'efficient' }, compute);
    expect(calls).toBe(4);
  });

  it('does not cache failed computations so retries recover cleanly', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache();
    const compute = (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      if (calls === 1) throw new Error('Upstream timeout');
      return makeResult(input.profile, input.prompt);
    };

    await expect(
      cache.getOrCompute('user-1:', { prompt: 'Debug flaky test', profile: 'efficient' }, compute)
    ).rejects.toThrow('Upstream timeout');

    const second = await cache.getOrCompute(
      'user-1:',
      { prompt: 'Debug flaky test', profile: 'efficient' },
      compute
    );
    expect(second.selection?.modelID).toBe('google/gemini-2.5-flash-lite');

    const third = await cache.getOrCompute(
      'user-1:',
      { prompt: 'Debug flaky test', profile: 'efficient' },
      compute
    );
    expect(third).toBe(second);
    expect(calls).toBe(2);
  });

  it('coalesces concurrent identical requests into a single in-flight computation', async () => {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const cache = createAutoModelPreviewCache();
    const compute = async (input: { prompt: string; profile: AutoModelPreviewProfile }) => {
      calls++;
      await gate.promise;
      return makeResult(input.profile, input.prompt);
    };

    const pending = Array.from({ length: 5 }, () =>
      cache.getOrCompute(
        'user-1:',
        { prompt: 'Explain this architecture', profile: 'efficient' },
        compute
      )
    );
    gate.resolve();
    const results = await Promise.all(pending);

    expect(calls).toBe(1);
    expect(results).toHaveLength(5);
    expect(results.every(item => item === results[0])).toBe(true);
  });
});
