import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { copyTextToClipboard, useCopyToClipboard } from './useCopyToClipboard';

function createDom() {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

  const textareaProto =
    (window as unknown as { HTMLTextAreaElement?: { prototype: object } }).HTMLTextAreaElement
      ?.prototype ?? Object.getPrototypeOf(document.createElement('textarea'));
  Object.assign(textareaProto, {
    focus: () => {},
    select: () => {},
  });

  const navigatorStub: { clipboard?: { writeText?: jest.Mock }; userAgent: string } = {
    userAgent: 'node',
  };
  const globals = {
    window,
    document,
    navigator: navigatorStub,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  return {
    window,
    document,
    navigatorStub,
    cleanup: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

describe('copyTextToClipboard', () => {
  let dom: ReturnType<typeof createDom>;

  beforeEach(() => {
    dom = createDom();
  });

  afterEach(() => {
    dom.cleanup();
  });

  it('uses the clipboard API when available', async () => {
    const writeText = jest.fn(async () => {});
    dom.navigatorStub.clipboard = { writeText };

    await expect(copyTextToClipboard('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(dom.document.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('runs the fallback synchronously when the clipboard API is unavailable', async () => {
    const execCommand = jest.fn(() => true);
    dom.document.execCommand = execCommand;

    const result = copyTextToClipboard('hello');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(dom.document.querySelectorAll('textarea')).toHaveLength(0);
    await expect(result).resolves.toBe(true);
  });

  it('falls back to execCommand when the clipboard API rejects', async () => {
    const writeText = jest.fn(async () => {
      throw new Error('denied');
    });
    dom.navigatorStub.clipboard = { writeText };
    const execCommand = jest.fn(() => true);
    dom.document.execCommand = execCommand;

    await expect(copyTextToClipboard('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(dom.document.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('reports failure when execCommand returns false', async () => {
    dom.document.execCommand = jest.fn(() => false);

    await expect(copyTextToClipboard('hello')).resolves.toBe(false);
    expect(dom.document.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('removes the textarea and reports failure when execCommand throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    dom.document.execCommand = jest.fn(() => {
      throw new Error('copy failed');
    });

    try {
      await expect(copyTextToClipboard('hello')).resolves.toBe(false);
      expect(dom.document.querySelectorAll('textarea')).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('useCopyToClipboard', () => {
  let dom: ReturnType<typeof createDom>;
  let root: Root | undefined;

  beforeEach(async () => {
    dom = createDom();
    jest.useFakeTimers();
    const { createRoot } = await import('react-dom/client');
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    jest.useRealTimers();
    dom.cleanup();
  });

  function renderHook() {
    let latest: ReturnType<typeof useCopyToClipboard> | undefined;
    function Probe() {
      latest = useCopyToClipboard();
      return null;
    }
    act(() => {
      root?.render(createElement(Probe));
    });
    if (!latest) throw new Error('Hook did not render');
    return () => {
      if (!latest) throw new Error('Hook did not render');
      return latest;
    };
  }

  it('marks copied and resets after 2000ms on success', async () => {
    dom.navigatorStub.clipboard = { writeText: jest.fn(async () => {}) };
    const current = renderHook();

    await act(async () => {
      await current().copy('hello');
    });
    expect(current().copied).toBe(true);

    act(() => {
      jest.advanceTimersByTime(1999);
    });
    expect(current().copied).toBe(true);

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(current().copied).toBe(false);
  });

  it('does not mark copied when the fallback copy fails', async () => {
    dom.document.execCommand = jest.fn(() => false);
    const current = renderHook();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

    await act(async () => {
      await current().copy('hello');
    });
    expect(current().copied).toBe(false);
    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(false);
    setTimeoutSpy.mockRestore();
  });

  it('does not mark copied or schedule a timer after unmount', async () => {
    let resolveWrite!: () => void;
    const writeText = jest.fn(
      () =>
        new Promise<void>(resolve => {
          resolveWrite = resolve;
        })
    );
    dom.navigatorStub.clipboard = { writeText };
    const current = renderHook();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const copyPromise = current().copy('hello');

    act(() => root?.unmount());
    root = undefined;
    await act(async () => {
      resolveWrite();
      await copyPromise;
    });

    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(false);
    setTimeoutSpy.mockRestore();
  });
});
