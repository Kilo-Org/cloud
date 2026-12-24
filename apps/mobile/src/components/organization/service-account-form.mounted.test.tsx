/* eslint-disable max-lines -- the form's create, validation, edit, delete and draft paths share one mock harness */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ServiceAccountForm } from './service-account-form';
import { type ServiceAccountFormDraft } from './service-account-form-model';

type Account = {
  id: string;
  organizationId: string;
  kiloUserId: string;
  name: string;
  description: string | null;
  status: 'active' | 'suspended';
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  dailyLimitUsd: number | null;
  dailyUsageUsd: number;
  monthlyLimitUsd: number | null;
  monthlyUsageUsd: number;
};

const mutations = vi.hoisted(() => ({
  create: { isPending: false, mutate: vi.fn() },
  update: { isPending: false, mutate: vi.fn() },
  setStatus: { isPending: false, mutate: vi.fn() },
  remove: { isPending: false, mutate: vi.fn() },
}));

const nav = vi.hoisted(() => ({
  routes: [] as { key: string; name: string }[],
  index: 0,
  isFocused: true,
}));

const router = vi.hoisted(() => ({
  dismissTo: vi.fn<(href: unknown) => void>(),
  back: vi.fn(),
  canGoBack: vi.fn(() => true),
}));

const stackSafeReplace = vi.hoisted(() => ({ replace: vi.fn<(href: unknown) => void>() }));
const confirmMock = vi.hoisted(() => vi.fn());
const scrollToField = vi.hoisted(() => vi.fn());
const guard = vi.hoisted(
  (): {
    leave: (() => void)[];
    handleDirtyChange: Mock<(dirty: boolean) => void>;
    props: Record<string, unknown>;
  } => ({
    leave: [],
    handleDirtyChange: vi.fn<(dirty: boolean) => void>(),
    props: {},
  })
);

type DraftState =
  | { kind: 'loading'; save: (value: unknown) => void; clear: () => void }
  | { kind: 'ready'; value: unknown; save: (value: unknown) => void; clear: () => void };

type DraftMock = {
  save: Mock<(value: unknown) => void>;
  clear: Mock<() => void>;
  state: DraftState;
};

const draft = vi.hoisted((): DraftMock => ({
  save: vi.fn<(value: unknown) => void>(),
  clear: vi.fn<() => void>(),
  state: { kind: 'loading', save: () => undefined, clear: () => undefined },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({
    dismissTo: router.dismissTo,
    back: router.back,
    canGoBack: router.canGoBack,
  }),
  useNavigation: () => ({
    getState: () => ({ index: nav.index, routes: nav.routes }),
    isFocused: () => nav.isFocused,
  }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => stackSafeReplace,
}));
vi.mock('@/components/profiles/use-metadata-leave-guard', () => ({
  useMetadataLeaveGuard: (props: Record<string, unknown>) => {
    guard.props = props;
    return {
      handleDirtyChange: guard.handleDirtyChange,
      leaveWithoutAsking: (leave: () => void) => {
        guard.leave.push(leave);
      },
      dialog: null,
    };
  },
}));
vi.mock('@/lib/hooks/use-org-service-accounts-queries', () => ({
  useOrgServiceAccountMutations: () => mutations,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
vi.mock('@/lib/persist/use-form-draft', () => ({ useFormDraft: () => draft.state }));
vi.mock('@/lib/persist/drafts', () => ({
  orgServiceAccountFormDraftKey: (organizationId: string, serviceAccountId: string | null) =>
    `org-service-account-form:${organizationId}:${serviceAccountId ?? 'new'}`,
}));
vi.mock('@/lib/hooks/use-form-field-scroll', () => ({
  useFormFieldScroll: () => ({
    scrollRef: { current: null },
    fieldLayout: () => () => undefined,
    scrollToField,
  }),
}));
vi.mock('@/lib/format', () => ({
  formatNumber: String,
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, dialog: null }),
}));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/organization/org-form-actions', () => ({ OrgFormActions: 'OrgFormActions' }));

const ACCOUNT: Account = {
  id: 'sa-1',
  organizationId: 'org-1',
  kiloUserId: 'service_account_ci',
  name: 'CI Eval Runner',
  description: 'Background evals',
  status: 'active',
  createdByUserId: 'user-1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  dailyLimitUsd: 50,
  dailyUsageUsd: 12.34,
  monthlyLimitUsd: 1000,
  monthlyUsageUsd: 245.67,
};

type WidgetProps = Record<string, unknown>;

function byType(root: ReactTestInstance, type: string) {
  return root.findAll(node => String(node.type) === type);
}

function fieldOf(root: ReactTestInstance, label: string): WidgetProps | undefined {
  const field = byType(root, 'FormField').find(node => (node.props as WidgetProps).label === label);
  return field === undefined ? undefined : (field.props as WidgetProps);
}

function changeField(root: ReactTestInstance, label: string, value: string): void {
  const field = fieldOf(root, label);
  if (field === undefined) {
    throw new Error(`field ${label} was not rendered`);
  }
  const handler = field.onChangeText;
  if (typeof handler !== 'function') {
    throw new TypeError(`field ${label} has no change handler`);
  }
  act(() => {
    (handler as (next: string) => void)(value);
  });
}

function actionsOf(root: ReactTestInstance): WidgetProps {
  const actions = byType(root, 'OrgFormActions')[0];
  if (actions === undefined) {
    throw new Error('the form actions were not rendered');
  }
  return actions.props as WidgetProps;
}

function invokeHandler(value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError('expected a handler');
  }
  act(() => {
    (value as () => void)();
  });
}

function settleMutation(
  mutation: { mutate: { mock: { calls: unknown[][] } } },
  result?: unknown
): void {
  const call = mutation.mutate.mock.calls.at(-1);
  if (call === undefined) {
    throw new Error('the mutation never ran');
  }
  const options = call[1] as { onSuccess?: (result: unknown) => void } | undefined;
  if (typeof options?.onSuccess !== 'function') {
    throw new TypeError('the mutation carried no success callback');
  }
  act(() => {
    options.onSuccess?.(result);
  });
}

function theLeave(): () => void {
  const leave = guard.leave.at(-1);
  if (leave === undefined) {
    throw new Error('no guarded leave was queued');
  }
  return leave;
}

const mountedUnmounts: (() => void)[] = [];

async function mountForm(account: Account | undefined) {
  const mounted = await renderWithProviders(
    createElement(ServiceAccountForm, { organizationId: 'org-1', account })
  );
  mountedUnmounts.push(mounted.unmount);
  return mounted.renderer;
}

beforeEach(() => {
  for (const unmount of mountedUnmounts.splice(0)) {
    unmount();
  }
  mutations.create.mutate.mockReset();
  mutations.update.mutate.mockReset();
  mutations.setStatus.mutate.mockReset();
  mutations.remove.mutate.mockReset();
  confirmMock.mockReset();
  scrollToField.mockReset();
  router.dismissTo.mockReset();
  router.back.mockReset();
  stackSafeReplace.replace.mockReset();
  draft.save.mockClear();
  draft.clear.mockClear();
  guard.leave = [];
  guard.handleDirtyChange.mockClear();
  nav.routes = [
    { key: 'hub-1', name: 'index' },
    { key: 'list-1', name: 'service-accounts' },
    { key: 'form-1', name: 'service-account-form' },
  ];
  nav.index = 2;
  nav.isFocused = true;
  draft.state = { kind: 'ready', value: null, save: draft.save, clear: draft.clear };
});

describe('ServiceAccountForm create path', () => {
  it('validates the name and spend limits against the server contract', async () => {
    const renderer = await mountForm(undefined);
    changeField(renderer.root, i18n.t('organization.serviceAccounts.nameLabel'), 'CI Runner');
    changeField(renderer.root, i18n.t('organization.serviceAccounts.dailyLimitLabel'), '-1');
    changeField(renderer.root, i18n.t('organization.serviceAccounts.monthlyLimitLabel'), '100001');

    invokeHandler(actionsOf(renderer.root).onSave);

    expect(mutations.create.mutate).not.toHaveBeenCalled();
    expect(
      fieldOf(renderer.root, i18n.t('organization.serviceAccounts.dailyLimitLabel'))?.error
    ).toBe(i18n.t('organization.memberLimit.blankWithoutLimitError', { max: '2000' }));
    expect(
      fieldOf(renderer.root, i18n.t('organization.serviceAccounts.monthlyLimitLabel'))?.error
    ).toBe(i18n.t('organization.serviceAccounts.monthlyLimitRange', { max: '100000' }));
  });

  it('creates the account, clears its draft and returns to the list', async () => {
    const renderer = await mountForm(undefined);
    changeField(renderer.root, i18n.t('organization.serviceAccounts.nameLabel'), 'CI Runner');
    changeField(
      renderer.root,
      i18n.t('organization.serviceAccounts.descriptionLabel'),
      '  Background evals  '
    );
    changeField(renderer.root, i18n.t('organization.serviceAccounts.dailyLimitLabel'), '50');
    expect(draft.save).toHaveBeenCalled();
    expect(guard.handleDirtyChange).toHaveBeenLastCalledWith(true);

    invokeHandler(actionsOf(renderer.root).onSave);

    expect(mutations.create.mutate).toHaveBeenCalledOnce();
    expect(mutations.create.mutate).toHaveBeenCalledWith(
      {
        name: 'CI Runner',
        description: 'Background evals',
        dailyLimitUsd: 50,
        monthlyLimitUsd: null,
      },
      expect.anything()
    );
    settleMutation(mutations.create);
    expect(draft.clear).toHaveBeenCalledOnce();
    theLeave()();
    expect(router.dismissTo).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/service-accounts'
    );
  });

  it('holds the create form in its loading shape until the draft settles', async () => {
    draft.state = { kind: 'loading', save: draft.save, clear: draft.clear };
    const renderer = await mountForm(undefined);

    expect(byType(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(byType(renderer.root, 'FormField')).toEqual([]);
  });
});

describe('ServiceAccountForm edit path', () => {
  it('saves the edited fields and toggles active status', async () => {
    const renderer = await mountForm(ACCOUNT);
    expect(
      fieldOf(renderer.root, i18n.t('organization.serviceAccounts.nameLabel'))?.defaultValue
    ).toBe('CI Eval Runner');

    changeField(renderer.root, i18n.t('organization.serviceAccounts.monthlyLimitLabel'), '2000');
    invokeHandler(actionsOf(renderer.root).onSave);
    expect(mutations.update.mutate).toHaveBeenCalledWith(
      {
        serviceAccountId: 'sa-1',
        name: 'CI Eval Runner',
        description: 'Background evals',
        dailyLimitUsd: 50,
        monthlyLimitUsd: 2000,
      },
      expect.anything()
    );
    settleMutation(mutations.update);
    theLeave()();

    const statusButton = byType(renderer.root, 'Button')[0];
    invokeHandler(statusButton?.props.onPress);
    expect(mutations.setStatus.mutate).toHaveBeenCalledWith({
      serviceAccountId: 'sa-1',
      status: 'suspended',
    });
  });

  it('confirms deletion through the native confirm dialog before removing', async () => {
    const renderer = await mountForm(ACCOUNT);

    invokeHandler(actionsOf(renderer.root).onDelete);
    const request = confirmMock.mock.calls.at(-1)?.[0] as
      | { title: string; message: string; confirmLabel: string; onConfirm: () => void }
      | undefined;
    expect(request?.title).toBe(i18n.t('organization.serviceAccounts.deleteTitle'));
    expect(request?.message).toBe(i18n.t('organization.serviceAccounts.deleteMessage'));
    expect(request?.confirmLabel).toBe(i18n.t('organization.serviceAccounts.deleteAction'));
    act(() => {
      request?.onConfirm();
    });
    expect(mutations.remove.mutate).toHaveBeenCalledWith(
      { serviceAccountId: 'sa-1' },
      expect.anything()
    );
    settleMutation(mutations.remove);
    expect(draft.clear).toHaveBeenCalledOnce();
    theLeave()();
    expect(router.dismissTo).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/service-accounts'
    );
  });

  it('seeds an edit form from its restored draft and reports the change', async () => {
    const restored: ServiceAccountFormDraft = {
      name: 'Drafted Runner',
      description: 'From draft',
      dailyLimit: '25',
      monthlyLimit: '',
    };
    draft.state = { kind: 'ready', value: restored, save: draft.save, clear: draft.clear };
    const renderer = await mountForm(ACCOUNT);

    expect(
      fieldOf(renderer.root, i18n.t('organization.serviceAccounts.nameLabel'))?.defaultValue
    ).toBe('Drafted Runner');
    expect(
      fieldOf(renderer.root, i18n.t('organization.serviceAccounts.dailyLimitLabel'))?.defaultValue
    ).toBe('25');
    expect(guard.handleDirtyChange).toHaveBeenLastCalledWith(true);
    expect(guard.props.onDiscard).toBe(draft.clear);
  });
});
