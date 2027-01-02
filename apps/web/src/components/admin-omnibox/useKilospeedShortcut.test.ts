import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { useKilospeedShortcut } from './useKilospeedShortcut';

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, any>;
    document: Document;
  };
};

type TestDom = ReturnType<typeof installDom>;

function installDom() {
  const linkedom = createRequire(__filename)('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as Record<string, unknown>;
  const names = [
    'window',
    'document',
    'HTMLElement',
    'SVGElement',
    'Element',
    'Node',
    'Event',
    'CustomEvent',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const previous = new Map(names.map(name => [name, globals[name]]));
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Test root missing');
  return {
    window,
    document,
    container: container as unknown as HTMLElement,
    cleanup: () => {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function ShortcutHarness({ onActivate }: { onActivate: () => void }) {
  useKilospeedShortcut(onActivate);
  return null;
}

type KeyDownListener = (event: KeyboardEvent) => void;

let mounted: { root: Root; cleanup: () => void } | undefined;

function mountShortcut(onActivate: () => void): {
  dom: TestDom;
  listener: KeyDownListener;
} {
  const dom = installDom();
  const added = jest.spyOn(dom.window, 'addEventListener');
  const root = createRoot(dom.container);
  act(() => {
    root.render(React.createElement(ShortcutHarness, { onActivate }));
  });
  mounted = { root, cleanup: dom.cleanup };
  const listeners = added.mock.calls
    .filter(([type]) => type === 'keydown')
    .map(([, listener]) => listener as unknown as KeyDownListener);
  const listener = listeners.at(-1);
  if (!listener) throw new Error('keydown listener missing');
  return { dom, listener };
}

function createKeyEvent(dom: TestDom, key: string): KeyboardEvent {
  const event = new dom.window.Event('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'key', { value: key });
  return event as KeyboardEvent;
}

function createSyntheticEvent(target: EventTarget | null, key: string) {
  const preventDefault = jest.fn();
  const stopPropagation = jest.fn();
  return {
    event: {
      key,
      target,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      preventDefault,
      stopPropagation,
    } as unknown as KeyboardEvent,
    preventDefault,
    stopPropagation,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
}

const editableTargetCases: Array<[string, (document: Document) => HTMLElement]> = [
  [
    'input',
    document => {
      const target = document.createElement('input');
      document.body.appendChild(target);
      return target;
    },
  ],
  [
    'textarea',
    document => {
      const target = document.createElement('textarea');
      document.body.appendChild(target);
      return target;
    },
  ],
  [
    'contenteditable="true"',
    document => {
      const target = document.createElement('div');
      target.setAttribute('contenteditable', 'true');
      document.body.appendChild(target);
      return target;
    },
  ],
  [
    'isContentEditable',
    document => {
      const target = document.createElement('div');
      Object.defineProperty(target, 'isContentEditable', { configurable: true, value: true });
      document.body.appendChild(target);
      return target;
    },
  ],
];

afterEach(() => {
  if (mounted) {
    act(() => mounted?.root.unmount());
    mounted.cleanup();
    mounted = undefined;
  }
  jest.restoreAllMocks();
});

describe('useKilospeedShortcut', () => {
  it('continues handling the shortcut for document targets', async () => {
    const onActivate = jest.fn();
    const { dom } = mountShortcut(onActivate);

    await act(async () => {
      dom.document.dispatchEvent(createKeyEvent(dom, 'k'));
      dom.document.dispatchEvent(createKeyEvent(dom, 's'));
    });
    await flushMicrotasks();

    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('continues handling the shortcut for window targets', async () => {
    const onActivate = jest.fn();
    const { dom } = mountShortcut(onActivate);

    await act(async () => {
      dom.window.dispatchEvent(createKeyEvent(dom, 'k'));
      dom.window.dispatchEvent(createKeyEvent(dom, 's'));
    });
    await flushMicrotasks();

    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('continues handling the shortcut for SVGElement targets', async () => {
    const onActivate = jest.fn();
    const { dom } = mountShortcut(onActivate);
    const svg = dom.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    dom.document.body.appendChild(svg);

    await act(async () => {
      svg.dispatchEvent(createKeyEvent(dom, 'k'));
      svg.dispatchEvent(createKeyEvent(dom, 's'));
    });
    await flushMicrotasks();

    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('continues handling the shortcut when the event target is null', async () => {
    const onActivate = jest.fn();
    const { listener } = mountShortcut(onActivate);

    await act(async () => {
      listener(createSyntheticEvent(null, 'k').event);
      listener(createSyntheticEvent(null, 's').event);
    });
    await flushMicrotasks();

    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it.each(editableTargetCases)(
    'ignores the shortcut when the target is %s',
    async (_label, createTarget) => {
      const onActivate = jest.fn();
      const { dom } = mountShortcut(onActivate);
      const target = createTarget(dom.document);

      await act(async () => {
        target.dispatchEvent(createKeyEvent(dom, 'k'));
        target.dispatchEvent(createKeyEvent(dom, 's'));
      });
      await flushMicrotasks();

      expect(onActivate).not.toHaveBeenCalled();
    }
  );

  it('triggers on ks and kilospeed for non-editable HTMLElement targets', async () => {
    const onActivate = jest.fn();
    const { dom, listener } = mountShortcut(onActivate);
    const button = dom.document.createElement('button');
    dom.document.body.appendChild(button);

    const firstK = createSyntheticEvent(button, 'k');
    const firstS = createSyntheticEvent(button, 's');
    await act(async () => {
      listener(firstK.event);
      listener(firstS.event);
    });
    await flushMicrotasks();

    expect(firstS.preventDefault).toHaveBeenCalledTimes(1);
    expect(firstS.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledTimes(1);

    for (const key of 'kilospeed') {
      const { event } = createSyntheticEvent(button, key);
      await act(async () => {
        listener(event);
      });
    }
    await flushMicrotasks();

    expect(onActivate).toHaveBeenCalledTimes(2);
  });
});
