import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AlertingContent as AlertingContentComponent } from './AlertingContent';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/app/admin/api/alerting/hooks', () => ({
  useAlertingConfigs: () => ({ data: { configs: [] } }),
  useUpdateAlertingConfig: () => ({ mutateAsync: jest.fn() }),
  useAlertingBaseline: () => ({ mutateAsync: jest.fn() }),
  useDeleteAlertingConfig: () => ({ mutateAsync: jest.fn() }),
}));

const mockUseAddModelSearch = jest.fn((_search: string, _enabled?: boolean) => ({
  models: [],
  isLoading: false,
  error: null,
}));

jest.mock('@/app/admin/alerting/use-add-model-search', () => ({
  useAddModelSearch: (search: string, enabled?: boolean) => mockUseAddModelSearch(search, enabled),
}));

jest.mock('@/app/admin/alerting/use-alerting-model-drafts', () => ({
  useAlertingModelDrafts: () => ({
    drafts: {},
    updateDraft: jest.fn(),
    addDraft: jest.fn(),
    removeDraft: jest.fn(),
  }),
}));

jest.mock('@/app/admin/alerting/use-baseline-state', () => ({
  useBaselineState: () => ({
    baselines: {},
    setLoading: jest.fn(),
    setBaseline: jest.fn(),
    setError: jest.fn(),
  }),
}));

jest.mock('@/app/admin/alerting/AddModelDialog', () => ({
  AddModelDialog: () => null,
}));

jest.mock('@/app/admin/alerting/AlertingTable', () => ({
  AlertingTable: () => null,
}));

let AlertingContent: typeof AlertingContentComponent;

beforeAll(async () => {
  ({ AlertingContent } = await import('./AlertingContent'));
});

describe('AlertingContent', () => {
  it('exposes an accessible name on the model search input', () => {
    const html = renderToStaticMarkup(React.createElement(AlertingContent));
    const searchInput = html.match(
      /<input[^>]*placeholder="Search by name or OpenRouter ID\.\.\."[^>]*>/
    )?.[0];

    expect(searchInput).toBeDefined();
    expect(searchInput).toContain('aria-label="Search models"');
  });

  it('keeps the model catalog query disabled until the add dialog opens', () => {
    mockUseAddModelSearch.mockClear();
    renderToStaticMarkup(React.createElement(AlertingContent));
    expect(mockUseAddModelSearch).toHaveBeenCalledWith('', false);
  });
});
