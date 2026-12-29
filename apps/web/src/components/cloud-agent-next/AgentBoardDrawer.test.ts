import { createRequire } from 'node:module';
import React, { act, cloneElement, createContext, createElement, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AgentBoard } from '@kilocode/session-ingest-contracts';
import type { AgentBoardState } from '@kilocode/cloud-agent-sdk/agent-board';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import type * as AgentBoardModule from './agent-board';

type MarkdownProps = {
  children: string;
  remarkPlugins?: unknown;
  urlTransform?: unknown;
  components: {
    a: (props: { href?: string; children?: React.ReactNode }) => React.ReactNode;
    img: (props: { alt?: string }) => React.ReactNode;
  };
};
const mockMarkdownProps: MarkdownProps[] = [];
const mockSheetRetention = { retainClosedContent: false };

jest.mock('./CloudAgentProvider', () => ({ useManager: jest.fn() }));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: (props: MarkdownProps) => {
    mockMarkdownProps.push(props);
    return createElement('p', null, props.children);
  },
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));
jest.mock('@/components/ui/sheet', () => {
  const SheetState = createContext({ open: false, onOpenChange: (_open: boolean) => {} });
  const stub =
    (slot: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      createElement('div', { 'data-slot': slot }, children);
  return {
    Sheet: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: React.ReactNode;
    }) => createElement(SheetState.Provider, { value: { open, onOpenChange } }, children),
    SheetTrigger: ({ children }: { children: React.ReactElement<{ onClick?: () => void }> }) => {
      const { open, onOpenChange } = useContext(SheetState);
      return cloneElement(children, { onClick: () => onOpenChange(!open) });
    },
    SheetContent: ({ children }: { children?: React.ReactNode }) => {
      const { open } = useContext(SheetState);
      if (!open && !mockSheetRetention.retainClosedContent) return null;
      return createElement('div', { 'data-slot': 'sheet-content' }, children);
    },
    SheetHeader: stub('sheet-header'),
    SheetTitle: stub('sheet-title'),
    SheetDescription: stub('sheet-description'),
  };
});

jest.mock('./agent-board', () => {
  const actual = jest.requireActual<typeof AgentBoardModule>('./agent-board');
  return { ...actual, projectAgentBoard: jest.fn(actual.projectAgentBoard) };
});

import { AgentBoardDrawer } from './AgentBoardDrawer';
import { projectAgentBoard } from './agent-board';
const projectAgentBoardMock = projectAgentBoard as jest.MockedFunction<typeof projectAgentBoard>;

function boardAt(
  revision: number,
  options: { fromLabel?: string; extraMessages?: AgentBoard['messages']; hasMore?: boolean } = {}
): { status: 'current'; board: AgentBoard } {
  const board: AgentBoard = {
    ownerSessionID: 'ses_root',
    revision,
    messages: [
      {
        id: 'board_1',
        timestamp: 1,
        from: 'ses_child',
        fromLabel: options.fromLabel ?? 'Researcher',
        to: 'main',
        type: 'RESULT',
        body: 'Done ![pixel](https://example.invalid/pixel)',
      },
      ...(options.extraMessages ?? []),
    ],
    hasMore: options.hasMore ?? false,
  };
  return { status: 'current', board };
}

describe('AgentBoardDrawer', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Map<string, unknown>;
  let EventClass: typeof Event;
  const globals = globalThis as typeof globalThis & Record<string, unknown>;

  beforeEach(() => {
    mockMarkdownProps.length = 0;
    mockSheetRetention.retainClosedContent = false;
    projectAgentBoardMock.mockClear();
    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { window, document } = (
      requireFromNext('linkedom') as {
        parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
      }
    ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    EventClass = window.Event as typeof Event;
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    previous = new Map(Object.keys(replacements).map(key => [key, globals[key]]));
    Object.assign(globals, replacements);
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    root = createRoot(container);
  });

  afterEach(() => {
    mockSheetRetention.retainClosedContent = false;
    act(() => root.unmount());
    jest.restoreAllMocks();
    previous.forEach((value, key) => {
      globals[key] = value;
    });
  });

  function render(state: AgentBoardState, onOpenChildSession = jest.fn()) {
    act(() => root.render(createElement(AgentBoardDrawer, { state, onOpenChildSession })));
    return onOpenChildSession;
  }

  function click(element: Element | null | undefined) {
    if (!element) throw new Error('Click target missing');
    act(() => {
      element.dispatchEvent(new EventClass('click', { bubbles: true, cancelable: true }));
    });
  }

  const trigger = () => container.querySelector('button[title="Board"]');

  it('renders nothing for an inactive board', () => {
    render({ status: 'inactive' });
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing for a board with no messages and does not project it', () => {
    render({ status: 'current', board: { ...boardAt(1).board, messages: [] } });
    expect(container.innerHTML).toBe('');
    expect(projectAgentBoardMock).not.toHaveBeenCalled();
  });

  it('does not project the board while the drawer is closed', () => {
    const onOpenChildSession = render(boardAt(1));
    expect(trigger()).not.toBeNull();
    expect(projectAgentBoardMock).not.toHaveBeenCalled();
    render(boardAt(2), onOpenChildSession);
    expect(trigger()?.getAttribute('aria-label')).toBe('Board, new messages');
    expect(projectAgentBoardMock).not.toHaveBeenCalled();
    click(trigger());
    expect(projectAgentBoardMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="sheet-content"]')).not.toBeNull();
  });

  it('shows the unread dot for a revision newer than the one seen', () => {
    render(boardAt(1));
    expect(trigger()?.getAttribute('aria-label')).toBe('Board, new messages');
    click(trigger());
    expect(trigger()?.getAttribute('aria-label')).toBe('Board');
    click(trigger());
    expect(trigger()?.getAttribute('aria-label')).toBe('Board');
    render(boardAt(2));
    expect(trigger()?.getAttribute('aria-label')).toBe('Board, new messages');
  });

  it('opens the agent transcript and keeps messages that arrived while open as seen', () => {
    const onOpenChildSession = render(boardAt(1));
    click(trigger());
    render(boardAt(2), onOpenChildSession);
    click(container.querySelector('button[title="Open Researcher transcript"]'));
    expect(onOpenChildSession).toHaveBeenCalledWith({
      sessionId: 'ses_child',
      description: 'Researcher',
    });
    expect(container.querySelector('[data-slot="sheet-content"]')).toBeNull();
    expect(trigger()?.getAttribute('aria-label')).toBe('Board');
  });

  it('renders Markdown only for newly added rows on live updates and reuses remarkPlugins', () => {
    const initialOnOpenChildSession = render(boardAt(1));
    click(trigger());
    expect(mockMarkdownProps).toHaveLength(1);
    const updatedOnOpenChildSession = jest.fn();
    render(
      boardAt(2, {
        extraMessages: [
          {
            id: 'board_2',
            timestamp: 2,
            from: 'main',
            to: 'ses_child',
            type: 'MESSAGE',
            body: 'New instruction',
          },
        ],
      }),
      updatedOnOpenChildSession
    );
    expect(mockMarkdownProps).toHaveLength(2);
    expect(mockMarkdownProps[1]?.children).toBe('New instruction');
    expect(mockMarkdownProps[0]?.remarkPlugins).toBe(mockMarkdownProps[1]?.remarkPlugins);
    click(container.querySelector('button[title="Open Researcher transcript"]'));
    expect(initialOnOpenChildSession).not.toHaveBeenCalled();
    expect(updatedOnOpenChildSession).toHaveBeenCalledWith({
      sessionId: 'ses_child',
      description: 'Researcher',
    });
    expect(container.querySelector('[data-slot="sheet-content"]')).toBeNull();
    expect(trigger()?.getAttribute('aria-label')).toBe('Board');
  });

  it('re-renders a row when its participant metadata changes on a live update', () => {
    render(boardAt(1));
    click(trigger());
    expect(mockMarkdownProps).toHaveLength(1);
    render(boardAt(2, { fromLabel: 'Reviewer' }));
    expect(mockMarkdownProps).toHaveLength(2);
    expect(container.querySelector('button[title="Open Reviewer transcript"]')).not.toBeNull();
  });

  it('bounds oversized bodies passed to Markdown while preserving short bodies', () => {
    const oversized = 'x'.repeat(5000);
    render(
      boardAt(1, {
        extraMessages: [
          {
            id: 'board_big',
            timestamp: 2,
            from: 'main',
            to: 'ses_child',
            type: 'MESSAGE',
            body: oversized,
          },
        ],
      })
    );
    click(trigger());
    const shortProps = mockMarkdownProps.find(props => props.children.startsWith('Done'));
    const boundedProps = mockMarkdownProps.find(props => props.children.startsWith('xxxx'));
    expect(shortProps?.children).toBe('Done ![pixel](https://example.invalid/pixel)');
    expect(boundedProps).toBeDefined();
    expect(boundedProps!.children.length).toBeGreaterThan(0);
    expect(boundedProps!.children.length).toBeLessThan(oversized.length);
    expect(oversized.startsWith(boundedProps!.children)).toBe(true);
  });

  it('keeps oversized inline and reference links valid at the preview boundary', () => {
    const inlineBody = `[inline](https://example.com/${'x'.repeat(3000)})`;
    const referenceBody = `[reference][target]\n\n${'y'.repeat(3000)}\n\n[target]: https://example.com/ref`;
    render(
      boardAt(1, {
        extraMessages: [
          {
            id: 'board_inline',
            timestamp: 2,
            from: 'main',
            to: 'ses_child',
            type: 'MESSAGE',
            body: inlineBody,
          },
          {
            id: 'board_reference',
            timestamp: 3,
            from: 'main',
            to: 'ses_child',
            type: 'MESSAGE',
            body: referenceBody,
          },
        ],
      })
    );
    click(trigger());
    const inline = mockMarkdownProps.find(props => props.children.startsWith('[inline]'));
    const reference = mockMarkdownProps.find(props => props.children.startsWith('[reference]'));
    expect(inline?.children.length).toBeLessThan(inlineBody.length);
    expect(reference?.children.length).toBeLessThan(referenceBody.length);
    expect(inline?.children).toBe('[inline](https://example.invalid/preview)');
    expect(inline?.children).toMatch(/^\[inline\]\([^)]+\)$/);
    expect(reference?.children.startsWith('[reference][target]')).toBe(true);
    expect(reference?.children).toContain('\n\n[target]: https://example.com/ref');
    expect(reference?.children).toMatch(/^\[reference\]\[target\][\s\S]*\n\n\[target\]: \S+$/);
  });

  it('keeps the last projected messages visible while the drawer animates closed', () => {
    mockSheetRetention.retainClosedContent = true;
    render({ status: 'current', board: { ...boardAt(1).board, hasMore: true } });
    click(trigger());
    expect(container.textContent).toContain('Showing the latest 1 messages');
    click(trigger());
    expect(container.querySelector('[data-slot="sheet-content"]')).not.toBeNull();
    expect(container.textContent).toContain('Showing the latest 1 messages');
    expect(container.textContent).toContain('Done');
  });

  it('bounds total lookahead work for crafted delimiter-heavy bodies', () => {
    const backtickRuns: string[] = [];
    let length = 0;
    for (let run = 1; length < 100_000; run++) {
      backtickRuns.push('`'.repeat(run));
      length += run + 1;
    }
    const adversarial = `${'['.repeat(1456)}${backtickRuns.join('x')}`;
    render(
      boardAt(1, {
        extraMessages: [
          {
            id: 'board_adversarial',
            timestamp: 2,
            from: 'main',
            to: 'ses_child',
            type: 'MESSAGE',
            body: adversarial,
          },
        ],
      })
    );
    click(trigger());
    const props = mockMarkdownProps.find(entry => entry.children.startsWith('['));
    expect(props).toBeDefined();
    expect(props!.children.length).toBeLessThanOrEqual(2000);
    expect(adversarial.startsWith(props!.children)).toBe(true);
  });

  it('checks each distinct unmatched delimiter once against the remainder', () => {
    const body = `${'*_'.repeat(100)}[a](${'x'.repeat(5000)})${'y'.repeat(20_000)}`;
    const originalIncludes = String.prototype.includes;
    let longRemainderScans = 0;
    const spy = jest.spyOn(String.prototype, 'includes').mockImplementation(function (
      this: string,
      search: string,
      position?: number
    ) {
      if (this.length > 1000) longRemainderScans++;
      return originalIncludes.call(this, search, position);
    });
    try {
      render(
        boardAt(1, {
          extraMessages: [
            {
              id: 'board_delimiters',
              timestamp: 2,
              from: 'main',
              to: 'ses_child',
              type: 'MESSAGE',
              body,
            },
          ],
        })
      );
      click(trigger());
    } finally {
      spy.mockRestore();
    }
    expect(longRemainderScans).toBeLessThanOrEqual(4);
  });

  it('shows an agent image as its label and keeps an unsafe link as text', () => {
    render(boardAt(1));
    click(trigger());
    const props = mockMarkdownProps.at(-1);
    expect(props?.urlTransform).toBe(toSafeHttpUrl);
    expect(toSafeHttpUrl('javascript:alert(1)')).toBeUndefined();
    act(() =>
      root.render(
        createElement(
          'div',
          null,
          props?.components.img({ alt: 'pixel' }),
          props?.components.a({ href: undefined, children: ' link' })
        )
      )
    );
    expect(container.innerHTML).toBe('<div>pixel link</div>');
  });
});
