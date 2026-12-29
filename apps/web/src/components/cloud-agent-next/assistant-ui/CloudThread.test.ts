import React, { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createRequire } from 'node:module';
import { CloudReadOnlyThread } from './CloudThread';
import { fixtureAssistant, fixtureText } from './__fixtures__/transcript';
import type { CloudProjectionInput } from './presentation-types';
import type { StoredMessage } from '../types';

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => createElement('p', null, children),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

const mockProjection = jest.fn();
jest.mock('./CloudChatRuntimeProvider', () => ({
  CloudChatRuntimeProvider: (props: { projection: CloudProjectionInput; children: ReactNode }) => {
    mockProjection(props.projection);
    return null;
  },
}));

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
  if (!container) throw new Error('CloudThread test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function lastProjection(): CloudProjectionInput {
  const projection = mockProjection.mock.calls.at(-1)?.[0] as CloudProjectionInput | undefined;
  if (!projection) throw new Error('CloudChatRuntimeProvider did not receive a projection');
  return projection;
}

describe('CloudReadOnlyThread message groups', () => {
  it('reuses child fallback groups across unrelated rerenders and rebuilds them when inputs change', async () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    const messages: readonly StoredMessage[] = [
      fixtureAssistant('first', [fixtureText('first-part', 'first')]),
      fixtureAssistant('second', [fixtureText('second-part', 'second')]),
    ];
    const render = async (
      nextMessages: readonly StoredMessage[],
      props: Partial<Parameters<typeof CloudReadOnlyThread>[0]> = {}
    ) => {
      await act(async () =>
        root.render(
          createElement(CloudReadOnlyThread, { messages: nextMessages, child: true, ...props })
        )
      );
      return lastProjection();
    };
    try {
      const initial = await render(messages);
      expect(initial.messageGroups).toEqual([[messages[0]], [messages[1]]]);
      expect(initial.messageGroups).toHaveLength(messages.length);

      const rerendered = await render(messages, { depth: 2 });
      expect(rerendered.messageGroups).toBe(initial.messageGroups);

      const updatedMessages: readonly StoredMessage[] = [
        fixtureAssistant('first', [fixtureText('first-part', 'first updated')]),
        fixtureAssistant('second', [fixtureText('second-part', 'second')]),
      ];
      const updated = await render(updatedMessages);
      expect(updated.messageGroups).not.toBe(initial.messageGroups);
      expect(updated.messageGroups).toEqual([[updatedMessages[0]], [updatedMessages[1]]]);

      const nonChild = await render(updatedMessages, { child: false });
      expect(nonChild.messageGroups).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('forwards explicit groups unchanged and lets grouping mode suppress the fallback', async () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    const messages: readonly StoredMessage[] = [
      fixtureAssistant('first', [fixtureText('first-part', 'first')]),
      fixtureAssistant('second', [fixtureText('second-part', 'second')]),
    ];
    const explicitGroups = [[messages[0]], [messages[1]]];
    const render = async (props: Partial<Parameters<typeof CloudReadOnlyThread>[0]> = {}) => {
      await act(async () =>
        root.render(createElement(CloudReadOnlyThread, { messages, child: true, ...props }))
      );
      return lastProjection();
    };
    try {
      const grouped = await render({ messageGroups: explicitGroups });
      expect(grouped.messageGroups).toBe(explicitGroups);

      const groupingMode = await render({ groupingMode: 'consecutive-assistant' });
      expect(groupingMode.messageGroups).toBeUndefined();

      const nonChild = await render({ child: false });
      expect(nonChild.messageGroups).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });
});
