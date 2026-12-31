import { describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import { click, mount } from './linkedom-test-utils';
import { NewSessionRepositoryPicker } from './NewSessionRepositoryPicker';
import { partitionRepositories } from './repository-partitions';

Object.assign(globalThis, { React });

type Fiber = {
  type: unknown;
  memoizedProps?: Record<string, unknown>;
  child?: Fiber | null;
  sibling?: Fiber | null;
};

function walkFiber(fiber: Fiber | null | undefined, visit: (fiber: Fiber) => void) {
  if (!fiber) return;
  visit(fiber);
  walkFiber(fiber.child, visit);
  walkFiber(fiber.sibling, visit);
}

function rootFiber(container: HTMLElement): Fiber | undefined {
  const reactKey = Object.keys(container).find(key => key.startsWith('__reactContainer'));
  if (!reactKey) return undefined;
  const host = (container as unknown as Record<string, { stateNode?: { current?: Fiber } }>)[
    reactKey
  ];
  return host?.stateNode?.current;
}

function searchInputProps(container: HTMLElement): Record<string, unknown> {
  let props: Record<string, unknown> | undefined;
  walkFiber(rootFiber(container), fiber => {
    if (fiber.type === 'input' && fiber.memoizedProps?.role === 'combobox') {
      props = fiber.memoizedProps;
    }
  });
  if (!props) throw new Error('Repository search input props not found');
  return props;
}

function setSearch(container: HTMLElement, value: string) {
  const onChange = searchInputProps(container).onChange as (event: {
    target: { value: string };
  }) => void;
  act(() => onChange({ target: { value } }));
}

function pressKey(container: HTMLElement, key: string) {
  const onKeyDown = searchInputProps(container).onKeyDown as (event: {
    key: string;
    preventDefault: () => void;
  }) => void;
  act(() => onKeyDown({ key, preventDefault: () => {} }));
}

function optionRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
}

function createRepositories(count: number): RepositoryOption[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    fullName: `acme/repository-${String(index).padStart(5, '0')}`,
    private: index % 3 === 0,
    platform: 'github',
    platformIntegrationId: 'integration-1',
    platformAccountLogin: 'alice',
  }));
}

function renderPicker(repositories: RepositoryOption[], onSelect = jest.fn()) {
  const partitions = partitionRepositories(repositories, []);
  const mounted = mount(
    createElement(NewSessionRepositoryPicker, {
      repositories,
      recentRepositories: [],
      partitions,
      hasMultiplePlatforms: false,
      isSelected: () => false,
      onSelect,
      onRefresh: () => {},
      isRefreshing: false,
    })
  );
  return { ...mounted, onSelect };
}

describe('NewSessionRepositoryPicker', () => {
  it('exposes an accessible name on the search combobox input', () => {
    const { container, cleanup } = renderPicker(createRepositories(3));
    try {
      expect(searchInputProps(container)['aria-label']).toBe('Search repositories');
    } finally {
      cleanup();
    }
  });

  it('mounts a bounded window and searches the full catalog including offscreen rows', () => {
    const repositories = createRepositories(2000);
    const { container, cleanup, onSelect } = renderPicker(repositories);
    try {
      const initialRows = optionRows(container);
      expect(initialRows.length).toBeGreaterThan(0);
      expect(initialRows.length).toBeLessThan(40);
      expect(initialRows.length).toBeLessThan(repositories.length / 10);

      setSearch(container, 'repository-01999');
      const matches = optionRows(container);
      expect(matches).toHaveLength(1);
      expect(matches[0]?.textContent).toContain('acme/repository-01999');

      click(matches[0]);
      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ fullName: 'acme/repository-01999' })
      );

      setSearch(container, 'no-such-repository');
      expect(optionRows(container)).toHaveLength(0);
      expect(container.textContent).toContain('No repositories match your search');
    } finally {
      cleanup();
    }
  });

  it('keeps keyboard navigation and selection working across the rendered window boundary', () => {
    const repositories = createRepositories(100);
    const { container, cleanup, onSelect } = renderPicker(repositories);
    try {
      const initialRows = optionRows(container);
      expect(initialRows.length).toBeLessThan(40);
      expect(initialRows.some(row => row.textContent?.includes('repository-00019'))).toBe(false);

      for (let step = 0; step < 20; step += 1) {
        pressKey(container, 'ArrowDown');
      }
      const active = container.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
      expect(active?.textContent).toContain('acme/repository-00019');
      expect(optionRows(container).length).toBeLessThan(40);

      pressKey(container, 'Enter');
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ fullName: 'acme/repository-00019' })
      );
    } finally {
      cleanup();
    }
  });

  it('clears the active row when the repository layout changes', () => {
    const initial = createRepositories(3);
    const refreshed = createRepositories(3).map((repository, index) => ({
      ...repository,
      id: index + 101,
      fullName: `other/repository-${index}`,
    }));
    const onSelect = jest.fn();
    const renderElement = (repositories: RepositoryOption[]) =>
      createElement(NewSessionRepositoryPicker, {
        repositories,
        recentRepositories: [],
        partitions: partitionRepositories(repositories, []),
        hasMultiplePlatforms: false,
        isSelected: () => false,
        onSelect,
        onRefresh: () => {},
        isRefreshing: false,
      });
    const { container, rerender, cleanup } = mount(renderElement(initial));
    try {
      pressKey(container, 'ArrowDown');
      const active = container.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
      expect(active?.textContent).toContain('acme/repository-0');

      rerender(renderElement(refreshed));
      expect(container.querySelector('[role="option"][aria-selected="true"]')).toBeNull();

      pressKey(container, 'Enter');
      expect(onSelect).not.toHaveBeenCalled();

      pressKey(container, 'ArrowDown');
      const nextActive = container.querySelector<HTMLElement>(
        '[role="option"][aria-selected="true"]'
      );
      expect(nextActive?.textContent).toContain('other/repository-0');
    } finally {
      cleanup();
    }
  });
});
