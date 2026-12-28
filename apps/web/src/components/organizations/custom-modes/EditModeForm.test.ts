import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { DEFAULT_MODES } from './default-modes';
import type { ModeFormData } from './ModeForm';
import type * as EditModeFormModule from './EditModeForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockModeFormRouteModels: Array<string | undefined> = [];
const mockRefetch = jest.fn();
const mockErrorCardRetry = jest.fn<() => void>();
let mockModeQueryError: Error | null = null;
let EditModeForm: typeof EditModeFormModule.EditModeForm;
let matchesBuiltInModeState: typeof EditModeFormModule.matchesBuiltInModeState;

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationModeById: () => ({
    data: mockModeQueryError
      ? undefined
      : {
          mode: {
            id: 'mode-1',
            organization_id: 'org-1',
            slug: 'toString',
            name: 'ToString',
            config: { roleDefinition: 'Role', groups: [] },
            created_by: '',
            created_at: '',
            updated_at: '',
          },
        },
    isLoading: false,
    error: mockModeQueryError,
    refetch: mockRefetch,
  }),
  useOrganizationModes: () => ({ data: { modes: [] } }),
  useOrganizationWithMembers: () => ({
    data: { settings: { org_auto_model: { routes: {} } } },
    isLoading: false,
  }),
  useUpdateOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useDeleteOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));

jest.mock('./ModeForm', () => ({
  ModeForm: (props: { routeModel?: string }) => {
    mockModeFormRouteModels.push(props.routeModel);
    return null;
  },
}));

jest.mock('@/components/ErrorCard', () => ({
  ErrorCard: (props: { onRetry?: () => void }) => {
    if (props.onRetry) {
      mockErrorCardRetry.mockImplementation(props.onRetry);
    } else {
      mockErrorCardRetry.mockImplementation(() => {
        throw new Error('ErrorCard onRetry was not provided');
      });
    }
    return null;
  },
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

beforeAll(async () => {
  ({ EditModeForm, matchesBuiltInModeState } = await import('./EditModeForm'));
});

function builtInModeForm(slug: string, overrides: Partial<ModeFormData> = {}): ModeFormData {
  const mode = DEFAULT_MODES.find(defaultMode => defaultMode.slug === slug)!;

  return {
    name: mode.name,
    slug: mode.slug,
    roleDefinition: mode.config.roleDefinition || '',
    description: mode.config.description || '',
    whenToUse: mode.config.whenToUse || '',
    groups: [...(mode.config.groups || [])],
    customInstructions: mode.config.customInstructions || '',
    ...overrides,
  };
}

function codeModeForm(overrides: Partial<ModeFormData> = {}): ModeFormData {
  return builtInModeForm('code', overrides);
}

describe('matchesBuiltInModeState', () => {
  test('returns true for a built-in mode state with reordered groups', () => {
    const formData = codeModeForm({ groups: [...codeModeForm().groups].reverse() });

    expect(matchesBuiltInModeState(formData, 'code')).toBe(true);
  });

  test('returns true for a built-in mode state with reordered configured groups', () => {
    const formData = builtInModeForm('architect', {
      groups: [...builtInModeForm('architect').groups].reverse(),
    });

    expect(matchesBuiltInModeState(formData, 'architect')).toBe(true);
  });

  test('returns false when another customization remains', () => {
    const formData = codeModeForm({ description: 'Customized description' });

    expect(matchesBuiltInModeState(formData, 'code')).toBe(false);
  });

  test('returns false when the mode name was changed', () => {
    const formData = codeModeForm({ name: 'Renamed Code' });

    expect(matchesBuiltInModeState(formData, 'code')).toBe(false);
  });
});

test('ignores inherited prototype entries when resolving the current route', () => {
  mockModeFormRouteModels.length = 0;

  renderToStaticMarkup(
    createElement(EditModeForm, {
      organizationId: 'org-1',
      modeId: 'mode-1',
      defaultModeSlug: 'toString',
    })
  );
  renderToStaticMarkup(
    createElement(EditModeForm, {
      organizationId: 'org-1',
      modeId: 'mode-1',
    })
  );

  expect(mockModeFormRouteModels).toEqual([undefined, undefined]);
});

test('retries a failed mode load by refetching the mode query', () => {
  mockRefetch.mockClear();
  mockModeQueryError = new Error('load failed');

  try {
    renderToStaticMarkup(
      createElement(EditModeForm, {
        organizationId: 'org-1',
        modeId: 'mode-1',
      })
    );

    expect(mockRefetch).not.toHaveBeenCalled();

    mockErrorCardRetry();

    expect(mockRefetch).toHaveBeenCalledTimes(1);
  } finally {
    mockModeQueryError = null;
    mockErrorCardRetry.mockReset();
  }
});
