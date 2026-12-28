/* eslint-disable max-lines -- one mounted harness pins the form, secret-masking, delete flows, and the inline refusals for the variables screen */
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  changeText,
  confirmRequest,
  findAll,
  findField,
  findOne,
  findPressable,
  isSecretToggleOn,
  mountScreen,
  pressButton,
  pressPressable,
  rerenderScreen,
  type TestConfirmMock,
  testVars,
  type TestVars,
  toggleSecret,
} from '@/components/profiles/profile-variables-screen.test-helpers';
import { MAX_NETWORK_SECRETS } from '@/components/profiles/profile-network-secrets-model';
import { SECRET_MASK } from '@/components/profiles/profile-variables-model';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';
import { resetFormDraftsForTests } from '@/lib/form-draft';

/** The props the mocked `QueryError` host element carries; the renderer keeps them untyped. */
type RenderedQueryError = {
  variant?: string;
  title?: string;
  placement?: string;
  onRetry?: () => void;
};

const h = vi.hoisted(() => ({
  confirm: vi.fn(),
  error: vi.fn(),
  permission: 'allowed' as 'resolving' | 'allowed' | 'read-only',
  connectivity: 'online' as string,
  query: {
    data: undefined as TestVars | undefined,
    error: undefined as unknown,
    isError: false,
    isPending: true,
    isRefetching: false,
    refetch: vi.fn(),
  },
  mutations: {
    setVar: { mutateAsync: vi.fn(), isPending: false },
    deleteVar: { mutateAsync: vi.fn(), isPending: false },
  },
}));

/** The role sentence a member reads in the action's place. */
const ROLE_SENTENCE = 'Only organization owners and admins can change organization profiles.';

vi.mock('@/lib/hooks/use-can-manage-profiles', () => ({
  useOrganizationProfilePermission: () => h.permission,
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileVars: () => h.query,
  useAgentProfileOverview: () => ({ data: { name: 'Team profile' } }),
  useAgentProfileMutations: () => h.mutations,
}));
vi.mock('sonner-native', () => ({ toast: { error: h.error } }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => h.connectivity,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
  useColorScheme: () => 'light',
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Switch: 'Switch',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#000000',
    secondaryForeground: '#000000',
    destructive: '#FF0000',
  }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm, dialog: null }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  // The screen hands its action to the manage slot, so the stub renders what it
  // is given: the read-only sentence replaces the button in the same subtree.
  EmptyState: (props: { title: string; description?: ReactNode; action?: ReactNode }) =>
    createElement('EmptyState', { title: props.title }, props.description, props.action),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({
  EYEBROW_LATIN_DISPLAY: 'uppercase tracking-[1.5px]',
  Text: 'Text',
}));
vi.mock('@/components/ui/icons', () => ({
  Eye: 'Eye',
  EyeOff: 'EyeOff',
  KeyRound: 'KeyRound',
  Lock: 'Lock',
  Trash2: 'Trash2',
  Plus: 'Plus',
}));

describe('ProfileVariablesScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.permission = 'allowed';
    h.connectivity = 'online';
    Object.assign(h.query, {
      data: undefined,
      error: undefined,
      isError: false,
      isPending: true,
      isRefetching: false,
    });
    Object.assign(h.mutations.setVar, { isPending: false });
    Object.assign(h.mutations.deleteVar, { isPending: false });
  });

  it('loading: renders skeletons and no rows', async () => {
    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);

    unmount();
  });

  it('error: renders QueryError and Retry refetches', async () => {
    Object.assign(h.query, {
      isError: true,
      isPending: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    const queryError = findOne(renderer.root, 'QueryError');
    act(() => {
      (queryError.props as { onRetry: () => void }).onRetry();
    });
    expect(h.query.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('forbidden: names the permission state and offers no Retry', async () => {
    Object.assign(h.query, {
      isError: true,
      isPending: false,
      error: { data: { code: 'FORBIDDEN' } },
    });

    const { renderer, unmount } = await mountScreen();

    // The renderer keeps host props untyped; the stub's props are the screen's own.
    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.variant).toBe('permission');
    expect(queryError.title).toBeUndefined();
    expect(queryError.onRetry).toBeUndefined();
    // A read with nothing under it owns the surface, so it centres and no
    // tab scroller holds it.
    expect(queryError.placement).toBe('center');
    expect(findAll(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('server: keeps the load-failure title and a Retry that refetches', async () => {
    Object.assign(h.query, {
      isError: true,
      isPending: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    // The renderer keeps host props untyped; the stub's props are the screen's own.
    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.variant).toBe('server');
    expect(queryError.title).toBe("Couldn't load profiles");
    expect(typeof queryError.onRetry).toBe('function');
    act(() => {
      queryError.onRetry?.();
    });
    expect(h.query.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('empty: shows variablesEmpty and the add CTA opens the form', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No variables yet');
    pressButton(renderer.root, 'Add variable');
    expect(findField(renderer.root, 'Key')).toBeTruthy();

    unmount();
  });

  it('happy: an added variable is saved with a cleaned key and shown from a refetch', async () => {
    h.query.data = testVars();
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'api key');
    changeText(renderer.root, 'Value', 'shh');
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'API_KEY',
      value: 'shh',
      isSecret: false,
    });
    // The screen keeps no local mirror: until the invalidated query refetches,
    // the stale snapshot still renders no row, and the form has closed.
    await waitFor(() => findAll(renderer.root, 'FormField').length === 0);
    expect(
      findAll(renderer.root, 'Pressable').some(node => node.props.accessibilityLabel === 'API_KEY')
    ).toBe(false);

    h.query.data = testVars([{ key: 'API_KEY', value: 'shh', isSecret: false }]);
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });
    expect(findPressable(renderer.root, 'API_KEY')).toBeDefined();

    unmount();
  });

  it('happy: a saved secret renders only the masked value the server returns', async () => {
    h.query.data = testVars();
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'API_TOKEN');
    changeText(renderer.root, 'Value', 'plaintext-secret');
    toggleSecret(renderer.root, true);
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    await waitFor(() => findAll(renderer.root, 'FormField').length === 0);
    // With the snapshot unchanged, no locally mirrored plaintext row appears.
    expect(
      findAll(renderer.root, 'Pressable').some(
        node => node.props.accessibilityLabel === 'API_TOKEN'
      )
    ).toBe(false);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      'plaintext-secret'
    );

    h.query.data = testVars([{ key: 'API_TOKEN', value: '***', isSecret: true }]);
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });
    expect(findPressable(renderer.root, 'API_TOKEN')).toBeDefined();
    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain(SECRET_MASK);
    expect(texts).not.toContain('***');
    expect(texts).not.toContain('plaintext-secret');

    unmount();
  });

  it('names the profile variable limit above a disabled add', async () => {
    h.query.data = testVars(
      Array.from({ length: MAX_PROFILE_VARS }, (_, index) => ({
        key: `VAR_${String(index)}`,
        value: 'v',
        isSecret: false,
      }))
    );
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const limitCopy = i18n.t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS });

    // The limit sits above the add control, inside the same slot it fills.
    const footer = renderer.root.findAll(
      node =>
        String(node.type) === 'Button' ||
        (String(node.type) === 'Text' && node.props.children === limitCopy)
    );
    const noticeIndex = footer.findIndex(
      node => String(node.type) === 'Text' && node.props.children === limitCopy
    );
    const addIndex = footer.findIndex(node => String(node.type) === 'Button');
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    expect(noticeIndex).toBeLessThan(addIndex);

    // At the limit the add control is disabled, so the form cannot open from it.
    expect(footer[addIndex]?.props.disabled).toBe(true);

    unmount();

    // One row below the limit the same control is offered and says nothing.
    h.query.data = testVars(
      Array.from({ length: MAX_PROFILE_VARS - 1 }, (_, index) => ({
        key: `VAR_${String(index)}`,
        value: 'v',
        isSecret: false,
      }))
    );
    const belowLimit = await mountScreen();
    expect(findOne(belowLimit.renderer.root, 'Button').props.disabled).toBe(false);
    expect(
      findAll(belowLimit.renderer.root, 'Text').map(node => node.props.children)
    ).not.toContain(limitCopy);

    belowLimit.unmount();
  });

  const atVariableLimit = (): TestVars =>
    testVars([
      { key: 'API_KEY', value: 'old', isSecret: false },
      ...Array.from({ length: MAX_PROFILE_VARS - 1 }, (_, index) => ({
        key: `VAR_${String(index)}`,
        value: 'v',
        isSecret: false,
      })),
    ]);

  it('still fills a stored variable at the limit', async () => {
    h.query.data = atVariableLimit();
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'API_KEY');
    changeText(renderer.root, 'Value', 'new');
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
      key: 'API_KEY',
      value: 'new',
    });
    expect(h.error).not.toHaveBeenCalled();

    unmount();
  });

  it('states the limit only for a reader who can add variables', async () => {
    h.query.data = atVariableLimit();
    h.query.isPending = false;
    h.permission = 'read-only';

    const { renderer, unmount } = await mountScreen();
    const limitCopy = i18n.t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS });
    expect(
      findAll(renderer.root, 'Text')
        .map(node => node.props.children)
        .includes(limitCopy)
    ).toBe(false);

    unmount();
  });

  it('reaches a screen reader as the mark-secret switch alone, without a duplicate label stop', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');

    const label = i18n.t('profiles.secrets.markSecret');
    const labels = findAll(renderer.root, 'Text').filter(node => node.props.children === label);
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props).toMatchObject({
      accessible: false,
      importantForAccessibility: 'no',
    });
    expect(findAll(renderer.root, 'Switch').map(node => node.props.accessibilityLabel)).toEqual([
      label,
    ]);

    unmount();
  });

  it('names the key it will store when a typed key would be normalized', async () => {
    h.query.data = testVars();
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'API_की');
    changeText(renderer.root, 'Value', 'https://api.example.com/v1');

    // The two Devanagari characters become underscores in the stored key, so the
    // form says so before the reader taps Save.
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      'Will be saved as API___'
    );

    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    // The hint and the payload cannot disagree: both come from the same helper.
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'API___',
      value: 'https://api.example.com/v1',
      isSecret: false,
    });

    unmount();
  });

  it('stays quiet about a key that saves unchanged', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'API_KEY');

    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).not.toContain('Will be saved as API_KEY');

    unmount();
  });

  it('names the upper-cased key when only the letter case would change', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'api_key');

    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      'Will be saved as API_KEY'
    );

    unmount();
  });

  it('non-retryable: an empty key is refused, and an over-long key names the length', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    pressButton(renderer.root, 'Save');

    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Key').props.error).toBe('required');

    changeText(renderer.root, 'Key', 'a'.repeat(129));
    pressButton(renderer.root, 'Save');

    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Key').props.error).toBe('Key must be 128 characters or fewer');

    unmount();
  });

  it('non-retryable: a new key that cleans onto an existing one is refused', async () => {
    h.query.data = testVars([{ key: 'FOO_BAR', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'foo-bar');
    changeText(renderer.root, 'Value', '2');
    pressButton(renderer.root, 'Save');

    // The server upserts on (profile_id, key), so `foo-bar` would silently
    // replace `FOO_BAR`; the form refuses it instead of calling setVar.
    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Key').props.error).toBe(
      'This key already exists in the profile'
    );

    unmount();
  });

  it('non-retryable: clearing an existing value shows the required message instead of doing nothing', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'API_KEY');
    changeText(renderer.root, 'Value', '');
    pressButton(renderer.root, 'Save');

    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Value').props.error).toBe('Enter a value');

    // Typing a value clears the message without another save attempt.
    changeText(renderer.root, 'Value', '2');
    expect(findField(renderer.root, 'Value').props.error).toBeUndefined();

    unmount();
  });

  it('non-retryable: a new variable needs a value', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'API_KEY');
    pressButton(renderer.root, 'Save');

    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Value').props.error).toBe('Enter a value');
    expect(findField(renderer.root, 'Key').props.error).toBeUndefined();

    unmount();
  });

  it('retryable: a failure with no message toasts the fallback and keeps the form', async () => {
    h.query.data = testVars();
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.setVar.mutateAsync.mockRejectedValue(error);

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'API_KEY');
    changeText(renderer.root, 'Value', 'shh');
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.error.mock.calls.length > 0);
    expect(h.error).toHaveBeenCalledWith("Couldn't save variable");
    expect(findField(renderer.root, 'Key')).toBeTruthy();

    unmount();
  });

  it('happy: tapping a row edits its value under the same key', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'API_KEY');

    const keyField = findField(renderer.root, 'Key');
    expect(keyField.props.disabled).toBe(true);
    expect(keyField.props.defaultValue).toBe('API_KEY');
    // A non-secret edit keeps the plain Value placeholder.
    expect(findField(renderer.root, 'Value').props.placeholder).toBe('Value');

    changeText(renderer.root, 'Value', '2');
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'API_KEY',
      value: '2',
      isSecret: false,
    });

    unmount();
  });

  it('happy: a secret row masks its value and never echoes the stored value', async () => {
    h.query.data = testVars([{ key: 'TOKEN', value: '***', isSecret: true }]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Text').some(node => node.props.children === SECRET_MASK)).toBe(
      true
    );
    expect(findAll(renderer.root, 'Text').some(node => node.props.children === '***')).toBe(false);

    unmount();
  });

  it('happy: a secret value can be revealed only while editing', async () => {
    h.query.data = testVars([{ key: 'TOKEN', value: '***', isSecret: true }]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    // The row offers no reveal control.
    expect(
      findAll(renderer.root, 'Pressable').some(
        node => node.props.accessibilityLabel === 'Reveal value'
      )
    ).toBe(false);

    pressPressable(renderer.root, 'TOKEN');
    const valueField = findField(renderer.root, 'Value');
    expect(valueField.props.secureTextEntry).toBe(true);
    // A stored secret is never seeded into the edit field.
    expect(valueField.props.defaultValue).toBe('');
    // The empty field says what the user must do: type a new value to rotate.
    expect(valueField.props.placeholder).toBe('Enter new secret value');

    pressPressable(renderer.root, 'Reveal value');
    expect(findField(renderer.root, 'Value').props.secureTextEntry).toBe(false);
    // The revealed value's control names what it does now: it hides it again.
    expect(
      findAll(renderer.root, 'Pressable').some(
        node => node.props.accessibilityLabel === 'Reveal value'
      )
    ).toBe(false);
    pressPressable(renderer.root, 'Hide value');
    expect(findField(renderer.root, 'Value').props.secureTextEntry).toBe(true);

    unmount();
  });

  it('names each row delete control after the variable it removes', async () => {
    h.query.data = testVars([
      { key: 'API_KEY', value: '1', isSecret: false },
      { key: 'STRIPE_SECRET_KEY', value: '****', isSecret: true },
    ]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const deleteLabels = findAll(renderer.root, 'Pressable')
      .map(node => node.props.accessibilityLabel as string)
      .filter(label => label.startsWith('Delete'));
    expect(deleteLabels).toEqual(['Delete variable API_KEY', 'Delete variable STRIPE_SECRET_KEY']);

    unmount();
  });

  it('read-only: rows render without edit or delete controls, under the sentence naming who may act', async () => {
    h.permission = 'read-only';
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    const { renderer, unmount } = await mountScreen();
    const rowActions = findAll(renderer.root, 'Pressable').filter(node =>
      String(node.props.accessibilityLabel).startsWith('Delete variable')
    );
    expect(rowActions).toHaveLength(0);
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      i18n.t('profiles.organizationRoleRequired')
    );
    unmount();
  });

  it('read-only: the empty state names who may act in place of the add control', async () => {
    h.permission = 'read-only';
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No variables yet');
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      i18n.t('profiles.organizationRoleRequired')
    );
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);

    unmount();
  });

  it('resolving: the empty state renders neither the sentence nor an action', async () => {
    h.permission = 'resolving';
    h.query.data = testVars();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('profiles.organizationRoleRequired')
    );

    unmount();
  });

  it('happy: confirming delete calls deleteVar and drops the row from the refetch', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    h.mutations.deleteVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, queryClient, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete variable API_KEY');
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });

    await waitFor(() => h.mutations.deleteVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.deleteVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'API_KEY',
    });
    // Until the invalidated query refetches, the stale snapshot still renders
    // the row: the screen does not filter its own copy.
    expect(findPressable(renderer.root, 'API_KEY')).toBeDefined();

    h.query.data = testVars();
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });
    expect(
      findAll(renderer.root, 'Pressable').some(node => node.props.accessibilityLabel === 'API_KEY')
    ).toBe(false);

    unmount();
  });

  it('keeps the row and shows a delete-specific fallback for an unreadable error', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    h.mutations.deleteVar.mutateAsync.mockRejectedValueOnce(undefined);

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete variable API_KEY');
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });

    expect(h.mutations.deleteVar.mutateAsync).toHaveBeenCalledWith({
      profileId: 'profile-1',
      key: 'API_KEY',
    });
    expect(findPressable(renderer.root, 'API_KEY')).toBeDefined();
    expect(h.error).toHaveBeenCalledExactlyOnceWith("Couldn't delete variable");
    unmount();
  });

  it('keeps the row without duplicating the mutation toast for a readable delete error', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    h.mutations.deleteVar.mutateAsync.mockRejectedValueOnce(new Error('Permission denied'));

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete variable API_KEY');
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });

    expect(h.mutations.deleteVar.mutateAsync).toHaveBeenCalledOnce();
    expect(findPressable(renderer.root, 'API_KEY')).toBeDefined();
    expect(h.error).not.toHaveBeenCalled();
    unmount();
  });

  it('disables delete and refuses another confirmation while deletion is pending', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();
    h.mutations.deleteVar.isPending = true;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findPressable(renderer.root, 'Delete variable API_KEY').props.disabled).toBe(true);
    pressPressable(renderer.root, 'Delete variable API_KEY');
    expect(h.confirm).not.toHaveBeenCalled();
    h.mutations.deleteVar.isPending = false;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findPressable(renderer.root, 'Delete variable API_KEY').props.disabled).toBe(false);
    pressPressable(renderer.root, 'Delete variable API_KEY');
    expect(h.confirm).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('keeps the rows while a refetch is in flight', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();

    h.query.isRefetching = true;
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(findPressable(renderer.root, 'API_KEY')).toBeTruthy();

    unmount();
  });

  it('restores an open add form with its key, value and secret after a remount', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'portal token');
    changeText(first.renderer.root, 'Value', 'super-secret-value');
    toggleSecret(first.renderer.root, true);
    first.unmount();

    const second = await mountScreen();
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('portal token');
    expect(findField(second.renderer.root, 'Value').props.defaultValue).toBe('super-secret-value');
    expect(isSecretToggleOn(second.renderer.root)).toBe(true);
    // The normalization hint is rebuilt from the restored key, not just the text.
    expect(findAll(second.renderer.root, 'Text').map(node => node.props.children)).toContain(
      'Will be saved as PORTAL_TOKEN'
    );
    second.unmount();
  });

  it('restores an edit form with the value typed into it after a remount', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '***', isSecret: true }]);
    h.query.isPending = false;

    const first = await mountScreen();
    pressPressable(first.renderer.root, 'API_KEY');
    changeText(first.renderer.root, 'Value', 'rotated-secret');
    first.unmount();

    const second = await mountScreen();
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('API_KEY');
    expect(findField(second.renderer.root, 'Value').props.defaultValue).toBe('rotated-secret');
    second.unmount();
  });

  it('clears the draft when the variable is saved', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'PORTAL_TOKEN');
    changeText(first.renderer.root, 'Value', 'super-secret-value');
    pressButton(first.renderer.root, 'Save');
    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    first.unmount();

    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    second.unmount();
  });

  it('clears the draft when the form is cancelled', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'PORTAL_TOKEN');
    pressButton(first.renderer.root, 'Cancel');
    first.unmount();

    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    second.unmount();
  });
  it('still offers the add control when the restored edit names a row that is gone', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const first = await mountScreen();
    pressPressable(first.renderer.root, 'API_KEY');
    first.unmount();

    // The row was deleted elsewhere while the screen was away, so the restored
    // edit has nothing to edit; the screen must not strand the reader without
    // the add control.
    h.query.data = testVars([{ key: 'OTHER_KEY', value: '2', isSecret: false }]);
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    pressButton(second.renderer.root, 'Add variable');
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('');
    second.unmount();
  });

  it('hides a stored add form from a member and names the required role', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'PORTAL_TOKEN');
    changeText(first.renderer.root, 'Value', 'super-secret-value');
    first.unmount();

    h.permission = 'read-only';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    expect(findAll(second.renderer.root, 'StateAction')).toHaveLength(0);
    expect(
      findAll(second.renderer.root, 'Text').filter(node => node.props.children === ROLE_SENTENCE)
    ).toHaveLength(1);
    second.unmount();
  });

  it('does not reopen the stored form once the denied read dropped it', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'PORTAL_TOKEN');
    first.unmount();

    h.permission = 'read-only';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);

    h.permission = 'allowed';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    pressButton(second.renderer.root, 'Add variable');
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('');
    second.unmount();
  });

  it('keeps the stored form while the role resolves and reopens it on its text', async () => {
    h.query.data = testVars();
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 'Add variable');
    changeText(first.renderer.root, 'Key', 'portal token');
    changeText(first.renderer.root, 'Value', 'super-secret-value');
    first.unmount();

    h.permission = 'resolving';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);

    h.permission = 'allowed';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('portal token');
    expect(findField(second.renderer.root, 'Value').props.defaultValue).toBe('super-secret-value');
    second.unmount();
  });

  it('closes the open form when the role drops and keeps it closed on return', async () => {
    h.query.data = testVars([{ key: 'API_KEY', value: '1', isSecret: false }]);
    h.query.isPending = false;

    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add variable');
    changeText(renderer.root, 'Key', 'PORTAL_TOKEN');

    h.permission = 'read-only';
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);

    h.permission = 'allowed';
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
    unmount();
  });
});

/** The key the fixture row holds; the dialog must isolate exactly this run. */
const VARIABLE_KEY = 'API_KEY';

/** The confirm sheet's request, as the screen hands it to `useConfirmDialog`. */
type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

/** Read the request the screen raised, without answering it. */
function deleteRequest(): ConfirmRequest {
  const request = h.confirm.mock.calls[0]?.[0] as ConfirmRequest | undefined;
  if (!request) {
    throw new Error('the screen asked for no confirmation');
  }
  return request;
}

describe('ProfileVariablesScreen delete confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.permission = 'allowed';
    h.connectivity = 'online';
    h.query.data = testVars([{ key: VARIABLE_KEY, value: '1', isSecret: false }]);
    h.query.error = undefined;
    h.query.isError = false;
    h.query.isPending = false;
    h.query.isRefetching = false;
    Object.assign(h.mutations.deleteVar, { isPending: false });
  });

  // The dialog used to read "Delete" as both its title and its confirm label,
  // with the bare key as the message, so the reader was never told what removing
  // the value would do.
  it('asks for consent with the key in the title and states the consequence', async () => {
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete variable ${VARIABLE_KEY}`);
    const request = deleteRequest();

    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(request).toMatchObject({
      title: i18n.t('profiles.variableDeleteTitle', { key: isolateLtrBidiText(VARIABLE_KEY) }),
      message: i18n.t('profiles.variableDeleteMessage'),
      confirmLabel: i18n.t('profiles.variableDeleteConfirm'),
    });
    expect(request.confirmLabel).not.toBe(i18n.t('common.delete'));
    expect(request.title).not.toBe(request.message);
    expect(request.title).not.toBe(VARIABLE_KEY);
    expect(request.message).not.toBe(VARIABLE_KEY);

    unmount();
  });

  // A variable key is compared character by character, so a right-to-left
  // sentence must not reorder it: one explicit left-to-right run, no more.
  it('keeps the key in exactly one left-to-right isolate pair', async () => {
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete variable ${VARIABLE_KEY}`);
    const { title } = deleteRequest();

    expect(title).toContain(`\u2066${VARIABLE_KEY}\u2069`);
    expect(title.split('\u2066')).toHaveLength(2);
    expect(title.split('\u2069')).toHaveLength(2);

    unmount();
  });

  it('deletes nothing until the reader confirms, then deletes that variable', async () => {
    h.mutations.deleteVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete variable ${VARIABLE_KEY}`);
    const request = deleteRequest();

    expect(h.mutations.deleteVar.mutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      request.onConfirm();
      await Promise.resolve();
    });

    expect(h.mutations.deleteVar.mutateAsync).toHaveBeenCalledTimes(1);
    expect(h.mutations.deleteVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: VARIABLE_KEY,
    });

    unmount();
  });
});

describe('ProfileVariablesScreen network secrets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.permission = 'allowed';
    h.connectivity = 'online';
    h.query.data = testVars();
    h.query.error = undefined;
    h.query.isError = false;
    h.query.isPending = false;
    h.query.isRefetching = false;
    Object.assign(h.mutations.setVar, { isPending: false });
    Object.assign(h.mutations.deleteVar, { isPending: false });
  });

  const networkRow = (
    key = 'NPM_TOKEN',
    allowedHosts: readonly string[] = ['registry.npmjs.org']
  ) => ({
    key,
    value: '***',
    isSecret: true,
    delivery: 'network' as const,
    allowedHosts,
    locations: ['header'],
  });

  it('adds a network secret with normalized hosts and the header location', async () => {
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, 'Add network secret');
    changeText(renderer.root, 'Key', 'NPM_TOKEN');
    changeText(renderer.root, 'Value', 'npm-secret');
    changeText(
      renderer.root,
      'Allowed domains',
      'Registry.NPMJS.org., npm.pkg.github.com registry.npmjs.org'
    );
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'NPM_TOKEN',
      value: 'npm-secret',
      isSecret: true,
      networkSecret: {
        allowedHosts: ['npm.pkg.github.com', 'registry.npmjs.org'],
        locations: ['header'],
      },
    });
    await waitFor(() => findAll(renderer.root, 'FormField').length === 0);
    expect(h.error).not.toHaveBeenCalled();

    unmount();
  });

  it('validates network secret fields in key, value, allowed-domain order', async () => {
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, 'Add network secret');
    pressButton(renderer.root, 'Save');
    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Key').props.error).toBe('required');

    changeText(renderer.root, 'Key', 'NPM_TOKEN');
    pressButton(renderer.root, 'Save');
    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Value').props.error).toBe('Enter a value');

    changeText(renderer.root, 'Value', 'npm-secret');
    pressButton(renderer.root, 'Save');
    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Allowed domains').props.error).toBe(
      'Enter at least one allowed domain'
    );

    changeText(renderer.root, 'Allowed domains', 'api.github.com');
    pressButton(renderer.root, 'Save');
    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Allowed domains').props.error).toBe(
      i18n.t('profiles.networkSecrets.hostForbidden')
    );

    unmount();
  });

  it('rejects a new network key that collides with an environment variable key', async () => {
    h.query.data = testVars([{ key: 'SHARED_KEY', value: '1', isSecret: false }]);
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, 'Add network secret');
    changeText(renderer.root, 'Key', 'SHARED_KEY');
    changeText(renderer.root, 'Value', 'npm-secret');
    changeText(renderer.root, 'Allowed domains', 'registry.npmjs.org');
    pressButton(renderer.root, 'Save');

    expect(h.mutations.setVar.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Key').props.error).toBe(
      'This key already exists in the profile'
    );

    unmount();
  });

  it('keeps network rows out of environment rows and renders their allowed hosts', async () => {
    h.query.data = testVars([
      { key: 'API_KEY', value: '1', isSecret: false, delivery: 'env' },
      networkRow('NPM_TOKEN', ['NPM.Pkg.GitHub.com', 'registry.npmjs.org']),
    ]);
    const { renderer, unmount } = await mountScreen();

    expect(findPressable(renderer.root, 'API_KEY')).toBeDefined();
    expect(
      findAll(renderer.root, 'Pressable').some(
        node => node.props.accessibilityLabel === 'NPM_TOKEN'
      )
    ).toBe(false);
    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('NPM_TOKEN');
    expect(texts).toContain('npm.pkg.github.com');
    expect(texts).toContain('registry.npmjs.org');

    unmount();
  });

  it('opens replace with an empty secret, the stored key and existing allowed hosts', async () => {
    h.query.data = testVars([
      networkRow('NPM_TOKEN', ['registry.npmjs.org', 'npm.pkg.github.com']),
    ]);
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, 'Replace value for NPM_TOKEN');
    const keyField = findField(renderer.root, 'Key');
    expect(keyField.props.disabled).toBe(true);
    expect(keyField.props.defaultValue).toBe('NPM_TOKEN');
    const valueField = findField(renderer.root, 'Value');
    expect(valueField.props.defaultValue).toBe('');
    expect(valueField.props.secureTextEntry).toBe(true);
    expect(findField(renderer.root, 'Allowed domains').props.defaultValue).toBe(
      'npm.pkg.github.com, registry.npmjs.org'
    );

    changeText(renderer.root, 'Value', 'rotated-secret');
    pressButton(renderer.root, 'Save');

    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'NPM_TOKEN',
      value: 'rotated-secret',
      isSecret: true,
      networkSecret: {
        allowedHosts: ['npm.pkg.github.com', 'registry.npmjs.org'],
        locations: ['header'],
      },
    });

    unmount();
  });

  it('confirms network secret deletion with bidi-isolated key and deletes that key', async () => {
    h.query.data = testVars([networkRow('NPM_TOKEN')]);
    h.mutations.deleteVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, 'Delete network secret NPM_TOKEN');
    expect(h.mutations.deleteVar.mutateAsync).not.toHaveBeenCalled();
    const request = h.confirm.mock.calls[0]?.[0] as {
      title: string;
      message: string;
      confirmLabel: string;
      onConfirm: () => void;
    };
    expect(request).toMatchObject({
      title: i18n.t('profiles.networkSecrets.deleteTitle', {
        key: isolateLtrBidiText('NPM_TOKEN'),
      }),
      message: i18n.t('profiles.networkSecrets.deleteMessage'),
      confirmLabel: i18n.t('profiles.networkSecrets.deleteConfirm'),
    });
    expect(request.title).toContain('\u2066NPM_TOKEN\u2069');
    expect(request.title.split('\u2066')).toHaveLength(2);
    expect(request.title.split('\u2069')).toHaveLength(2);

    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });
    await waitFor(() => h.mutations.deleteVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.deleteVar.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      key: 'NPM_TOKEN',
    });

    unmount();
  });

  it('read-only: renders network rows without replace, delete or add controls', async () => {
    h.permission = 'read-only';
    h.query.data = testVars([
      { key: 'API_KEY', value: '1', isSecret: false, delivery: 'env' },
      networkRow('NPM_TOKEN'),
    ]);
    const { renderer, unmount } = await mountScreen();

    const labels = findAll(renderer.root, 'Pressable').map(node =>
      String(node.props.accessibilityLabel)
    );
    expect(labels).not.toContain('Add network secret');
    expect(labels.some(label => label.startsWith('Delete network secret'))).toBe(false);
    expect(labels.some(label => label.startsWith('Replace value for'))).toBe(false);
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('NPM_TOKEN');
    expect(texts).toContain('registry.npmjs.org');
    expect(
      texts.filter(child => child === i18n.t('profiles.organizationRoleRequired'))
    ).toHaveLength(1);

    unmount();
  });

  it('disables add at the network cap while still allowing replace', async () => {
    h.query.data = testVars(
      Array.from({ length: MAX_NETWORK_SECRETS }, (_, index) => networkRow(`NET_${String(index)}`))
    );
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    const addAction = findPressable(renderer.root, 'Add network secret');
    expect(addAction.props.disabled).toBe(true);
    pressPressable(renderer.root, 'Add network secret');
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      i18n.t('profiles.networkSecrets.limitReached', { max: MAX_NETWORK_SECRETS })
    );

    pressPressable(renderer.root, 'Replace value for NET_0');
    changeText(renderer.root, 'Value', 'rotated');
    pressButton(renderer.root, 'Save');
    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
      key: 'NET_0',
      value: 'rotated',
      networkSecret: { allowedHosts: ['registry.npmjs.org'], locations: ['header'] },
    });

    unmount();
  });

  it('disables add at the shared profile variable cap while still allowing replace', async () => {
    h.query.data = testVars([
      networkRow('NET_0'),
      ...Array.from({ length: MAX_PROFILE_VARS - 1 }, (_, index) => ({
        key: `VAR_${String(index)}`,
        value: 'v',
        isSecret: false,
        delivery: 'env' as const,
      })),
    ]);
    h.mutations.setVar.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    const addAction = findPressable(renderer.root, 'Add network secret');
    expect(addAction.props.disabled).toBe(true);
    pressPressable(renderer.root, 'Add network secret');
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);

    pressPressable(renderer.root, 'Replace value for NET_0');
    changeText(renderer.root, 'Value', 'rotated');
    pressButton(renderer.root, 'Save');
    await waitFor(() => h.mutations.setVar.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setVar.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
      key: 'NET_0',
      value: 'rotated',
    });

    unmount();
  });

  it('restores the network editor draft across remounts and clears it on cancel', async () => {
    const first = await mountScreen();
    pressPressable(first.renderer.root, 'Add network secret');
    changeText(first.renderer.root, 'Key', 'DRAFT_TOKEN');
    changeText(first.renderer.root, 'Value', 'draft-secret');
    changeText(first.renderer.root, 'Allowed domains', 'registry.npmjs.org');
    first.unmount();

    const second = await mountScreen();
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('DRAFT_TOKEN');
    expect(findField(second.renderer.root, 'Value').props.defaultValue).toBe('draft-secret');
    expect(findField(second.renderer.root, 'Allowed domains').props.defaultValue).toBe(
      'registry.npmjs.org'
    );

    pressButton(second.renderer.root, 'Cancel');
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    second.unmount();

    const third = await mountScreen();
    expect(findAll(third.renderer.root, 'FormField')).toHaveLength(0);
    third.unmount();
  });

  it('closes the network editor and clears its draft when permission drops to read-only', async () => {
    const first = await mountScreen();
    pressPressable(first.renderer.root, 'Add network secret');
    changeText(first.renderer.root, 'Key', 'DRAFT_TOKEN');
    changeText(first.renderer.root, 'Value', 'draft-secret');
    first.unmount();

    const second = await mountScreen();
    h.permission = 'read-only';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);

    h.permission = 'allowed';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    pressPressable(second.renderer.root, 'Add network secret');
    expect(findField(second.renderer.root, 'Key').props.defaultValue).toBe('');
    second.unmount();
  });
});
