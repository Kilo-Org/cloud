import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { type RepoPickerSearch, useRepoPickerSearch } from './use-repo-picker-search';

let latest: RepoPickerSearch | undefined = undefined;

function SearchHarness({ open }: { open: boolean }) {
  latest = useRepoPickerSearch(open);
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(open: boolean) {
  act(() => {
    renderer = TestRenderer.create(createElement(SearchHarness, { open }));
  });
  if (!latest) {
    throw new Error('the search hook did not render');
  }
}

function setOpen(open: boolean) {
  act(() => {
    renderer?.update(createElement(SearchHarness, { open }));
  });
  if (!latest) {
    throw new Error('the search hook did not render');
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  latest = undefined;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useRepoPickerSearch', () => {
  it('debounces the committed query and resets on close so reopening searches again', () => {
    mount(true);

    act(() => {
      latest?.onSearchChange('  acme  ');
    });
    expect(latest?.search).toBe('  acme  ');
    expect(latest?.query).toBe('');

    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(latest?.query).toBe('');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(latest?.query).toBe('acme');

    setOpen(false);
    expect(latest?.search).toBe('');
    expect(latest?.query).toBe('');

    setOpen(true);
    act(() => {
      latest?.onSearchChange('gitlab');
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(latest?.search).toBe('gitlab');
    expect(latest?.query).toBe('gitlab');
  });

  it('discards a pending debounce when the picker closes before it fires', () => {
    mount(true);

    act(() => {
      latest?.onSearchChange('stale');
    });
    setOpen(false);
    expect(latest?.search).toBe('');
    expect(latest?.query).toBe('');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(latest?.query).toBe('');
  });
});
