import { createRequire } from 'node:module';
import React, { act, createElement, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BackgroundResult } from '@kilocode/cloud-agent-sdk/background-result';
import type {
  BackgroundResultCard as BackgroundResultCardComponent,
  getBackgroundResultExpansionAtom as getBackgroundResultExpansionAtomType,
} from './BackgroundResultCard';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (
    requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
    }
  ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('BackgroundResultCard test root missing');
  document.getSelection = () => null;
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function noticeResult(output: string): BackgroundResult {
  return {
    kind: 'notice',
    state: 'completed',
    outcome: 'finished',
    description: 'Notice description',
    output,
  };
}

describe('BackgroundResultCard expansion state', () => {
  let BackgroundResultCard: typeof BackgroundResultCardComponent;
  let getBackgroundResultExpansionAtom: typeof getBackgroundResultExpansionAtomType;
  let root: Root | undefined;
  let container: HTMLElement;
  let cleanup: () => void;

  beforeAll(async () => {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    ({ BackgroundResultCard, getBackgroundResultExpansionAtom } =
      await import('./BackgroundResultCard'));
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.replaceChildren();
  });

  afterAll(() => cleanup());

  function clickTrigger(card: ParentNode) {
    const trigger = card.querySelector('button');
    if (!trigger) throw new Error('BackgroundResultCard trigger missing');
    act(() => {
      const pointerDown = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.assign(pointerDown, { clientX: 10, clientY: 20 });
      trigger.dispatchEvent(pointerDown);
      const click = new Event('click', { bubbles: true, cancelable: true });
      Object.assign(click, { clientX: 10, clientY: 20, detail: 1 });
      trigger.dispatchEvent(click);
    });
  }

  function noticeOutput(card: ParentNode): string | null | undefined {
    return card.querySelector<HTMLPreElement>('pre[aria-label="Agent notice"]')?.textContent;
  }

  it('re-renders only the toggled card and leaves sibling cards untouched', () => {
    const renderCounts = [0, 0];
    const cards = [
      { part: { id: 'isolation-part-a', sessionID: 'isolation-session' }, output: 'A output' },
      { part: { id: 'isolation-part-b', sessionID: 'isolation-session' }, output: 'B output' },
    ];
    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(
          React.Fragment,
          null,
          ...cards.map((card, index) =>
            createElement(
              Profiler,
              {
                key: card.part.id,
                id: card.part.id,
                onRender: () => {
                  renderCounts[index] += 1;
                },
              },
              createElement(BackgroundResultCard, {
                part: card.part,
                result: noticeResult(card.output),
              })
            )
          )
        )
      );
    });

    const cardElements = container.querySelectorAll('[data-tool-card]');
    expect(cardElements).toHaveLength(2);
    expect(renderCounts[0]).toBeGreaterThan(0);
    expect(renderCounts[1]).toBeGreaterThan(0);
    const siblingCountBeforeToggle = renderCounts[1];

    clickTrigger(cardElements[0]);

    expect(noticeOutput(cardElements[0])).toBe('A output');
    expect(noticeOutput(cardElements[1])).toBeUndefined();
    expect(renderCounts[0]).toBeGreaterThan(1);
    expect(renderCounts[1]).toBe(siblingCountBeforeToggle);
  });

  it('defaults to collapsed and keeps expansion across unmount and remount', () => {
    const part = { id: 'persistence-part', sessionID: 'persistence-session' };

    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(BackgroundResultCard, { part, result: noticeResult('Persisted output') })
      );
    });
    expect(noticeOutput(container)).toBeUndefined();

    const firstCard = container.querySelector('[data-tool-card]');
    if (!firstCard) throw new Error('BackgroundResultCard missing');
    clickTrigger(firstCard);
    expect(noticeOutput(firstCard)).toBe('Persisted output');

    act(() => root?.unmount());
    root = undefined;
    container.replaceChildren();

    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(BackgroundResultCard, { part, result: noticeResult('Persisted output') })
      );
    });
    expect(noticeOutput(container)).toBe('Persisted output');

    const remountedCard = container.querySelector('[data-tool-card]');
    if (!remountedCard) throw new Error('BackgroundResultCard missing after remount');
    clickTrigger(remountedCard);
    expect(noticeOutput(remountedCard)).toBeUndefined();
  });

  it('bounds the keyed atom registry to 512 entries and evicts the oldest entry', () => {
    const insertedKeys = Array.from(
      { length: 1024 },
      (_, index) => `bounded-session/part-${index}`
    );
    for (const key of insertedKeys) {
      getBackgroundResultExpansionAtom(key);
    }

    const keys = insertedKeys.slice(512);
    const atoms = keys.map(key => getBackgroundResultExpansionAtom(key));
    const firstAtom = atoms[0];
    for (let index = 0; index < keys.length; index += 1) {
      expect(getBackgroundResultExpansionAtom(keys[index])).toBe(atoms[index]);
    }

    const overflowAtom = getBackgroundResultExpansionAtom('bounded-session/overflow-part');

    expect(getBackgroundResultExpansionAtom('bounded-session/overflow-part')).toBe(overflowAtom);
    expect(getBackgroundResultExpansionAtom(keys[1])).toBe(atoms[1]);
    expect(getBackgroundResultExpansionAtom(keys[0])).not.toBe(firstAtom);
  });
});
