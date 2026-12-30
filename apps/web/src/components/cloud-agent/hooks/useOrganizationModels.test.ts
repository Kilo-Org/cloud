import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { useOrganizationModels as UseOrganizationModels } from './useOrganizationModels';

let useOrganizationModels: typeof UseOrganizationModels;

Object.assign(globalThis, { React });

type SelectorCall = {
  organizationId: string | undefined;
  enabled: boolean;
  audience: OrganizationModelAudience;
  cacheOptions: { staleTime: number; gcTime: number } | undefined;
};

type MockSelectorModel = { id: string; name: string };

const DEFAULT_SELECTOR_DATA: { data: MockSelectorModel[] } = {
  data: [
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
    { id: 'openai/gpt-5', name: 'GPT-5' },
  ],
};

let mockSelectorCalls: SelectorCall[] = [];
let mockSelectorLoading = false;
let mockSelectorData: { data: MockSelectorModel[] } | undefined = DEFAULT_SELECTOR_DATA;
let mockSelectorError: Error | undefined;

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (
    organizationId: string | undefined,
    enabled: boolean,
    audience: OrganizationModelAudience,
    cacheOptions: { staleTime: number; gcTime: number } | undefined
  ) => {
    mockSelectorCalls.push({ organizationId, enabled, audience, cacheOptions });
    return {
      data: mockSelectorData,
      isLoading: mockSelectorLoading,
      error: mockSelectorError,
    };
  },
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationDefaults: (organizationId: string | undefined) => ({
    data: { defaultModel: organizationId ? `${organizationId}-default` : 'personal-default' },
  }),
}));

jest.mock('@/components/shared/model-option', () => ({
  catalogModelToOption: (model: { id: string; name: string }): ModelOption => ({
    id: model.id,
    name: model.name,
    variants: [],
  }),
}));

function Probe(props: {
  organizationId?: string;
  audience?: OrganizationModelAudience;
  enabled?: boolean;
}) {
  const result = useOrganizationModels(props.organizationId, props.audience, props.enabled);
  return React.createElement('div', null, JSON.stringify(result));
}

function renderResult(props: Parameters<typeof Probe>[0]) {
  const html = renderToStaticMarkup(React.createElement(Probe, props));
  const json = html
    .replace(/^<div>/, '')
    .replace(/<\/div>$/, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
  return JSON.parse(json) as {
    modelOptions: ModelOption[];
    isLoadingModels: boolean;
    isCatalogLoaded: boolean;
    defaultModel?: string;
  };
}

describe('useOrganizationModels', () => {
  beforeAll(async () => {
    ({ useOrganizationModels } = await import('./useOrganizationModels'));
  });

  beforeEach(() => {
    mockSelectorCalls = [];
    mockSelectorLoading = false;
    mockSelectorData = DEFAULT_SELECTOR_DATA;
    mockSelectorError = undefined;
  });

  it('preserves defaults, passes the audience, and uses long-lived catalog cache options', () => {
    const result = renderResult({ organizationId: '00000000-0000-4000-8000-000000000001' });

    expect(mockSelectorCalls).toEqual([
      {
        organizationId: '00000000-0000-4000-8000-000000000001',
        enabled: true,
        audience: 'member',
        cacheOptions: {
          staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
          gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
        },
      },
    ]);
    expect(result.modelOptions.map(model => model.id)).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-5',
    ]);
    expect(result.isCatalogLoaded).toBe(true);
    expect(result.defaultModel).toBe('00000000-0000-4000-8000-000000000001-default');
  });

  it('forwards an explicit audience and enabled gate', () => {
    mockSelectorLoading = true;
    const result = renderResult({ audience: 'shared_services', enabled: false });

    expect(mockSelectorCalls[0]).toMatchObject({
      organizationId: undefined,
      enabled: false,
      audience: 'shared_services',
    });
    expect(result.isLoadingModels).toBe(false);
    expect(result.isCatalogLoaded).toBe(false);
    expect(result.defaultModel).toBe('personal-default');
  });

  it('reports loading while enabled', () => {
    mockSelectorLoading = true;
    const result = renderResult({ enabled: true });
    expect(result.isLoadingModels).toBe(true);
  });

  it('reports loading until catalog data has loaded when enabled', () => {
    mockSelectorData = undefined;
    mockSelectorLoading = false;

    expect(renderResult({ enabled: true }).isLoadingModels).toBe(true);
    expect(renderResult({ enabled: true }).isCatalogLoaded).toBe(false);
    expect(renderResult({ enabled: false }).isLoadingModels).toBe(false);
    expect(renderResult({ enabled: false }).isCatalogLoaded).toBe(false);
  });

  it('does not report loading after the catalog request fails', () => {
    mockSelectorData = undefined;
    mockSelectorError = new Error('Failed to load catalog');

    const failed = renderResult({ enabled: true });
    expect(failed.isLoadingModels).toBe(false);
    expect(failed.isCatalogLoaded).toBe(false);
  });
});
