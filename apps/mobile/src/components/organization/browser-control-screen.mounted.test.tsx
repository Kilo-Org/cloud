import { createElement } from 'react';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BrowserControlEditor,
  BrowserControlScreen,
} from '@/components/organization/browser-control-screen';

type HoistedBoundary = {
  organizationId: string | null;
  role: string | undefined;
  org: { organizationName: string } | null;
  isResolving: boolean;
};

type HoistedState = {
  boundary: HoistedBoundary;
  membership: {
    data: { settings: unknown } | undefined;
    isError: boolean;
    isFetching: boolean;
    refetch: () => void;
  };
  update: {
    mutateAsync: () => Promise<unknown>;
  };
};

const h = vi.hoisted((): HoistedState => ({
  boundary: {
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationName: 'Fixture Org' },
    isResolving: false,
  },
  membership: {
    data: { settings: {} },
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
  update: {
    mutateAsync: vi.fn<() => Promise<unknown>>(),
  },
}));

vi.mock('@kilocode/app-shared/organizations', () => ({
  ORGANIZATION_BROWSER_CONTROL_MODES: ['allow', 'playwright_only', 'off'] as const,
  canManageOrganization: (role: string | undefined) => role === 'owner' || role === 'admin',
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`,
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/rtl-text', () => ({
  codeFieldTextStyle: () => ({ textAlign: 'left', writingDirection: 'ltr', direction: 'ltr' }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useUpdateOrgBrowserControl: () => h.update,
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => h.boundary,
  useOrgWithMembers: () => h.membership,
  isMoneyRole: () => false,
}));
vi.mock('@/lib/server-error-copy', () => ({
  knownServerErrorMessage: () => null,
}));
vi.mock('@/lib/hooks/use-surface-feedback', () => ({
  useSurfaceFeedback: () => ({
    feedback: { status: 'idle' },
    failure: null,
    begin: () => null,
    clearWhere: () => undefined,
  }),
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(element: ReturnType<typeof createElement>): ReactTestInstance {
  act(() => {
    renderer = TestRenderer.create(element);
  });
  if (!renderer) {
    throw new Error('Missing screen renderer');
  }
  return renderer.root;
}

function editor(
  overrides: Partial<Parameters<typeof BrowserControlEditor>[0]> = {}
): ReturnType<typeof createElement> {
  return createElement(BrowserControlEditor, {
    savedControl: 'allow',
    savedOrigins: [],
    controlUnreadable: false,
    saving: false,
    statusMessage: null,
    statusIsError: false,
    onSave: () => undefined,
    ...overrides,
  });
}

function saveButton(root: ReactTestInstance): ReactTestInstance {
  return root.findByType('Button' as never);
}

beforeEach(() => {
  h.boundary.organizationId = 'org-1';
  h.boundary.role = 'owner';
  h.boundary.org = { organizationName: 'Fixture Org' };
  h.boundary.isResolving = false;
  h.membership.data = {
    settings: {
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    },
  };
  h.membership.isError = false;
  h.membership.isFetching = false;
  vi.mocked(h.membership.refetch).mockClear();
  vi.mocked(h.update.mutateAsync).mockReset();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('BrowserControlScreen states', () => {
  it('shows PermissionDenied to a role that cannot manage the organization', () => {
    h.boundary.role = 'member';
    const root = mount(createElement(BrowserControlScreen));

    const denied = root.findByType('PermissionDenied' as never);
    expect(denied.props.showBack).toBe(false);
    expect(denied.props.description).toBe('organization.browserControl.permissionDenied');
  });

  it('shows the loading frame while the membership payload is pending', () => {
    h.membership.data = undefined;
    const root = mount(createElement(BrowserControlScreen));

    expect(root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
    expect(root.findAllByType('RowSkeleton' as never)).toHaveLength(3);
  });

  it('shows a retryable error when the membership payload fails', () => {
    h.membership.data = undefined;
    h.membership.isError = true;
    const root = mount(createElement(BrowserControlScreen));

    const error = root.findByType('QueryError' as never);
    expect(error.props.message).toBe('organization.browserControl.loadError');
    (error.props.onRetry as () => void)();
    expect(h.membership.refetch).toHaveBeenCalledOnce();
  });

  it('renders the editor with the stored policy for an owner', () => {
    const root = mount(createElement(BrowserControlScreen));

    expect(root.findAllByType('FormField' as never)).toHaveLength(1);
    expect(root.findByType('FormField' as never).props.defaultValue).toBe('https://example.com');
  });
});

describe('BrowserControlEditor', () => {
  it('shows Off with the repair notice and keeps Save enabled for an unreadable stored mode', () => {
    const onSave = vi.fn<(input: unknown) => void>();
    const root = mount(
      editor({
        savedControl: 'off',
        savedOrigins: ['https://example.com'],
        controlUnreadable: true,
        onSave,
      })
    );

    expect(root.findAllByType('Card' as never)).toHaveLength(1);
    const offRow = root
      .findAllByType('ChoiceRow' as never)
      .find(row => row.props.label === 'common.off');
    expect(offRow?.props.selected).toBe(true);
    expect(saveButton(root).props.disabled).toBe(false);

    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });
    expect(onSave).toHaveBeenCalledWith({
      browserControl: 'off',
      browserAllowedOrigins: ['https://example.com'],
    });
  });

  it('stores origins in an uncontrolled multiline field and saves normalized origins', () => {
    const onSave = vi.fn<(input: unknown) => void>();
    const root = mount(editor({ onSave }));
    const field = () => root.findByType('FormField' as never);

    expect(field().props.multiline).toBe(true);
    expect(field().props.value).toBeUndefined();
    expect(field().props.defaultValue).toBe('');
    expect(saveButton(root).props.disabled).toBe(true);

    act(() => {
      (field().props.onChangeText as (value: string) => void)(
        'https://Example.com/\n\nhttps://example.com'
      );
    });
    expect(saveButton(root).props.disabled).toBe(false);

    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });
    expect(onSave).toHaveBeenCalledWith({
      browserControl: 'allow',
      browserAllowedOrigins: ['https://example.com'],
    });
  });

  it('reports an invalid origin line without saving', () => {
    const onSave = vi.fn<(input: unknown) => void>();
    const root = mount(editor({ onSave }));
    const field = () => root.findByType('FormField' as never);

    act(() => {
      (field().props.onChangeText as (value: string) => void)('https://example.com/checkout');
    });
    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(String(field().props.error)).toContain('organization.browserControl.invalidOrigins');
  });

  it('saves the selected policy mode', () => {
    const onSave = vi.fn<(input: unknown) => void>();
    const root = mount(editor({ onSave }));
    const row = root
      .findAllByType('ChoiceRow' as never)
      .find(
        entry => entry.props.label === 'organization.browserControl.options.playwrightOnlyLabel'
      );

    if (row === undefined) {
      throw new Error('Missing browser policy mode row');
    }

    act(() => {
      (row.props.onPress as () => void)();
    });
    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });

    expect(onSave).toHaveBeenCalledWith({
      browserControl: 'playwright_only',
      browserAllowedOrigins: [],
    });
  });
});
