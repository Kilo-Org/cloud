import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import type * as NewModeFormModule from './NewModeForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockModeFormProps: Array<{
  mode?: { slug: string };
  isEditingBuiltIn: boolean;
}> = [];

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('defaultMode=code'),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useCreateOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useOrganizationModes: () => ({ data: { modes: [] } }),
  useOrganizationSummary: () => ({ data: { settings: { org_auto_model: { routes: {} } } } }),
  useSetOrganizationAutoRoute: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useClearOrganizationAutoRoute: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));

jest.mock('./ModeForm', () => ({
  ModeForm: (props: { mode?: { slug: string }; isEditingBuiltIn: boolean }) => {
    mockModeFormProps.push(props);
    return null;
  },
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

let NewModeForm: typeof NewModeFormModule.NewModeForm;

beforeAll(async () => {
  ({ NewModeForm } = await import('./NewModeForm'));
});

function renderNewModeForm(defaultModeSlug?: string) {
  mockModeFormProps.length = 0;
  renderToStaticMarkup(
    createElement(NewModeForm, {
      organizationId: 'org-1',
      defaultModeSlug,
    })
  );
  return mockModeFormProps.at(-1);
}

describe('NewModeForm', () => {
  test('stays in create mode when no prop is provided despite a lingering query parameter', () => {
    const props = renderNewModeForm();

    expect(props?.isEditingBuiltIn).toBe(false);
    expect(props?.mode).toBeUndefined();
  });

  test('edits the matching built-in mode when defaultModeSlug is explicitly provided', () => {
    const props = renderNewModeForm('code');

    expect(props?.isEditingBuiltIn).toBe(true);
    expect(props?.mode?.slug).toBe('code');
  });
});
