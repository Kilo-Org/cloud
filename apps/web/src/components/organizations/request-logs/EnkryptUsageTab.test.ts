import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { parseHTML } from 'linkedom';
import type { EnkryptUsageTab as EnkryptUsageTabComponent } from './EnkryptUsageTab';

let mockUsageData: unknown[] = [];
let EnkryptUsageTab: typeof EnkryptUsageTabComponent;
const mockEnkryptUsageQueryOptions = jest.fn<(input: object) => object>(() => ({}));
const mockEnkryptRequestSheet = jest.fn<
  (props: { call: { id: string; charged_microdollars: number } | null }) => null
>(() => null);
const { window: testWindow, document: testDocument } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockUsageData,
    dataUpdatedAt: 0,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: jest.fn(),
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      requestLogs: { listEnkryptUsage: { queryOptions: mockEnkryptUsageQueryOptions } },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: { members: [] } }),
}));

jest.mock('./detail-primitives', () => ({
  ABSENT_CELL: '-',
  LabelHint: () => null,
  ToneBadge: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
}));

jest.mock('./RequestLogDetailsSheet', () => ({
  userLabel: (user: { name: string; email: string; id: string }) =>
    user.name || user.email || user.id,
}));

jest.mock('./EnkryptRequestSheet', () => ({
  EnkryptRequestSheet: (props: { call: { id: string; charged_microdollars: number } | null }) =>
    mockEnkryptRequestSheet(props),
}));

const browserGlobals = {
  React,
  window: testWindow,
  document: testDocument,
  HTMLElement: testWindow.HTMLElement,
  DocumentFragment: function () {
    return testDocument.createDocumentFragment();
  },
  Node: testWindow.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 16)),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const previousGlobals = new Map(
  Object.keys(browserGlobals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);

beforeAll(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ EnkryptUsageTab } = await import('./EnkryptUsageTab'));
});

afterAll(() => {
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

beforeEach(() => {
  mockUsageData = [];
  jest.clearAllMocks();
});

const filters = {
  startTime: null,
  userId: null,
  outcome: null,
  guardrail: null,
};

describe('EnkryptUsageTab selected row derivation', () => {
  it('passes refreshed query rows to the open sheet and closes it when the row disappears', async () => {
    const row = {
      id: '00000000-0000-4000-8000-000000000002',
      created_at: '2026-01-01T00:00:00.000Z',
      user: { id: 'user-1', name: 'Example', email: 'user@example.com' },
      session_id: 'ses_example',
      request_id: '00000000-0000-4000-8000-000000000001',
      requested_model: 'example/model',
      outcome: 'allowed',
      fired_detectors: [],
      guardrail: 'input',
      charged_microdollars: 100,
      latency_ms: 40,
    };
    mockUsageData = [row];
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = () =>
      createElement(EnkryptUsageTab, {
        organizationId: 'org-1',
        filters,
        onFiltersChange: () => {},
      });

    try {
      act(() => root.render(page()));
      const tableRow = container.querySelector('tbody tr[tabindex="0"]');
      if (!tableRow) throw new Error('Enkrypt usage row missing');
      act(() => {
        tableRow.dispatchEvent(new testWindow.Event('click', { bubbles: true }));
      });
      expect(mockEnkryptRequestSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({
          call: expect.objectContaining({ charged_microdollars: 100 }),
        })
      );

      mockUsageData = [{ ...row, charged_microdollars: 250 }];
      act(() => root.render(page()));
      expect(mockEnkryptRequestSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({
          call: expect.objectContaining({ charged_microdollars: 250 }),
        })
      );

      mockUsageData = [];
      act(() => root.render(page()));
      expect(mockEnkryptRequestSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({ call: null })
      );

      mockUsageData = [row];
      act(() => root.render(page()));
      expect(mockEnkryptRequestSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({ call: null })
      );
    } finally {
      act(() => root.unmount());
    }
  });
});
