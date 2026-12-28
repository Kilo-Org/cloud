import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { describe, expect, it, jest } from '@jest/globals';

const mockUseQuery = jest.fn();
const mockQueryOptions = jest.fn((_input: unknown, options?: unknown) => options);
const mockMutationOptions = jest.fn((_input: unknown, options?: unknown) => options);
const mockPathKey = jest.fn(() => [['admin', 'aiAttribution', 'getDebugData']]);
const mockInvalidateQueries = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => ({ mutate: jest.fn(), isPending: false, variables: undefined }),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      aiAttribution: {
        getDebugData: { queryOptions: mockQueryOptions, pathKey: mockPathKey },
        deleteAttribution: { mutationOptions: mockMutationOptions },
      },
    },
  }),
}));
jest.mock('@/components/ui/accordion', () => ({
  Accordion: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  AccordionItem: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  AccordionTrigger: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
  AccordionContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('./OrganizationCombobox', () => ({ OrganizationCombobox: () => null }));
jest.mock('./CodeIndexingCombobox', () => ({
  ProjectCombobox: () => null,
  FilePathCombobox: () => null,
  BranchCombobox: () => null,
}));

type Summary = {
  total_attributions: number;
  total_lines_added: number;
  total_lines_removed: number;
  by_status: Record<string, number>;
  by_branch: Record<string, number>;
};

const summary: Summary = {
  total_attributions: 1,
  total_lines_added: 1,
  total_lines_removed: 0,
  by_status: { accepted: 1 },
  by_branch: { main: 1 },
};

const instanceSummary: Summary = {
  total_attributions: 3,
  total_lines_added: 3,
  total_lines_removed: 0,
  by_status: { accepted: 3 },
  by_branch: { main: 2, feature: 1 },
};

const attribution = {
  id: 1,
  user_id: 'user-1',
  organization_id: 'org-1',
  project_id: 'P/src',
  branch: 'main',
  file_path: 'a.ts',
  status: 'accepted',
  task_id: 'task-a',
  created_at: '2026-10-31 23:58:40',
  lines_added: [
    {
      id: 1,
      attributions_metadata_id: 1,
      line_number: 3,
      line_hash: 'a'.repeat(40),
    },
  ],
  lines_removed: [],
};

function debugResponse(
  instance_summary?: typeof instanceSummary,
  nextCursor?: { created_at: string; id: number } | null
) {
  return {
    success: true as const,
    data: {
      doKey: 'org-1/P/src/a.ts',
      attributions: [attribution],
      summary,
      ...(instance_summary === undefined ? {} : { instance_summary }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  };
}

async function renderPanel(debugData: unknown) {
  mockUseQuery.mockReturnValue({ data: debugData, isLoading: false, error: null });
  // Imported after the mocks are set up, because the hoisted jest.mock factories
  // close over these module-scope spies and would read them before assignment.
  const { AIAttributionDebug } = await import('./AIAttributionDebug');
  return renderToStaticMarkup(React.createElement(AIAttributionDebug));
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

/**
 * Installs the DOM react-dom/client needs before it is loaded. The interactive paging test
 * drives real clicks, which the static renderer cannot do.
 */
function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    DocumentFragment: (window as unknown as { DocumentFragment: unknown }).DocumentFragment,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { window, container: container as HTMLElement };
}

describe('attribution debug panel totals', () => {
  it('labels the cards as the selected target and reports the instance totals separately', async () => {
    const html = await renderPanel(debugResponse(instanceSummary));

    expect(html).toContain('Counts for the selected target');
    expect(html).toContain('This instance holds 3 attributions in total');
    expect(html).toContain('Attribution #1');
  });

  it('omits the instance line when the target carries every record', async () => {
    const html = await renderPanel(debugResponse(summary));

    expect(html).toContain('Counts for the selected target');
    expect(html).not.toContain('This instance holds');
  });

  it('renders the listing when the worker answers without the instance totals', async () => {
    const html = await renderPanel(debugResponse(undefined));

    expect(html).toContain('Attribution #1');
    expect(html).not.toContain('Counts for the selected target');
    expect(html).not.toContain('This instance holds');
  });

  it('invalidates every debug page after deleting an attribution', async () => {
    await renderPanel(debugResponse());
    const options = mockMutationOptions.mock.calls.at(-1)?.[0] as
      | { onSuccess?: () => void }
      | undefined;

    options?.onSuccess?.();

    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: mockPathKey() });
  });

  it('shows stored line totals when a paginated page carries capped line records', async () => {
    const base = debugResponse();
    const response = {
      ...base,
      data: {
        ...base.data,
        attributions: [
          {
            ...attribution,
            lines_added_count: 2048,
            lines_removed_count: 1000,
          },
        ],
      },
    };

    const html = await renderPanel(response);

    expect(html).toContain('Lines Added (2048)');
    expect(html).toContain('Showing the first 1 of 2048 lines added');
    expect(html).toContain('Lines Removed (1000)');
    expect(html).toContain('Showing the first 0 of 1000 lines removed');
  });

  it('requests a bounded page and renders next-page controls only when a cursor exists', async () => {
    const withNext = await renderPanel(
      debugResponse(undefined, { created_at: '2026-10-31 23:58:40', id: 1 })
    );
    expect(withNext).toContain('Next page');
    expect(withNext).not.toContain('Previous page');
    expect(mockQueryOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 50, cursor: undefined })
    );

    const withoutNext = await renderPanel(debugResponse(undefined, null));
    expect(withoutNext).not.toContain('Next page');
    expect(withoutNext).not.toContain('Previous page');
  });

  it('keeps Previous page usable and navigates back when a cursor page fails', async () => {
    const { window, container } = installDom();
    const nextCursor = { created_at: '2026-10-31 23:58:40', id: 1 };
    mockUseQuery.mockImplementation(() => {
      // The component asks for its query options immediately before useQuery, so the
      // latest queryOptions input describes the page this render is requesting.
      const input = mockQueryOptions.mock.calls.at(-1)?.[0] as { cursor?: unknown } | undefined;
      return input?.cursor
        ? { data: { success: false, error: 'D1 unavailable' }, isLoading: false, error: null }
        : { data: debugResponse(undefined, nextCursor), isLoading: false, error: null };
    });

    const { createRoot } = await import('react-dom/client');
    const { AIAttributionDebug } = await import('./AIAttributionDebug');
    const root = createRoot(container);
    const findButton = (label: string) =>
      [...container.querySelectorAll('button')].find(
        button => button.textContent?.trim() === label
      );
    const click = async (label: string) => {
      const button = findButton(label);
      if (!button) throw new Error(`no button labelled ${label}`);
      await act(async () => {
        button.dispatchEvent(new window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
    };

    try {
      await act(async () => {
        root.render(React.createElement(AIAttributionDebug));
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Attribution #1');
      expect(findButton('Next page')).toBeDefined();

      await click('Next page');

      expect(container.textContent).toContain('D1 unavailable');
      expect(container.textContent).not.toContain('Attribution #1');
      expect(findButton('Previous page')).toBeDefined();

      await click('Previous page');

      expect(container.textContent).toContain('Attribution #1');
      expect(findButton('Previous page')).toBeUndefined();
      expect(findButton('Next page')).toBeDefined();
    } finally {
      act(() => root.unmount());
    }
  });
});
