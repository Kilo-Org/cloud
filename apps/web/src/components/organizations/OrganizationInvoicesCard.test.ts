import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UnifiedInvoice } from '@/types/billing';
import type { OrganizationInvoicesCard as OrganizationInvoicesCardComponent } from './OrganizationInvoicesCard';

type QueryResult = {
  data:
    | {
        entries: UnifiedInvoice[];
        hasMore: boolean;
        nextCursor: string | null;
      }
    | undefined;
  isLoading: boolean;
  error: Error | null;
};

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Text: typeof Text;
      Comment: typeof Comment;
      DocumentFragment: typeof DocumentFragment;
      Document: typeof Document;
      SVGElement: typeof SVGElement;
      CustomEvent: typeof CustomEvent;
      navigator: unknown;
    };
    document: Document;
  };
};

let mockQueryResult: QueryResult;
const capturedQueryInputs: unknown[] = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      invoicesPage: {
        queryOptions: (input: unknown) => {
          capturedQueryInputs.push(input);
          return { queryKey: ['invoicesPage', input] };
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
  useMutation: () => ({}),
  useQueryClient: () => ({}),
}));

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationInvoicesCard: typeof OrganizationInvoicesCardComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationInvoicesCard } = await import('./OrganizationInvoicesCard'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  capturedQueryInputs.length = 0;
  mockQueryResult = {
    data: { entries: [], hasMore: false, nextCursor: null },
    isLoading: false,
    error: null,
  };
});

const invoice = (overrides: Partial<UnifiedInvoice> & { id: string }): UnifiedInvoice => ({
  number: `INV-${overrides.id}`,
  status: 'paid',
  amount_due: 12345,
  currency: 'usd',
  created: 1767268800,
  hosted_invoice_url: null,
  invoice_pdf: null,
  invoice_type: 'seats',
  description: 'Seats',
  ...overrides,
});

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('invoice test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function reactProps(element: Element): Record<string, (...args: unknown[]) => unknown> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[
    key
  ];
}

function findButton(container: ParentNode, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  );
  if (!button) throw new Error(`${label} button missing`);
  return button as HTMLButtonElement;
}

function queryInputWithoutCursor() {
  return capturedQueryInputs.filter(
    input => typeof input === 'object' && input !== null && !('cursor' in input)
  );
}

describe('OrganizationInvoicesCard', () => {
  it('queries the paginated invoices procedure with period and no cursor initially', () => {
    mockQueryResult = {
      data: { entries: [invoice({ id: 'in_1' })], hasMore: false, nextCursor: null },
      isLoading: false,
      error: null,
    };

    renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, {
        organizationId: 'org_1',
        timePeriod: 'all',
      })
    );

    expect(capturedQueryInputs).toEqual([{ organizationId: 'org_1', period: 'all' }]);
  });

  it('renders rows in server order and formats amount and date with shared helpers', () => {
    mockQueryResult = {
      data: {
        entries: [
          invoice({ id: 'in_old', number: 'INV-OLD', amount_due: 500, created: 1767268800 }),
          invoice({
            id: 'in_new',
            number: 'INV-NEW',
            amount_due: 12345,
            currency: 'usd',
            created: 1767355200,
          }),
        ],
        hasMore: false,
        nextCursor: null,
      },
      isLoading: false,
      error: null,
    };

    const html = renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_1' })
    );

    expect(html.indexOf('INV-OLD')).toBeLessThan(html.indexOf('INV-NEW'));
    expect(html).toContain('$123.45');
    expect(html).toContain('$5.00');
    expect(html).toContain('Jan 1, 2026');
    expect(html).toContain('Jan 2, 2026');
  });

  it('reuses shared formatters instead of constructing per-row Intl formatters', () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      invoice({ id: `in_${index}`, amount_due: 1000 + index })
    );
    mockQueryResult = {
      data: { entries, hasMore: false, nextCursor: null },
      isLoading: false,
      error: null,
    };
    const numberFormatSpy = jest.spyOn(Intl, 'NumberFormat');
    const localeDateSpy = jest.spyOn(Date.prototype, 'toLocaleDateString');

    renderToStaticMarkup(createElement(OrganizationInvoicesCard, { organizationId: 'org_1' }));

    expect(numberFormatSpy.mock.instances.length).toBeLessThanOrEqual(1);
    expect(localeDateSpy).not.toHaveBeenCalled();
  });

  it('reads query input from invoicesPage structure, not an unpaginated invoice list', () => {
    mockQueryResult = {
      data: { entries: [invoice({ id: 'in_1' })], hasMore: false, nextCursor: null },
      isLoading: false,
      error: null,
    };

    renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_42', timePeriod: 'year' })
    );

    expect(capturedQueryInputs[0]).toEqual({ organizationId: 'org_42', period: 'year' });
    expect(capturedQueryInputs[0]).not.toHaveProperty('cursor');
  });

  it('renders loading, empty, and error states', () => {
    mockQueryResult = { data: undefined, isLoading: true, error: null };
    let html = renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_1' })
    );
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('No invoices found for this organization.');

    mockQueryResult = {
      data: { entries: [], hasMore: false, nextCursor: null },
      isLoading: false,
      error: null,
    };
    html = renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_1' })
    );
    expect(html).toContain('No invoices found for this organization.');
    expect(html).not.toContain('Previous');

    mockQueryResult = {
      data: undefined,
      isLoading: false,
      error: new Error('Stripe is unavailable'),
    };
    html = renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_1' })
    );
    expect(html).toContain('Failed to load invoices: Stripe is unavailable');
    expect(html).not.toContain('Try again');
  });

  it('hides pagination on single-page results', () => {
    mockQueryResult = {
      data: { entries: [invoice({ id: 'in_1' })], hasMore: false, nextCursor: null },
      isLoading: false,
      error: null,
    };
    const html = renderToStaticMarkup(
      createElement(OrganizationInvoicesCard, { organizationId: 'org_1' })
    );

    expect(html).not.toContain('Previous');
    expect(html).not.toContain('Next');
  });

  describe('pagination interactions', () => {
    let root: Root | undefined;
    let cleanup: (() => void) | undefined;
    let container: HTMLElement;

    afterEach(() => {
      if (root) act(() => root?.unmount());
      root = undefined;
      cleanup?.();
      cleanup = undefined;
    });

    const mount = async (organizationId = 'org_1') => {
      const dom = installDom();
      container = dom.container;
      cleanup = dom.cleanup;
      root = createRoot(container);
      await act(async () => {
        root?.render(createElement(OrganizationInvoicesCard, { organizationId }));
      });
    };

    it('forwards next and previous cursors and keeps previous on empty later pages', async () => {
      mockQueryResult = {
        data: { entries: [invoice({ id: 'in_1' })], hasMore: true, nextCursor: 'cursor_1' },
        isLoading: false,
        error: null,
      };
      await mount();

      act(() => {
        reactProps(findButton(container, 'Next')).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_1',
        period: 'month',
        cursor: 'cursor_1',
      });

      mockQueryResult = {
        data: { entries: [], hasMore: false, nextCursor: null },
        isLoading: false,
        error: null,
      };
      await act(async () => {
        root?.render(createElement(OrganizationInvoicesCard, { organizationId: 'org_1' }));
      });
      expect(container.textContent).toContain('No invoices found for this organization.');
      const previousButton = findButton(container, 'Previous');
      expect(previousButton.disabled).toBe(false);
      expect(findButton(container, 'Next').disabled).toBe(true);

      act(() => {
        reactProps(previousButton).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_1',
        period: 'month',
      });
    });

    it('resets cursor history on organizationId and timePeriod changes including A to B to A', async () => {
      mockQueryResult = {
        data: { entries: [invoice({ id: 'in_1' })], hasMore: true, nextCursor: 'cursor_b' },
        isLoading: false,
        error: null,
      };
      await mount('org_a');

      act(() => {
        reactProps(findButton(container, 'Next')).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_a',
        period: 'month',
        cursor: 'cursor_b',
      });

      await act(async () => {
        root?.render(createElement(OrganizationInvoicesCard, { organizationId: 'org_b' }));
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_b',
        period: 'month',
      });

      act(() => {
        reactProps(findButton(container, 'Next')).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_b',
        period: 'month',
        cursor: 'cursor_b',
      });

      await act(async () => {
        root?.render(createElement(OrganizationInvoicesCard, { organizationId: 'org_a' }));
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_a',
        period: 'month',
      });
      expect(findButton(container, 'Previous').disabled).toBe(true);

      await act(async () => {
        root?.render(
          createElement(OrganizationInvoicesCard, {
            organizationId: 'org_a',
            timePeriod: 'all',
          })
        );
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_a',
        period: 'all',
      });
      expect(queryInputWithoutCursor().length).toBeGreaterThanOrEqual(3);
    });

    it('offers Previous to return to the previous page when a later page fails', async () => {
      mockQueryResult = {
        data: { entries: [invoice({ id: 'in_1' })], hasMore: true, nextCursor: 'cursor_1' },
        isLoading: false,
        error: null,
      };
      await mount();

      act(() => {
        reactProps(findButton(container, 'Next')).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_1',
        period: 'month',
        cursor: 'cursor_1',
      });

      mockQueryResult = {
        data: undefined,
        isLoading: false,
        error: new Error('Stripe is unavailable'),
      };
      await act(async () => {
        root?.render(createElement(OrganizationInvoicesCard, { organizationId: 'org_1' }));
      });

      expect(container.textContent).toContain('Failed to load invoices: Stripe is unavailable');
      const previousButton = findButton(container, 'Previous');
      expect(previousButton.disabled).toBe(false);

      act(() => {
        reactProps(previousButton).onClick();
      });
      expect(capturedQueryInputs.at(-1)).toEqual({
        organizationId: 'org_1',
        period: 'month',
      });
    });
  });
});
