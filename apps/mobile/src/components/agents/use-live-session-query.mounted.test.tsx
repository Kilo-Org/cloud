import { type ComponentType, createElement, Suspense } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useLiveSessionQuery } from './use-live-session-query';

vi.mock('@/lib/hooks/use-persisted-agent-session-filters', () => ({
  usePersistedAgentSessionFilters: () => ({
    platformFilter: [],
    projectFilter: [],
    activeFilterCount: 0,
    hasLoaded: true,
    setFilters: vi.fn(),
    clearFilters: vi.fn(),
  }),
}));

const CLOUD = 'https://github.com/kilo/cloud.git';
const sessions = [{ id: 'a1', gitUrl: CLOUD, createdOnPlatform: 'cli' }];
const expectedOptions = {
  projectOptions: [{ gitUrl: CLOUD, displayName: 'kilo/cloud' }],
  platformOptions: ['cli'],
};

type ProbeProps = { readonly open: boolean };
const observed: { options?: ReturnType<typeof useLiveSessionQuery>['options'] } = {};
const renderers: TestRenderer.ReactTestRenderer[] = [];

function Probe({ open }: ProbeProps) {
  const query = useLiveSessionQuery(sessions, { filterSheetOpen: open });
  observed.options = query.options;
  return null;
}

function mount(open: boolean): TestRenderer.ReactTestRenderer {
  const created: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    created.current = TestRenderer.create(
      createElement(Probe as ComponentType<ProbeProps>, { open })
    );
  });
  if (created.current === undefined) {
    throw new Error('renderer was not created');
  }
  renderers.push(created.current);
  return created.current;
}

afterEach(() => {
  for (const renderer of renderers.splice(0)) {
    renderer.unmount();
  }
  delete observed.options;
});

describe('useLiveSessionQuery filter options', () => {
  it('retains the last committed options when the sheet closes', () => {
    const renderer = mount(false);
    expect(observed.options).toEqual({ projectOptions: [], platformOptions: [] });

    act(() => {
      renderer.update(createElement(Probe as ComponentType<ProbeProps>, { open: true }));
    });
    expect(observed.options).toEqual(expectedOptions);

    act(() => {
      renderer.update(createElement(Probe as ComponentType<ProbeProps>, { open: false }));
    });
    expect(observed.options).toEqual(expectedOptions);
  });

  it('does not retain options from a suspended, uncommitted open render', () => {
    const pending = Promise.withResolvers<undefined>();
    let shouldSuspend = true;
    function SuspendingProbe({ open }: ProbeProps) {
      const query = useLiveSessionQuery(sessions, { filterSheetOpen: open });
      observed.options = query.options;
      if (open && shouldSuspend) {
        // Suspense recognises an uncommitted render by the thenable it throws.
        // oxlint-disable-next-line typescript/only-throw-error
        throw pending.promise;
      }
      return null;
    }
    const created: { current?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      created.current = TestRenderer.create(
        createElement(
          Suspense,
          { fallback: null },
          createElement(SuspendingProbe as ComponentType<ProbeProps>, { open: false })
        )
      );
    });
    if (created.current === undefined) {
      throw new Error('renderer was not created');
    }
    renderers.push(created.current);
    const renderer = created.current;

    // The open render suspends before commit, so none of its derived options
    // may become the retained set once a closed render commits.
    act(() => {
      renderer.update(
        createElement(
          Suspense,
          { fallback: null },
          createElement(SuspendingProbe as ComponentType<ProbeProps>, { open: true })
        )
      );
    });
    shouldSuspend = false;
    pending.resolve(undefined);
    act(() => {
      renderer.update(
        createElement(
          Suspense,
          { fallback: null },
          createElement(SuspendingProbe as ComponentType<ProbeProps>, { open: false })
        )
      );
    });

    expect(observed.options).toEqual({ projectOptions: [], platformOptions: [] });
  });
});
