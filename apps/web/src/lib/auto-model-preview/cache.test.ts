import { describe, expect, it } from '@jest/globals';
import type { AutoModelPreviewResult } from '@kilocode/auto-routing-contracts';
import { createAutoModelPreviewCache } from './cache';
import { buildIllustrativeAutoModelPreview } from './stub';

describe('createAutoModelPreviewCache', () => {
  it('serves repeated identical prompts from cache even when invoked a dozen times', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache({
      compute: input => {
        calls++;
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    const results: AutoModelPreviewResult[] = [];
    for (let idx = 0; idx < 12; idx++) {
      const prompt = idx % 2 === 0 ? 'Refactor auth helper' : '  Refactor auth helper \n';
      results.push(
        await cache.getOrCompute('user-1:', { prompt, agent: 'code', profile: 'efficient' })
      );
    }

    expect(calls).toBe(1);
    expect(results).toHaveLength(12);
    expect(results.every(item => item === results[0])).toBe(true);
  });

  it('keys cache entries by scope, prompt, agent, profile, and explicit model', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache({
      compute: input => {
        calls++;
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    await cache.getOrCompute('user-1:', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'efficient',
    });
    await cache.getOrCompute('user-1:', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'frontier',
    });
    await cache.getOrCompute('user-1:', {
      prompt: 'Refactor auth helper',
      agent: 'ask',
      profile: 'efficient',
    });
    await cache.getOrCompute('user-1:org-1', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'efficient',
    });
    await cache.getOrCompute('user-1:', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      currentModel: {
        providerID: 'kilo',
        id: 'anthropic/claude-opus-4.6',
        name: 'Claude Opus 4.6',
      },
    });

    // Repeating previous entries hits the cache.
    await cache.getOrCompute('user-1:', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'frontier',
    });
    await cache.getOrCompute('user-1:org-1', {
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'efficient',
    });

    expect(calls).toBe(5);
  });

  it('expires cached entries after TTL', async () => {
    let now = 1_000;
    let calls = 0;
    const cache = createAutoModelPreviewCache({
      ttlMs: 5_000,
      now: () => now,
      compute: input => {
        calls++;
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    await cache.getOrCompute('user-1:', { prompt: 'Fix login crash' });
    now += 4_999;
    await cache.getOrCompute('user-1:', { prompt: 'Fix login crash' });
    expect(calls).toBe(1);

    now += 1;
    await cache.getOrCompute('user-1:', { prompt: 'Fix login crash' });
    expect(calls).toBe(2);
  });

  it('evicts least-recently-used entries when maxEntries is exceeded', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache({
      maxEntries: 2,
      compute: input => {
        calls++;
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    await cache.getOrCompute('user-1:', { prompt: 'Prompt A' });
    await cache.getOrCompute('user-1:', { prompt: 'Prompt B' });
    // Touch Prompt A so Prompt B becomes least recently used.
    await cache.getOrCompute('user-1:', { prompt: 'Prompt A' });
    expect(calls).toBe(2);

    // Inserting Prompt C evicts Prompt B, keeping Prompt A cached.
    await cache.getOrCompute('user-1:', { prompt: 'Prompt C' });
    expect(calls).toBe(3);

    await cache.getOrCompute('user-1:', { prompt: 'Prompt A' });
    expect(calls).toBe(3);

    await cache.getOrCompute('user-1:', { prompt: 'Prompt B' });
    expect(calls).toBe(4);
  });

  it('does not cache failed computations so retries recover cleanly', async () => {
    let calls = 0;
    const cache = createAutoModelPreviewCache({
      compute: input => {
        calls++;
        if (calls === 1) throw new Error('Upstream timeout');
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    await expect(cache.getOrCompute('user-1:', { prompt: 'Debug flaky test' })).rejects.toThrow(
      'Upstream timeout'
    );

    const second = await cache.getOrCompute('user-1:', { prompt: 'Debug flaky test' });
    expect(second.task.category).toBe('Debugging & bug fix');

    const third = await cache.getOrCompute('user-1:', { prompt: 'Debug flaky test' });
    expect(third).toBe(second);
    expect(calls).toBe(2);
  });

  it('coalesces concurrent identical requests into a single in-flight computation', async () => {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const cache = createAutoModelPreviewCache({
      compute: async input => {
        calls++;
        await gate.promise;
        return buildIllustrativeAutoModelPreview(input);
      },
    });

    const pending = Array.from({ length: 5 }, () =>
      cache.getOrCompute('user-1:', { prompt: 'Explain this architecture' })
    );
    gate.resolve();
    const results = await Promise.all(pending);

    expect(calls).toBe(1);
    expect(results).toHaveLength(5);
    expect(results.every(item => item === results[0])).toBe(true);
  });
});
