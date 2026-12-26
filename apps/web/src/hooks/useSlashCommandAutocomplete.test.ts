import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';
import { useSlashCommandAutocomplete } from './useSlashCommandAutocomplete';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type HookOptions = Parameters<typeof useSlashCommandAutocomplete>[0];
type HookResult = ReturnType<typeof useSlashCommandAutocomplete>;

const COMMANDS: SlashCommand[] = [
  {
    trigger: 'github-open',
    label: 'Open Pull Request',
    description: 'Open a pull request',
    expansion: 'Open a pull request',
  },
  {
    trigger: 'github-close',
    label: 'Close Pull Request',
    description: 'Close a pull request',
    expansion: 'Close a pull request',
  },
  {
    trigger: 'linear-issue',
    label: 'Create Linear Issue',
    description: 'Create a Linear issue',
    expansion: 'Create a Linear issue',
  },
];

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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('useSlashCommandAutocomplete test root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function createSelectSpy() {
  return jest.fn<(command: SlashCommand, autoSend: boolean) => void>();
}

let container: HTMLElement;
let cleanupDom: () => void;
let mountedRoot: Root | undefined;
let latestResult: HookResult | undefined;
let renderLog: HookResult[] = [];

function HookProbe({ options }: { options: HookOptions }) {
  const result = useSlashCommandAutocomplete(options);
  latestResult = result;
  renderLog.push(result);
  return null;
}

function mountHook(initialOptions: HookOptions) {
  let options = initialOptions;
  latestResult = undefined;
  renderLog = [];
  act(() => {
    mountedRoot = createRoot(container);
    mountedRoot.render(createElement(HookProbe, { options }));
  });
  return {
    current: () => {
      if (!latestResult) throw new Error('hook result missing');
      return latestResult;
    },
    renders: () => renderLog.slice(),
    update: (patch: Partial<HookOptions>) => {
      options = { ...options, ...patch };
      act(() => {
        mountedRoot?.render(createElement(HookProbe, { options }));
      });
    },
  };
}

function keyDown(
  key: string,
  options: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {}
) {
  const preventDefault = jest.fn();
  const event = {
    key,
    shiftKey: options.shiftKey ?? false,
    preventDefault,
    nativeEvent: {
      isComposing: options.isComposing ?? false,
      keyCode: options.keyCode ?? 0,
    },
  } as unknown as React.KeyboardEvent<HTMLTextAreaElement>;
  let handled = false;
  act(() => {
    if (!latestResult) throw new Error('hook result missing');
    handled = latestResult.handleKeyDown(event);
  });
  return { handled, preventDefault };
}

beforeAll(() => {
  const dom = installDom();
  container = dom.container;
  cleanupDom = dom.cleanup;
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = undefined;
  }
  container.replaceChildren();
  latestResult = undefined;
  renderLog = [];
});

afterAll(() => {
  cleanupDom();
});

describe('useSlashCommandAutocomplete derived state', () => {
  it('shows autocomplete on the first matching render', () => {
    const onSelect = createSelectSpy();
    const hook = mountHook({ value: '/', slashCommands: COMMANDS, onSelect });

    const renders = hook.renders();
    expect(renders.length).toBeGreaterThan(0);
    expect(renders[0]?.showAutocomplete).toBe(true);
    expect(renders[0]?.filteredCommands).toHaveLength(3);
    expect(hook.current().showAutocomplete).toBe(true);
  });

  it('closes immediately on dismissal and reopens after the input stops qualifying', () => {
    const onSelect = createSelectSpy();
    const hook = mountHook({ value: '/', slashCommands: COMMANDS, onSelect });
    expect(hook.current().showAutocomplete).toBe(true);

    act(() => hook.current().setShowAutocomplete(false));
    expect(hook.current().showAutocomplete).toBe(false);

    hook.update({ value: '/github' });
    expect(hook.current().filteredCommands).toHaveLength(2);
    expect(hook.current().showAutocomplete).toBe(false);

    hook.update({ value: 'plain text' });
    expect(hook.current().showAutocomplete).toBe(false);

    hook.update({ value: '/' });
    expect(hook.current().showAutocomplete).toBe(true);

    const escape = keyDown('Escape');
    expect(escape.handled).toBe(true);
    expect(escape.preventDefault).toHaveBeenCalled();
    expect(hook.current().showAutocomplete).toBe(false);

    hook.update({ value: 'plain text' });
    hook.update({ value: '/linear' });
    expect(hook.current().showAutocomplete).toBe(true);
  });

  it('resets selection on narrowing and selects the visible first command', () => {
    const onSelect = createSelectSpy();
    const hook = mountHook({ value: '/', slashCommands: COMMANDS, onSelect });

    const down = keyDown('ArrowDown');
    expect(down.handled).toBe(true);
    expect(hook.current().selectedIndex).toBe(1);

    hook.update({ value: '/github' });
    expect(hook.current().filteredCommands).toHaveLength(2);
    expect(hook.current().selectedIndex).toBe(0);

    const nextDown = keyDown('ArrowDown');
    expect(nextDown.handled).toBe(true);
    expect(hook.current().selectedIndex).toBe(1);

    hook.update({ value: '/linear' });
    expect(hook.current().filteredCommands).toHaveLength(1);
    expect(hook.current().selectedIndex).toBe(0);

    const enter = keyDown('Enter');
    expect(enter.handled).toBe(true);
    expect(enter.preventDefault).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(COMMANDS[2], true);
    expect(hook.current().showAutocomplete).toBe(false);
  });

  it('wraps arrow navigation and ignores IME and inactive events', () => {
    const onSelect = createSelectSpy();
    const hook = mountHook({ value: '/', slashCommands: COMMANDS, onSelect });
    expect(hook.current().selectedIndex).toBe(0);

    keyDown('ArrowDown');
    expect(hook.current().selectedIndex).toBe(1);
    keyDown('ArrowDown');
    expect(hook.current().selectedIndex).toBe(2);
    keyDown('ArrowDown');
    expect(hook.current().selectedIndex).toBe(0);
    keyDown('ArrowUp');
    expect(hook.current().selectedIndex).toBe(2);

    const composing = keyDown('Enter', { isComposing: true });
    expect(composing.handled).toBe(false);
    expect(composing.preventDefault).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(hook.current().selectedIndex).toBe(2);

    const imeKeyCode = keyDown('ArrowDown', { keyCode: 229 });
    expect(imeKeyCode.handled).toBe(false);
    expect(hook.current().selectedIndex).toBe(2);

    hook.update({ value: 'hello' });
    const inactive = keyDown('Enter');
    expect(inactive.handled).toBe(false);
    expect(inactive.preventDefault).not.toHaveBeenCalled();
  });

  it('preserves Enter, Shift+Enter, and Tab autoSend callbacks', () => {
    const onSelect = createSelectSpy();
    const hook = mountHook({ value: '/github', slashCommands: COMMANDS, onSelect });

    const tab = keyDown('Tab');
    expect(tab.handled).toBe(true);
    expect(tab.preventDefault).toHaveBeenCalled();
    expect(onSelect).toHaveBeenLastCalledWith(COMMANDS[0], false);
    expect(hook.current().showAutocomplete).toBe(false);
    onSelect.mockClear();

    hook.update({ value: 'plain text' });
    hook.update({ value: '/github' });
    expect(hook.current().showAutocomplete).toBe(true);

    const shiftEnter = keyDown('Enter', { shiftKey: true });
    expect(shiftEnter.handled).toBe(true);
    expect(shiftEnter.preventDefault).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(COMMANDS[0], false);
    expect(hook.current().showAutocomplete).toBe(false);

    hook.update({ value: 'plain text' });
    hook.update({ value: '/github' });
    expect(hook.current().showAutocomplete).toBe(true);

    const enter = keyDown('Enter');
    expect(enter.handled).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith(COMMANDS[0], true);
    expect(hook.current().showAutocomplete).toBe(false);
  });

  it('scrolls the selected item into view when navigating', () => {
    const scrollIntoView = COMMANDS.map(() => jest.fn());
    const listRef: RefObject<HTMLElement | null> = {
      current: {
        querySelectorAll: () => scrollIntoView.map(scroll => ({ scrollIntoView: scroll })),
      } as unknown as HTMLElement,
    };
    const hook = mountHook({
      value: '/',
      slashCommands: COMMANDS,
      onSelect: createSelectSpy(),
      listRef,
    });

    expect(scrollIntoView[0]).toHaveBeenCalledWith({ block: 'nearest' });
    for (const scroll of scrollIntoView) scroll.mockClear();

    keyDown('ArrowDown');
    expect(hook.current().selectedIndex).toBe(1);
    expect(scrollIntoView[1]).toHaveBeenCalledWith({ block: 'nearest' });
    expect(scrollIntoView[0]).not.toHaveBeenCalled();
  });
});
