/* eslint-disable max-lines -- one mounted suite for the unavailable state's contract: the heading that does not repeat the header, the reason it names, and the support action. */

// The guardrails' "not enabled" state contract, driven through the screen's
// own JSX with the data layer mocked: the EmptyState heading differs from the
// ScreenHeader title, the description names the reason (Kilo enables the
// feature per organization) and the next step, and the state's way out is the
// support mail draft. The states above it in the render order (boundary,
// permission denial, missing membership payload) are each one read away, so
// each gets its own case here.

import { i18n } from '@/i18n';
import { createElement, type ReactNode, useState } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationGuardrailsScreen } from '@/components/organization/guardrails-screen';
import { GUARDRAILS_UNAVAILABLE_MESSAGE } from '@kilocode/app-shared/organizations';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// The suite renders `useTranslation` through the shared instance; a module-level
// `t()` binds it before the first render, the way the other screen suites do.
const EXPECTED_TITLE = i18n.t('organizationGuardrails.unavailableTitle');
const EXPECTED_REASON = i18n.t('organizationGuardrails.unavailable');
const EXPECTED_ACTION = i18n.t('organizationGuardrails.contactSupport');

const boundary = vi.hoisted(() => {
  const state: {
    organizationId: string | null;
    role: string;
    org: { organizationId: string; organizationName: string } | null;
    isResolving: boolean;
  } = {
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1', organizationName: 'Aarav Labs' },
    isResolving: false,
  };
  return state;
});

const query = vi.hoisted(() => ({
  data: null as Record<string, unknown> | null,
  isPending: false,
  isError: false,
  isFetching: false,
  error: undefined as unknown,
  refetch: vi.fn<() => void>(),
  enabledCalls: [] as [string | null, boolean][],
}));
const formMounts = vi.hoisted(() => ({ count: 0 }));

const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }));
const openExternal = vi.hoisted(() => vi.fn());

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: () => true,
  useOrgBoundary: () => boundary,
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useOrgGuardrails: (organizationId: string | null, enabled: boolean) => {
    query.enabledCalls.push([organizationId, enabled]);
    return query;
  },
  useSaveOrgGuardrails: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: openExternal }));
// The mounted form keeps its draft in the account-scoped encrypted store, which
// this Node project cannot import; neither the key helper nor the hook's
// answer is what these states are about, and no state here asserts a draft.
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
vi.mock('@/lib/persist/drafts', () => ({
  orgGuardrailsFormDraftKey: (organizationId: string) => `org-guardrails-form:${organizationId}`,
}));
vi.mock('@/lib/persist/use-form-draft', () => ({
  useFormDraft: () => ({ kind: 'ready', value: null, save: vi.fn(), clear: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-surface-feedback', () => ({ useSurfaceFeedback: () => vi.fn() }));
// EmptyState's centered-surface chain reads the native surface-geometry module
// through the expo package, which cannot load in this project; the state only
// reads the answer, so a module that answers unavailable is what it needs.
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
// The skeleton and the accessible status reach `lib/a11y/motion`, whose
// expo-battery import cannot load here; the state only reads the policy.
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reduceMotion: false }),
}));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
}));
vi.mock('react-native-worklets', () => ({}));
vi.mock('react-native-gesture-handler', () => ({}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/organization/guardrails-input-section', () => ({
  InputGuardrailsSection: 'InputGuardrailsSection',
}));
vi.mock('@/components/organization/guardrails-form', async () => {
  const { createElement: h, useState: useMountState } = await import('react');
  return {
    GuardrailsForm: (props: { organizationId: string }) => {
      const [instance] = useMountState(() => {
        formMounts.count += 1;
        return formMounts.count;
      });
      return h('GuardrailsFormMock', null, `${props.organizationId}:${instance}`);
    },
  };
});
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string }) =>
    createElement('ScreenHeaderMock', null, props.title, props.subtitle),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { onPress?: () => void; children?: ReactNode }) =>
    createElement('ButtonMock', { onPress: props.onPress }, props.children),
}));
vi.mock('@/components/ui/icons', () => ({ Lock: 'Lock', Mail: 'Mail' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; description?: ReactNode; action?: ReactNode }) =>
    createElement('EmptyStateMock', null, props.title, props.description, props.action),
  // The state's one action renders as the same button the suite presses.
  StateAction: (props: { label: string; onPress?: () => void }) =>
    createElement('ButtonMock', { onPress: props.onPress }, props.label),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function forbiddenError(message = GUARDRAILS_UNAVAILABLE_MESSAGE): Error {
  return Object.assign(new Error(message), { data: { code: 'FORBIDDEN', message } });
}

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationId: 'org-1', organizationName: 'Aarav Labs' };
  boundary.isResolving = false;
  query.data = null;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.error = undefined;
  query.enabledCalls = [];
  formMounts.count = 0;
  openExternal.mockReset();
});

let rerenderScreen: () => void = () => undefined;

function ScreenHarness() {
  const [, setTick] = useState(0);
  rerenderScreen = () => {
    setTick(tick => tick + 1);
  };
  return createElement(OrganizationGuardrailsScreen);
}

describe('OrganizationGuardrailsScreen not-enabled state', () => {
  it('gives the EmptyState its own heading instead of repeating the header title', async () => {
    query.isError = true;
    query.error = forbiddenError();

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    await waitFor(() => collectText(renderer.toJSON()).includes(EXPECTED_TITLE));

    const headers = renderer.root.findAll(node => String(node.type) === 'ScreenHeaderMock').length;
    const texts = collectText(renderer.toJSON());

    expect(headers).toBe(1);
    expect(texts).toContain('AI Guardrails');
    expect(texts).toContain(EXPECTED_TITLE);
    // The header names the organization the state's request refers to.
    expect(texts).toContain('Aarav Labs');

    act(() => {
      renderer.unmount();
    });
  });

  it('names the reason and the next step, with the real support address interpolated', async () => {
    query.isError = true;
    query.error = forbiddenError();

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    await waitFor(() => collectText(renderer.toJSON()).includes(EXPECTED_REASON));
    const texts = collectText(renderer.toJSON());

    expect(texts.join(' ')).toContain(EXPECTED_REASON);
    expect(texts.join(' ')).toContain(`Contact ${SUPPORT_EMAIL}, and the Kilo team`);
    expect(texts.join(' ')).not.toContain('{{supportEmail}}');

    act(() => {
      renderer.unmount();
    });
  });

  it('offers the support mail draft as the way out of the state', async () => {
    query.isError = true;
    query.error = forbiddenError();

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    await waitFor(() => collectText(renderer.toJSON()).includes(EXPECTED_REASON));
    const button = renderer.root.find(
      node => String(node.type) === 'ButtonMock' && collectText(node).includes(EXPECTED_ACTION)
    );

    act(() => {
      (button.props.onPress as (() => void) | undefined)?.();
    });

    expect(openExternal).toHaveBeenCalledWith(`mailto:${SUPPORT_EMAIL}`, {
      label: EXPECTED_ACTION,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('remounts the guardrails form when the organization changes', async () => {
    query.data = {};

    const { renderer } = await renderWithProviders(createElement(ScreenHarness));
    await waitFor(() => collectText(renderer.toJSON()).includes('org-1:1'));

    act(() => {
      rerenderScreen();
    });
    expect(collectText(renderer.toJSON())).toContain('org-1:1');

    boundary.organizationId = 'org-2';
    boundary.org = { organizationId: 'org-2', organizationName: 'Studio' };
    act(() => {
      rerenderScreen();
    });

    await waitFor(() => collectText(renderer.toJSON()).includes('org-2:2'));
    expect(collectText(renderer.toJSON())).not.toContain('org-2:1');

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the old boundary state for an account with no organization', async () => {
    boundary.organizationId = null;
    boundary.org = null;
    boundary.isResolving = false;

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));

    expect(
      renderer.root.findAll(node => String(node.type) === 'OrganizationBoundary')
    ).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('starts the guardrails read as soon as the owner boundary resolves', async () => {
    query.data = {};

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));

    expect(query.enabledCalls).toEqual([['org-1', true]]);
    expect(collectText(renderer.toJSON())).toContain('org-1:1');

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the guardrails read disabled while the boundary resolves and for members', async () => {
    boundary.isResolving = true;

    const resolving = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    expect(query.enabledCalls).toEqual([['org-1', false]]);
    act(() => {
      resolving.renderer.unmount();
    });

    query.enabledCalls = [];
    boundary.isResolving = false;
    boundary.role = 'member';

    const member = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    expect(query.enabledCalls).toEqual([['org-1', false]]);
    expect(
      member.renderer.root.findAll(node => String(node.type) === 'PermissionDenied')
    ).toHaveLength(1);
    act(() => {
      member.renderer.unmount();
    });
  });

  it('shows the unavailable state when a background refetch receives the feature refusal over cached data', async () => {
    query.data = { output_available: false };
    query.isError = true;
    query.error = forbiddenError();

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    await waitFor(() => collectText(renderer.toJSON()).includes(EXPECTED_TITLE));

    expect(renderer.root.findAll(node => String(node.type) === 'EmptyStateMock')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'GuardrailsFormMock')).toHaveLength(
      0
    );

    act(() => {
      renderer.unmount();
    });
  });

  it('renders QueryError for a non-feature refusal when no data is cached', async () => {
    query.isError = true;
    query.error = forbiddenError('You cannot access this organization');

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));
    await waitFor(
      () => renderer.root.findAll(node => String(node.type) === 'QueryError').length === 1
    );

    expect(renderer.root.findAll(node => String(node.type) === 'EmptyStateMock')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the form mounted on a transient background refetch error with cached data', async () => {
    query.data = { output_available: false };
    query.isError = true;
    query.error = new Error('network failed');

    const { renderer } = await renderWithProviders(createElement(OrganizationGuardrailsScreen));

    expect(collectText(renderer.toJSON())).toContain('org-1:1');
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});
