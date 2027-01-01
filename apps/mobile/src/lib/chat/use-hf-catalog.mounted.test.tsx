import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import type * as HfSmallestBatchModule from './hf-smallest-batch';
import { type HfListedModel } from './hf-catalog';
import { SMALLEST_PUBLISH_WINDOW_MS, smallestDownloadKey } from './hf-smallest-batch';
import { useHfSmallestDownloads } from './use-hf-catalog';

type BatchOptions = {
  readonly signal?: AbortSignal;
  readonly onResult?: (key: string, value: number | undefined) => void;
};

const batch = vi.hoisted(() => ({
  loadSmallestDownloads:
    vi.fn<
      (
        models: readonly HfListedModel[],
        options?: BatchOptions
      ) => Promise<Map<string, number | undefined>>
    >(),
}));

vi.mock('./hf-smallest-batch', async importOriginal => {
  const actual = await importOriginal<typeof HfSmallestBatchModule>();
  return { ...actual, loadSmallestDownloads: batch.loadSmallestDownloads };
});
vi.mock('./gguf-models', () => ({
  useGgufModelRecords: () => undefined,
  useGgufIsDownloading: () => undefined,
}));
vi.mock('expo-file-system', () => ({ Paths: { availableDiskSpace: 0 } }));
vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({}),
  useQuery: () => ({}),
}));

type SizeResult = ReturnType<typeof useHfSmallestDownloads>;

const model = (id: string, parameters?: number): HfListedModel => ({
  id,
  downloads: 1,
  likes: 1,
  parameters,
  vision: false,
});

const keyA = smallestDownloadKey('acme/a', 1);
const keyB = smallestDownloadKey('acme/b', 2);

const renderers: TestRenderer.ReactTestRenderer[] = [];
const calls: { models: readonly HfListedModel[]; options?: BatchOptions }[] = [];

function Probe({
  models,
  scope,
  onRender,
}: {
  models: readonly HfListedModel[];
  scope: string;
  onRender: (result: SizeResult) => void;
}) {
  const result = useHfSmallestDownloads(models, { scope });
  onRender(result);
  return createElement('Text', null, `${result.version}:${result.sizes.size}`);
}

function mount(
  models: readonly HfListedModel[],
  scope: string,
  onRender: (result: SizeResult) => void
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(Probe, { models, scope, onRender }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('hook did not mount');
  }
  renderers.push(renderer);
  return renderer;
}

function publish(index: number, updates: readonly (readonly [string, number | undefined])[]): void {
  const options = calls[index]?.options;
  if (!options?.onResult) {
    throw new Error(`batch ${index} has no onResult`);
  }
  act(() => {
    for (const [key, value] of updates) {
      options.onResult?.(key, value);
    }
  });
}

function advanceWindow(): void {
  act(() => {
    vi.advanceTimersByTime(SMALLEST_PUBLISH_WINDOW_MS);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  batch.loadSmallestDownloads.mockReset();
  batch.loadSmallestDownloads.mockImplementation((models, options) => {
    calls.push({ models, ...(options === undefined ? {} : { options }) });
    return new Promise(() => undefined);
  });
  calls.length = 0;
});

afterEach(() => {
  act(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.unmount();
    }
  });
  vi.useRealTimers();
});

describe('useHfSmallestDownloads', () => {
  it('coalesces a burst of settled results into one render with a stable map', () => {
    const models = [model('acme/a', 1), model('acme/b', 2)];
    const renders: SizeResult[] = [];
    const onRender = (result: SizeResult): void => {
      renders.push(result);
    };

    mount(models, 'fits:', onRender);
    expect(calls).toHaveLength(1);
    expect(renders).toHaveLength(1);
    expect(renders.at(0)?.version).toBe(0);

    publish(0, [
      [keyA, 10],
      [keyB, 20],
      [keyA, 30],
      [keyB, undefined],
    ]);
    expect(renders).toHaveLength(1);

    advanceWindow();
    expect(renders).toHaveLength(2);
    const settled = renders.at(1);
    if (!settled) {
      throw new Error('no settled render');
    }
    expect(settled.version).toBe(1);
    expect(settled.sizes).toBe(renders[0]?.sizes);
    expect(settled.sizes.get(keyA)).toBe(30);
    expect(settled.sizes.has(keyB)).toBe(true);
    expect(settled.sizes.get(keyB)).toBe(undefined);

    publish(0, [[keyA, 30]]);
    advanceWindow();
    expect(renders).toHaveLength(2);
    expect(renders.at(1)?.version).toBe(1);
  });

  it('disposes the prior batch and ignores stale results when the scope changes', () => {
    const models = [model('acme/a', 1), model('acme/b', 2)];
    const renders: SizeResult[] = [];
    const onRender = (result: SizeResult): void => {
      renders.push(result);
    };
    const renderer = mount(models, 'fits:', onRender);

    publish(0, [[keyA, 10]]);
    advanceWindow();
    const map = renders.at(-1)?.sizes;
    const oldSignal = calls.at(0)?.options?.signal;

    act(() => {
      renderer.update(createElement(Probe, { models, scope: 'all:', onRender }));
    });
    expect(calls).toHaveLength(2);
    expect(oldSignal?.aborted).toBe(true);
    expect(renders.at(-1)?.sizes).toBe(map);

    publish(0, [[keyA, 11]]);
    advanceWindow();
    expect(renders.at(-1)?.version).toBe(1);
    expect(map?.get(keyA)).toBe(10);

    publish(1, [[keyA, 11]]);
    advanceWindow();
    expect(renders.at(-1)?.version).toBe(2);
    expect(map?.get(keyA)).toBe(11);
  });

  it('prunes keys for models no longer in the list while keeping the map identity', () => {
    const first = [model('acme/a', 1), model('acme/b', 2)];
    const renders: SizeResult[] = [];
    const onRender = (result: SizeResult): void => {
      renders.push(result);
    };
    const renderer = mount(first, 'fits:', onRender);

    publish(0, [
      [keyA, 10],
      [keyB, 20],
    ]);
    advanceWindow();
    const map = renders.at(-1)?.sizes;

    act(() => {
      renderer.update(
        createElement(Probe, {
          models: [model('acme/a', 1)],
          scope: 'fits:',
          onRender,
        })
      );
    });

    const pruned = renders.at(-1);
    expect(pruned?.version).toBe(2);
    expect(pruned?.sizes).toBe(map);
    expect(pruned?.sizes.has(keyB)).toBe(false);
    expect(pruned?.sizes.get(keyA)).toBe(10);
  });
});
