import { describe, expect, test } from '@jest/globals';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { computeSnapshotDiff } from '@/lib/providers/openrouter/snapshot-diff';

function buildSnapshot(
  providers: Array<{ slug: string; models: string[]; byokOnly?: true }>
): NormalizedOpenRouterResponse {
  const mapped: NormalizedProvider[] = providers.map(({ slug, models, byokOnly }) => ({
    name: slug,
    displayName: slug,
    slug,
    byokOnly,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: models.map(modelSlug => ({
      slug: modelSlug,
      name: modelSlug,
      author: slug,
      description: '',
      context_length: 0,
      input_modalities: [],
      output_modalities: [],
      group: 'other',
      updated_at: '',
      endpoint: {
        provider_display_name: slug,
        is_free: false,
        pricing: { prompt: '0', completion: '0' },
      },
    })),
  }));

  return {
    providers: mapped,
    total_providers: mapped.length,
    total_models: mapped.reduce((sum, p) => sum + p.models.length, 0),
    generated_at: '2026-01-01T00:00:00Z',
  };
}

describe('computeSnapshotDiff', () => {
  test('returns empty diff when old snapshot is null', () => {
    const snapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const diff = computeSnapshotDiff(null, snapshot);

    expect(diff.changedModelIds.size).toBe(0);
    expect(diff.oldModelProvidersIndex.get('z-ai/glm-5')).toEqual(new Set(['z-ai']));
    expect(diff.newModelProvidersIndex.get('z-ai/glm-5')).toEqual(new Set(['z-ai']));
  });

  test('returns no changes when snapshots are identical', () => {
    const snapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'anthropic', models: ['anthropic/claude-4.6'] },
    ]);
    const diff = computeSnapshotDiff(snapshot, snapshot);

    expect(diff.changedModelIds.size).toBe(0);
  });

  test('detects new model on existing provider', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-5.1-air'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(new Set(['z-ai/glm-5.1', 'z-ai/glm-5.1-air']));
  });

  test('detects brand-new provider with its models', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'xyz-corp', models: ['xyz-corp/foo', 'xyz-corp/bar'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(new Set(['xyz-corp/bar', 'xyz-corp/foo']));
  });

  test('ignores BYOK-only providers, which Kilo never routes to', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'synthetic', models: ['z-ai/glm-5'], byokOnly: true },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds.size).toBe(0);
    expect(diff.newModelProvidersIndex.get('z-ai/glm-5')).toEqual(new Set(['z-ai']));
  });

  test('detects model removed from catalog', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(new Set(['z-ai/glm-4.0']));
  });

  test('detects an additional provider offering an existing model', () => {
    const oldSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'azure', models: [] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'azure', models: ['openai/gpt-4o'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(new Set(['openai/gpt-4o']));
    expect(diff.oldModelProvidersIndex.get('openai/gpt-4o')).toEqual(new Set(['openai']));
    expect(diff.newModelProvidersIndex.get('openai/gpt-4o')).toEqual(new Set(['openai', 'azure']));
  });

  test('normalizes variant suffixes like :free', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'openai', models: ['openai/gpt-4o'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o', 'openai/gpt-4o:free'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds.size).toBe(0);
    expect(diff.newModelProvidersIndex.get('openai/gpt-4o')).toEqual(new Set(['openai']));
  });

  test('detects a provider swap even when the provider count is unchanged', () => {
    const oldSnapshot = buildSnapshot([{ slug: 'openai', models: ['openai/gpt-4o'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'azure', models: ['openai/gpt-4o'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(new Set(['openai/gpt-4o']));
  });

  test('handles simultaneous additions and removals', () => {
    const oldSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] },
      { slug: 'anthropic', models: ['anthropic/claude-4.5'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
      { slug: 'anthropic', models: ['anthropic/claude-4.5', 'anthropic/claude-4.6'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);

    expect(diff.changedModelIds).toEqual(
      new Set(['z-ai/glm-5.1', 'anthropic/claude-4.6', 'z-ai/glm-4.0'])
    );
  });
});
