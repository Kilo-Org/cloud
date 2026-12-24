import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { OrganizationsTable as OrganizationsTableComponent } from './OrganizationsTable';
import { OrganizationListInputSchema } from '@/routers/organizations/organization-admin-router';

const mockUseOrganizationsList = jest.fn((..._args: unknown[]) => ({
  data: { organizations: [], pagination: { page: 1, limit: 25, total: 0, totalPages: 1 } },
  isLoading: false,
  isFetching: false,
}));

let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useOrganizationsList: (...args: unknown[]) => mockUseOrganizationsList(...args),
}));

jest.mock('@/app/admin/components/AdminPage', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
  };
});

jest.mock('./OrganizationTableHeader', () => ({ OrganizationTableHeader: () => null }));
jest.mock('./OrganizationTableBody', () => ({ OrganizationTableBody: () => null }));
jest.mock('./OrganizationTablePagination', () => ({ OrganizationTablePagination: () => null }));
jest.mock('./OrganizationFilters', () => ({ OrganizationFilters: () => null }));
jest.mock('./CreateOrganizationDialog', () => ({ CreateOrganizationDialog: () => null }));
jest.mock('./OrganizationMetricCards', () => ({ OrganizationMetricCards: () => null }));
jest.mock('@/components/ui/table', () => ({ Table: () => null }));
jest.mock('@/components/ui/tabs', () => ({
  Tabs: () => null,
  TabsList: () => null,
  TabsTrigger: () => null,
  TabsContent: () => null,
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/ui/breadcrumb', () => ({
  BreadcrumbItem: () => null,
  BreadcrumbPage: () => null,
}));
jest.mock('lucide-react', () => ({ Plus: () => null }));

describe('OrganizationsTable URL parameters', () => {
  let root: Root;
  let cleanup: () => void;
  let OrganizationsTable: typeof OrganizationsTableComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSearchParams = new URLSearchParams();
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    ({ OrganizationsTable } = await import('./OrganizationsTable'));
    root = createRoot(element);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function renderTable() {
    act(() => root.render(createElement(OrganizationsTable)));
    const call = mockUseOrganizationsList.mock.calls.at(-1);
    expect(call).toBeDefined();
    return call![0] as unknown as { page: number; limit: number };
  }

  it.each([
    ['', 1],
    ['0', 1],
    ['-5', 1],
    ['abc', 1],
    ['1.5', 1],
    ['10001', 1],
    ['10000', 10000],
    ['42', 42],
  ])('parses page=%p as %i', (rawPage, expected) => {
    mockSearchParams.set('page', rawPage);
    expect(renderTable().page).toBe(expected);
  });

  it.each([
    ['', 25],
    ['0', 25],
    ['-10', 25],
    ['abc', 25],
    ['15', 25],
    ['1000', 25],
    ['10', 10],
    ['25', 25],
    ['50', 50],
    ['100', 100],
  ])('parses limit=%p as %i', (rawLimit, expected) => {
    mockSearchParams.set('limit', rawLimit);
    expect(renderTable().limit).toBe(expected);
  });

  it('uses defaults when page and limit are missing', () => {
    const params = renderTable();
    expect(params.page).toBe(1);
    expect(params.limit).toBe(25);
  });
});

describe('OrganizationListInputSchema bounds', () => {
  it('defaults page and limit', () => {
    expect(OrganizationListInputSchema.parse({})).toMatchObject({ page: 1, limit: 25 });
  });

  it('accepts the maximum supported page and limit', () => {
    expect(OrganizationListInputSchema.parse({ page: 10_000, limit: 100 })).toMatchObject({
      page: 10_000,
      limit: 100,
    });
  });

  it('rejects page above 10000 and limit above 100', () => {
    expect(OrganizationListInputSchema.safeParse({ page: 10_001 }).success).toBe(false);
    expect(OrganizationListInputSchema.safeParse({ limit: 101 }).success).toBe(false);
  });

  it('rejects non-positive page and limit', () => {
    expect(OrganizationListInputSchema.safeParse({ page: 0 }).success).toBe(false);
    expect(OrganizationListInputSchema.safeParse({ limit: 0 }).success).toBe(false);
  });
});
