import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { normalizeTerminalOutput as normalizeTerminalOutputImpl } from '@kilocode/app-shared/control-plane';
import type { BashToolCard as BashToolCardComponent } from './BashToolCard';
import type { ToolPart, ToolState } from './types';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);
jest.mock('@kilocode/app-shared/control-plane', () => {
  const actual = jest.requireActual('@kilocode/app-shared/control-plane');
  return {
    ...actual,
    normalizeTerminalOutput: jest.fn(actual.normalizeTerminalOutput),
  };
});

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
  if (!container) throw new Error('BashToolCard test root missing');
  document.getSelection = () => null;
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function bashPart(state: ToolState): ToolPart {
  return {
    id: 'part',
    sessionID: 'session',
    messageID: 'message',
    type: 'tool',
    callID: 'call',
    tool: 'bash',
    state,
  };
}

function runningPart(output: string): ToolPart {
  return bashPart({
    status: 'running',
    input: { command: 'seq 1 12' },
    metadata: { output },
    time: { start: 1 },
  });
}

describe('BashToolCard streaming output', () => {
  let BashToolCard: typeof BashToolCardComponent;
  let normalizeTerminalOutput: jest.Mock;
  let root: Root | undefined;
  let container: HTMLElement;
  let cleanup: () => void;

  beforeAll(async () => {
    normalizeTerminalOutput = normalizeTerminalOutputImpl as unknown as jest.Mock;
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    ({ BashToolCard } = await import('./BashToolCard'));
  });

  beforeEach(() => {
    normalizeTerminalOutput.mockClear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.replaceChildren();
  });

  afterAll(() => cleanup());

  function render(part: ToolPart) {
    root = createRoot(container);
    act(() => {
      root?.render(createElement(BashToolCard, { toolPart: part }));
    });
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('BashToolCard trigger missing');
    act(() => {
      const pointerDown = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.assign(pointerDown, { clientX: 10, clientY: 20 });
      trigger.dispatchEvent(pointerDown);
      const click = new Event('click', { bubbles: true, cancelable: true });
      Object.assign(click, { clientX: 10, clientY: 20, detail: 1 });
      trigger.dispatchEvent(click);
    });
    return container.querySelector<HTMLPreElement>('pre[aria-label="Output"]');
  }

  it('uses a short autoscrolling window while the command streams and keeps every line', () => {
    const lines = Array.from({ length: 12 }, (_, index) => `STREAM_B_${index + 1}`);
    const pre = render(runningPart(lines.join('\n')));

    expect(pre).not.toBeNull();
    expect(pre?.className).toContain('max-h-24');
    expect(pre?.className).not.toContain('max-h-80');
    expect(pre?.getAttribute('aria-busy')).toBe('true');
    expect(pre?.textContent).toBe(lines.join('\n'));
  });

  it('expands to the full output window once the command completes', () => {
    const pre = render(
      bashPart({
        status: 'completed',
        input: { command: 'seq 1 12' },
        output: 'STREAM_B_1\nSTREAM_B_12',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      })
    );

    expect(pre?.className).toContain('max-h-80');
    expect(pre?.className).not.toContain('max-h-24');
    expect(pre?.getAttribute('aria-busy')).toBeNull();
    expect(pre?.textContent).toBe('STREAM_B_1\nSTREAM_B_12');
  });

  it('does not normalize or trim output while the card stays collapsed', () => {
    const raw = Array.from({ length: 40 }, (_, index) => `COLLAPSED_${index}`).join('\n');
    const originalTrim = String.prototype.trim;
    const trimmed: string[] = [];
    String.prototype.trim = function (this: string) {
      trimmed.push(String(this));
      return originalTrim.call(this);
    };
    try {
      root = createRoot(container);
      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart(raw) }));
      });
    } finally {
      String.prototype.trim = originalTrim;
    }

    expect(normalizeTerminalOutput).not.toHaveBeenCalled();
    expect(trimmed.some(value => value.includes('COLLAPSED_'))).toBe(false);
    expect(container.textContent).toContain('seq 1 12');
  });

  it('normalizes output once the card expands', () => {
    const raw = 'EXPANDED_OUTPUT';
    root = createRoot(container);
    act(() => {
      root?.render(createElement(BashToolCard, { toolPart: runningPart(raw) }));
    });
    expect(normalizeTerminalOutput).not.toHaveBeenCalled();

    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('BashToolCard trigger missing');
    act(() => {
      const click = new Event('click', { bubbles: true, cancelable: true });
      Object.assign(click, { detail: 1 });
      trigger.dispatchEvent(click);
    });

    expect(normalizeTerminalOutput).toHaveBeenCalledTimes(1);
    expect(normalizeTerminalOutput).toHaveBeenCalledWith(raw);
    expect(container.querySelector('pre[aria-label="Output"]')?.textContent).toBe(raw);
  });

  it('pins the streaming output to the bottom until the reader scrolls up', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    try {
      root = createRoot(container);
      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart('a\nb') }));
      });
      const trigger = container.querySelector('button');
      if (!trigger) throw new Error('BashToolCard trigger missing');
      act(() => {
        const click = new Event('click', { bubbles: true, cancelable: true });
        Object.assign(click, { detail: 1 });
        trigger.dispatchEvent(click);
      });
      const pre = container.querySelector<HTMLPreElement>('pre[aria-label="Output"]');
      if (!pre) throw new Error('streaming output window missing');

      let scrollHeight = 400;
      Object.defineProperty(pre, 'scrollHeight', { configurable: true, get: () => scrollHeight });
      Object.defineProperty(pre, 'clientHeight', { configurable: true, get: () => 100 });

      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart('a\nb\nc') }));
      });
      scrollHeight = 500;
      act(() => {
        jest.advanceTimersByTime(64);
      });
      expect(pre.textContent).toBe('a\nb\nc');
      expect(pre.scrollTop).toBe(500);

      pre.scrollTop = 0;
      act(() => {
        pre.dispatchEvent(new Event('scroll'));
      });
      scrollHeight = 600;
      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart('a\nb\nc\nd') }));
      });
      act(() => {
        jest.advanceTimersByTime(64);
      });
      expect(pre.textContent).toBe('a\nb\nc\nd');
      expect(pre.scrollTop).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('scrolls when a coalesced output snapshot flushes to the DOM', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    try {
      root = createRoot(container);
      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart('a\nb') }));
      });
      const trigger = container.querySelector('button');
      if (!trigger) throw new Error('BashToolCard trigger missing');
      act(() => {
        const click = new Event('click', { bubbles: true, cancelable: true });
        Object.assign(click, { detail: 1 });
        trigger.dispatchEvent(click);
      });
      const pre = container.querySelector<HTMLPreElement>('pre[aria-label="Output"]');
      if (!pre) throw new Error('streaming output window missing');

      let scrollHeight = 400;
      Object.defineProperty(pre, 'scrollHeight', { configurable: true, get: () => scrollHeight });
      Object.defineProperty(pre, 'clientHeight', { configurable: true, get: () => 100 });
      act(() => {
        root?.render(createElement(BashToolCard, { toolPart: runningPart('a\nb\nc') }));
      });

      expect(pre.textContent).toBe('a\nb');
      scrollHeight = 520;
      act(() => {
        jest.advanceTimersByTime(64);
      });
      expect(pre.textContent).toBe('a\nb\nc');
      expect(pre.scrollTop).toBe(520);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the error output and exit state when the command fails', () => {
    render(
      bashPart({
        status: 'error',
        input: { command: 'exit 7' },
        error: 'EXPECTED_B_FAILURE',
        time: { start: 1, end: 2 },
      })
    );

    const error = container.querySelector('pre[aria-label="Error"]');
    expect(error?.textContent).toBe('EXPECTED_B_FAILURE');
    expect(container.textContent).toContain('Failed');
  });

  it('labels a workspace-root cwd as the repo root', () => {
    render(
      bashPart({
        status: 'completed',
        input: {
          command: 'ls',
          workdir: '/workspace/a7e4d40b-c28c-4df1-9a1e-f88e7eb467f1/sessions/ses_abc',
        },
        output: '',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      })
    );

    expect(container.textContent).toContain('cwd: .');
    expect(container.textContent).not.toContain('ses_abc');
  });

  it('shortens a workspace root in the command preview', () => {
    render(
      bashPart({
        status: 'completed',
        input: { command: 'ls /workspace/user-1/sessions/ses_abc' },
        output: '',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      })
    );
    expect(container.textContent).toContain('ls .');
  });

  it('leaves names that only start with app untouched in the command preview', () => {
    render(
      bashPart({
        status: 'completed',
        input: { command: 'ls /workspace/application/a.ts' },
        output: '',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      })
    );
    expect(container.textContent).toContain('/workspace/application/a.ts');
  });
});
