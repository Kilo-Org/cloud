import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';

import type { ProfileInstruction } from '@/hooks/useCloudAgentProfiles';
import type { InstructionsTab as InstructionsTabComponent } from './InstructionsTab';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const SMALL_FIRST_CONTENT = '  First small rule\n\nLine two.\n';
const SMALL_SECOND_CONTENT = 'Second small rule: SMALL_RULE_TWO';
const LARGE_FIRST_CONTENT = `  First large rule\n\n${'a'.repeat(20_000)}\n`;
const LARGE_SECOND_CONTENT = `Second large rule: LARGE_RULE_TWO\n${'b'.repeat(20_000)}\n`;

function makeInstruction(
  index: number,
  name: string,
  content: string,
  enabled = true
): ProfileInstruction {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name,
    content,
    enabled,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('InstructionsTab', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let InstructionsTab: typeof InstructionsTabComponent;

  beforeEach(async () => {
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
    );
    Object.assign(globals, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as HTMLElement;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    ({ InstructionsTab } = await import('./InstructionsTab'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderTab(items: ProfileInstruction[]): Promise<HTMLElement> {
    await act(async () => {
      root?.render(createElement(InstructionsTab, { instructions: items }));
    });
    if (!container) throw new Error('Test root missing');
    return container;
  }

  function toggleFor(element: HTMLElement, name: string): HTMLButtonElement {
    const button = Array.from(element.querySelectorAll('button')).find(candidate =>
      candidate.getAttribute('aria-label')?.includes(`${name}.md`)
    );
    if (!button) throw new Error(`Toggle for ${name} missing`);
    return button;
  }

  function bulkToggle(element: HTMLElement): HTMLButtonElement {
    const button = Array.from(element.querySelectorAll('button')).find(
      candidate =>
        candidate.textContent === 'Expand all' || candidate.textContent === 'Collapse all'
    );
    if (!button) throw new Error('Bulk toggle missing');
    return button;
  }

  function press(element: HTMLElement): void {
    element.dispatchEvent(new Event('click', { bubbles: true }));
  }

  it('defers large instruction bodies initially and mounts only expanded rows', async () => {
    const largeInstructions = [
      makeInstruction(1, 'first', LARGE_FIRST_CONTENT, true),
      makeInstruction(2, 'second', LARGE_SECOND_CONTENT, false),
    ];
    const element = await renderTab(largeInstructions);

    expect(element.querySelectorAll('pre')).toHaveLength(0);
    expect(element.textContent).not.toContain('First large rule');
    expect(element.textContent).not.toContain('LARGE_RULE_TWO');

    // Cheap header metadata remains visible while collapsed.
    expect(element.textContent).toContain('first.md');
    expect(element.textContent).toContain('second.md');
    expect(element.textContent).toContain('Disabled');
    expect(element.textContent).toContain(`${(LARGE_FIRST_CONTENT.length / 1024).toFixed(1)} KB`);
    expect(element.textContent).toContain('.kilocode/rules/first.md');
    expect(element.textContent).toContain('.kilocode/rules/second.md');
    expect(element.textContent).toContain('0 of 2 file bodies shown');

    const firstToggle = toggleFor(element, 'first');
    const secondToggle = toggleFor(element, 'second');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
    expect(secondToggle.getAttribute('aria-expanded')).toBe('false');
    expect(firstToggle.getAttribute('aria-controls')).toBeNull();

    await act(async () => press(firstToggle));

    const pre = element.querySelector('pre');
    expect(element.querySelectorAll('pre')).toHaveLength(1);
    expect(pre?.textContent).toBe(LARGE_FIRST_CONTENT);
    const contentId = firstToggle.getAttribute('aria-controls');
    expect(contentId).toBeTruthy();
    expect(element.ownerDocument.getElementById(contentId!)).toBe(pre);
    expect(element.textContent).not.toContain('LARGE_RULE_TWO');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('true');
    expect(secondToggle.getAttribute('aria-expanded')).toBe('false');

    await act(async () => press(firstToggle));
    expect(element.querySelectorAll('pre')).toHaveLength(0);
    expect(element.textContent).not.toContain('First large rule');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
    expect(firstToggle.getAttribute('aria-controls')).toBeNull();

    // Users can expand or collapse every file in one action.
    await act(async () => press(bulkToggle(element)));
    expect(element.querySelectorAll('pre')).toHaveLength(2);
    expect(element.textContent).toContain('First large rule');
    expect(element.textContent).toContain('LARGE_RULE_TWO');
    expect(bulkToggle(element).textContent).toBe('Collapse all');

    await act(async () => press(bulkToggle(element)));
    expect(element.querySelectorAll('pre')).toHaveLength(0);
    expect(bulkToggle(element).textContent).toBe('Expand all');
  });

  it('bounds initially mounted rows when many instruction files exceed the budget', async () => {
    const manyInstructions = Array.from({ length: 20 }, (_, index) =>
      makeInstruction(index + 1, `rule-${index}`, `Body ${index}: ${'z'.repeat(1_000)}`)
    );
    const element = await renderTab(manyInstructions);

    // At most 8 rows (and <= 16 KiB) mount initially instead of all 20.
    const mountedPres = element.querySelectorAll('pre');
    expect(mountedPres.length).toBeGreaterThan(0);
    expect(mountedPres.length).toBeLessThanOrEqual(8);
    expect(element.textContent).toContain('rule-0.md');
    expect(element.textContent).toContain('rule-19.md');
    expect(element.textContent).not.toContain('Body 19:');
  });

  it('keeps small instruction profiles expanded by default while allowing collapse', async () => {
    const smallInstructions = [
      makeInstruction(1, 'first', SMALL_FIRST_CONTENT, true),
      makeInstruction(2, 'second', SMALL_SECOND_CONTENT, false),
    ];
    const element = await renderTab(smallInstructions);

    const pres = element.querySelectorAll('pre');
    expect(pres).toHaveLength(2);
    expect(pres[0]?.textContent).toBe(SMALL_FIRST_CONTENT);
    expect(pres[1]?.textContent).toBe(SMALL_SECOND_CONTENT);
    expect(element.textContent).not.toContain('Expand all');
    expect(element.textContent).not.toContain('Collapse all');

    const firstToggle = toggleFor(element, 'first');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('true');

    await act(async () => press(firstToggle));
    expect(element.querySelectorAll('pre')).toHaveLength(1);
    expect(element.textContent).not.toContain('First small rule');
    expect(element.textContent).toContain('SMALL_RULE_TWO');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('resets bulk expansion when switching to another profile instructions list', async () => {
    const profileA = [
      makeInstruction(1, 'alpha-one', LARGE_FIRST_CONTENT),
      makeInstruction(2, 'alpha-two', LARGE_SECOND_CONTENT),
    ];
    const profileB = [
      makeInstruction(3, 'beta-one', LARGE_FIRST_CONTENT),
      makeInstruction(4, 'beta-two', LARGE_SECOND_CONTENT),
    ];

    const element = await renderTab(profileA);
    await act(async () => press(bulkToggle(element)));
    expect(element.querySelectorAll('pre')).toHaveLength(2);

    await renderTab(profileB);
    expect(element.querySelectorAll('pre')).toHaveLength(0);
    expect(element.textContent).toContain('beta-one.md');
    expect(element.textContent).not.toContain('First large rule');
  });

  it('keeps the empty state unchanged', async () => {
    const element = await renderTab([]);
    expect(element.querySelectorAll('pre')).toHaveLength(0);
    expect(element.textContent).toContain('No instruction files yet.');
  });
});
