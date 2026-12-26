import { createElement } from 'react';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCanLinkExternalPurchase } from './external-purchase-link';

const platform = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));

const store = vi.hoisted(() => ({
  mode: 'fail' as 'fail' | 'answer',
  country: 'USA',
  calls: 0,
}));

vi.mock('react-native', () => ({
  Platform: platform,
}));

vi.mock('expo-iap', () => ({
  getStorefront: () => {
    store.calls += 1;
    if (store.mode === 'fail') {
      return Promise.reject(new Error('storefront unavailable'));
    }
    return Promise.resolve(store.country);
  },
}));

const mounted: ReactTestRenderer[] = [];

function Probe() {
  const linked = useCanLinkExternalPurchase();
  return createElement('Result', { linked }, linked ? 'link' : 'plain text');
}

async function flush(): Promise<void> {
  await Promise.all(
    Array.from(
      { length: 10 },
      () =>
        new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        })
    )
  );
}

async function mountProbe(): Promise<ReactTestRenderer> {
  const holder: { current?: ReactTestRenderer } = {};
  await act(async () => {
    holder.current = TestRenderer.create(createElement(Probe));
    await flush();
  });
  if (!holder.current) {
    throw new Error('the probe did not mount');
  }
  mounted.push(holder.current);
  return holder.current;
}

function isLinked(renderer: ReactTestRenderer): boolean {
  return renderer.root.findByType('Result').props.linked === true;
}

beforeEach(() => {
  platform.OS = 'ios';
  store.mode = 'fail';
  store.country = 'USA';
  store.calls = 0;
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
});

describe('useCanLinkExternalPurchase mounted', () => {
  it('stays detached on Android without reading or subscribing to the storefront', async () => {
    platform.OS = 'android';
    store.mode = 'answer';

    const renderer = await mountProbe();

    expect(isLinked(renderer)).toBe(false);
    expect(store.calls).toBe(0);
  });

  it('updates a mounted surface when a later mount retries and resolves the storefront', async () => {
    const earlier = await mountProbe();
    expect(isLinked(earlier)).toBe(false);
    expect(store.calls).toBe(1);

    store.mode = 'answer';
    const later = await mountProbe();

    expect(isLinked(later)).toBe(true);
    expect(isLinked(earlier)).toBe(true);
    expect(store.calls).toBe(2);

    // The cached answer settles a third surface on its first frame with no read.
    store.mode = 'fail';
    const cached = await mountProbe();
    expect(isLinked(cached)).toBe(true);
    expect(store.calls).toBe(2);
  });
});
