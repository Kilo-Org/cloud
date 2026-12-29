/* eslint-disable max-lines -- one mounted case per skills screen state: loading, error, empty, rows, edit, add, validation, refused saves, and delete */
import { strToU8, zipSync } from 'fflate';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  changeText,
  confirmRequest,
  findAll,
  findField,
  findOne,
  mountScreen,
  pressAddButton,
  pressEmptyAction,
  pressImportButton,
  pressPressable,
  pressSheetCancel,
  pressSheetDone,
  rerenderScreen,
  type TestConfirmMock,
  testSkill,
  testSkills,
} from '@/components/profiles/profile-skills-screen.test-helpers';
import { MAX_SKILL_ZIP_BYTES } from '@/components/profiles/skill-zip-archive';
import { i18n } from '@/i18n';
import { MAX_PROFILE_SKILLS, SKILL_NAME_MAX_LENGTH } from '@/lib/agent-profile-forms';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act, type ReactTestInstance } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';
import { resetFormDraftsForTests } from '@/lib/form-draft';

/** The props a mocked Switch host element exposes, which the renderer keeps untyped. */
type ToggleProps = { onValueChange: (value: boolean) => void };

/** Build a skill-bundle zip from text entries for screen import tests. */
function skillZip(entries: Record<string, string>): Uint8Array<ArrayBuffer> {
  const data: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) {
    data[name] = strToU8(content);
  }
  return new Uint8Array(zipSync(data));
}

/** The import control's busy flag, read from the untyped host props. */
function importButtonBusy(root: ReactTestInstance): boolean | undefined {
  const button = findAll(root, 'Button').at(-1);
  const props = button?.props as { accessibilityState?: { busy?: boolean } } | undefined;
  return props?.accessibilityState?.busy;
}

/** The rendered text node whose content is exactly `copy`. */
function lineWith(root: ReactTestInstance, copy: string): ReactTestInstance {
  const node = findAll(root, 'Text').find(candidate => candidate.props.children === copy);
  if (!node) {
    throw new Error(`no line renders ${copy}`);
  }
  return node;
}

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
  success: vi.fn(),
  connectivity: 'online' as string,
  picker: {
    getDocumentAsync: vi.fn(),
    readBytes: vi.fn(),
    close: vi.fn(),
    deleteFile: vi.fn(),
    bytes: new Uint8Array(),
  },
  query: {
    data: undefined as unknown,
    error: undefined as unknown,
    isError: false,
    isPending: true,
    isRefetching: false,
    refetch: vi.fn(),
  },
  mutations: {
    createCustomSkill: { mutateAsync: vi.fn(), isPending: false },
    updateSkill: { mutateAsync: vi.fn(), isPending: false },
    deleteSkill: { mutateAsync: vi.fn(), isPending: false },
    setSkillEnabled: { mutate: vi.fn(), isPending: false },
  },
}));

const permissionState = vi.hoisted(() => ({
  permission: 'allowed' as 'resolving' | 'allowed' | 'read-only',
}));

/** The role sentence a member reads in the action's place. */
const ROLE_SENTENCE = 'Only organization owners and admins can change organization profiles.';

vi.mock('@/lib/hooks/use-can-manage-profiles', () => ({
  useOrganizationProfilePermission: () => permissionState.permission,
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileSkills: () => h.query,
  useAgentProfileOverview: () => ({ data: { name: 'Team profile' } }),
  useAgentProfileMutations: () => h.mutations,
}));
vi.mock('sonner-native', () => ({ toast: { error: h.error, success: h.success } }));
vi.mock('expo-document-picker', () => ({
  getDocumentAsync: h.picker.getDocumentAsync,
}));
vi.mock('expo-file-system', () => ({
  File: class MockFile {
    uri: string;
    readonly exists = true;
    constructor(uri: string) {
      this.uri = uri;
    }
    // oxlint-disable-next-line eslint/class-methods-use-this -- mock mirrors the native File instance API.
    open() {
      return { readBytes: h.picker.readBytes, close: h.picker.close };
    }
    delete() {
      h.picker.deleteFile(this.uri);
    }
  },
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => h.connectivity,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Switch: 'Switch',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    mutedForeground: '#000000',
    destructive: '#FF0000',
    primaryForeground: '#000000',
  }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm, dialog: null }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: 'SessionPageSheet',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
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
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Archive: 'Archive',
  Pencil: 'Pencil',
  Sparkles: 'Sparkles',
  Trash2: 'Trash2',
  Plus: 'Plus',
}));

describe('ProfileSkillsScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    permissionState.permission = 'allowed';
    h.connectivity = 'online';
    Object.assign(h.query, {
      data: undefined,
      error: undefined,
      isError: false,
      isPending: true,
      isRefetching: false,
    });
    for (const mutation of Object.values(h.mutations)) {
      Object.assign(mutation, { isPending: false });
    }
  });

  it('loading: renders skeletons and no rows', async () => {
    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findAll(renderer.root, 'Switch')).toHaveLength(0);

    unmount();
  });

  it('error: renders QueryError and Retry refetches', async () => {
    Object.assign(h.query, {
      isError: true,
      isPending: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    act(() => {
      (findOne(renderer.root, 'QueryError').props as { onRetry: () => void }).onRetry();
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
    expect(queryError.title).toBe(
      i18n.t('common.couldNotOpen', { label: i18n.t('profiles.skillsTitle') })
    );
    expect(typeof queryError.onRetry).toBe('function');
    act(() => {
      queryError.onRetry?.();
    });
    expect(h.query.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('empty: shows skillsEmpty and the add CTA opens the sheet', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No skills yet');
    pressEmptyAction(renderer);
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('read-only: the empty state names who may act in place of the add control', async () => {
    permissionState.permission = 'read-only';
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No skills yet');
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      i18n.t('profiles.organizationRoleRequired')
    );
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);

    unmount();
  });

  it('read-only: a loaded list keeps its rows, drops its controls and names who may act', async () => {
    permissionState.permission = 'read-only';
    // Two source kinds, so each row paints the source under its name.
    h.query.data = testSkills([
      testSkill(),
      testSkill({ id: 'skill-2', name: 'frontend-rules', sourceType: 'imported' }),
    ]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Switch')[0]?.props.accessibilityLabel).toBe('code-review');
    // The row content is the edit action, so without the manage role it renders
    // no labelled control at all.
    expect(
      findAll(renderer.root, 'Pressable')
        .map(node => node.props.accessibilityLabel)
        .filter((label): label is string => typeof label === 'string')
    ).toEqual([]);
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      i18n.t('profiles.organizationRoleRequired')
    );

    // With nothing to open the row renders static, so the source it paints stays
    // a text stop instead of being hidden for a press that does not exist.
    const sourceLine = findAll(renderer.root, 'Text').find(
      node => node.props.children === i18n.t('profiles.skillSourceCustom')
    );
    expect(sourceLine?.props.accessible).toBeUndefined();
    expect(sourceLine?.props.importantForAccessibility).toBeUndefined();

    unmount();
  });

  it('resolving: the empty state renders neither the sentence nor an action', async () => {
    permissionState.permission = 'resolving';
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('profiles.organizationRoleRequired')
    );

    unmount();
  });

  it('happy: rows show the name, and the source only when the list mixes sources', async () => {
    h.query.data = testSkills([
      testSkill(),
      testSkill({ id: 'skill-2', name: 'web-search', sourceType: 'marketplace' }),
    ]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('code-review');
    expect(texts).toContain('Custom');

    const toggle = findOne(renderer.root, 'Switch');
    expect(toggle.props.accessibilityLabel).toBe('code-review');
    expect(toggle.props.value).toBe(true);
    // The visible name is painted only, so the switch is the row's single stop
    // that speaks it.
    expect(lineWith(renderer.root, 'code-review').props).toMatchObject({
      accessible: false,
      importantForAccessibility: 'no',
    });
    // The source is painted under the name and merged into the content press,
    // so it rides the control's spoken name instead of disappearing.
    expect(
      findAll(renderer.root, 'Pressable').map(node => node.props.accessibilityLabel)
    ).toContain(`Edit skill code-review, ${i18n.t('profiles.skillSourceCustom')}`);
    act(() => {
      (toggle.props as { onValueChange: (v: boolean) => void }).onValueChange(false);
    });
    expect(h.mutations.setSkillEnabled.mutate.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      skillId: 'skill-1',
      enabled: false,
    });

    unmount();
  });

  it('leaves the source out when every row has the same one', async () => {
    h.query.data = testSkills([testSkill(), testSkill({ id: 'skill-2', name: 'web-search' })]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('code-review');
    expect(texts).not.toContain('Custom');
    // Nothing else is painted under the name, so the press is named by the
    // action alone, with no separator trailing it.
    expect(
      findAll(renderer.root, 'Pressable').map(node => node.props.accessibilityLabel)
    ).toContain('Edit skill code-review');

    unmount();
  });

  it('hides the edit control for skills.sh references but keeps the toggle and delete', async () => {
    h.query.data = testSkills([
      testSkill({ sourceType: 'skills-sh', rawMarkdown: '' }),
      testSkill({ id: 'skill-2', name: 'web-search' }),
    ]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const pressableLabels = findAll(renderer.root, 'Pressable').map(
      node => node.props.accessibilityLabel
    );
    expect(pressableLabels).not.toContain('Edit skill code-review');
    expect(pressableLabels).toContain('Delete skill code-review');
    expect(findOne(renderer.root, 'Switch').props.accessibilityLabel).toBe('code-review');
    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('skills.sh');
    expect(texts).not.toContain('skills-sh');

    unmount();
  });

  it('happy: the edit control opens the sheet seeded with the skill', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Edit skill code-review');

    expect(findField(renderer.root, 'Skill name').props.defaultValue).toBe('code-review');
    expect(findField(renderer.root, 'Skill content').props.defaultValue).toBe('Body');

    unmount();
  });

  it('clears the stored description when frontmatter description is removed', async () => {
    h.query.data = testSkills([
      testSkill({
        rawMarkdown: '---\nname: code-review\ndescription: Old description\n---\nBody',
      }),
    ]);
    h.query.isPending = false;
    h.mutations.updateSkill.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Edit skill code-review');
    changeText(renderer.root, 'Skill content', '---\nname: code-review\n---\nBody');
    pressSheetDone(renderer.root);
    await waitFor(() => h.mutations.updateSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.updateSkill.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
      skillId: 'skill-1',
      description: null,
    });
    unmount();
  });

  it('happy: a valid add saves through createCustomSkill and closes the sheet', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    h.mutations.createCustomSkill.mutateAsync.mockResolvedValue({ id: 'skill-2' });

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'my-skill');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    await waitFor(() => h.mutations.createCustomSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.createCustomSkill.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      name: 'my-skill',
      rawMarkdown: 'Body',
    });
    await waitFor(() => findAll(renderer.root, 'SheetHeader').length === 0);

    unmount();
  });

  it('happy: frontmatter in the content prefills the name field', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(
      renderer.root,
      'Skill content',
      ['---', 'name: pasted-skill', '---', 'Body'].join('\n')
    );

    expect(findField(renderer.root, 'Skill name').props.defaultValue).toBe('pasted-skill');

    unmount();
  });

  it('non-retryable: an empty name is refused and nothing persists', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    pressSheetDone(renderer.root);

    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Skill name').props.error).toBe('Enter a skill name');
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('non-retryable: a name over the server length bound is refused under the field', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'a'.repeat(120));
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Skill name').props.error).toBe(
      i18n.t('profiles.skillNameTooLong', { max: SKILL_NAME_MAX_LENGTH })
    );
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('happy: a name at the length bound saves', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    h.mutations.createCustomSkill.mutateAsync.mockResolvedValue({ id: 'skill-2' });

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'a'.repeat(SKILL_NAME_MAX_LENGTH));
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    await waitFor(() => h.mutations.createCustomSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.createCustomSkill.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
      name: 'a'.repeat(SKILL_NAME_MAX_LENGTH),
    });

    unmount();
  });

  it('names the skill cap above a disabled add', async () => {
    h.query.data = testSkills(
      Array.from({ length: MAX_PROFILE_SKILLS }, (_, index) =>
        testSkill({ id: `skill-${index}`, name: `skill-${index}` })
      )
    );
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const limitCopy = i18n.t('profiles.skillLimitReached', { max: MAX_PROFILE_SKILLS });

    // The list names the cap above the add control, before any authoring.
    expect(String(lineWith(renderer.root, limitCopy).props.className)).toContain('text-warn');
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

    // At the cap the add control is disabled, so the sheet cannot open from it.
    expect(footer[addIndex]?.props.disabled).toBe(true);

    unmount();

    // One row below the cap the same control is offered and says nothing.
    h.query.data = testSkills(
      Array.from({ length: MAX_PROFILE_SKILLS - 1 }, (_, index) =>
        testSkill({ id: `skill-${index}`, name: `skill-${index}` })
      )
    );
    const belowCap = await mountScreen();
    expect(findOne(belowCap.renderer.root, 'Button').props.disabled).toBe(false);
    expect(findAll(belowCap.renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      limitCopy
    );

    belowCap.unmount();
  });

  it('names the cap when the server refuses a create the list did not predict', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    h.mutations.createCustomSkill.mutateAsync.mockRejectedValue(
      Object.assign(new Error(`Profiles are limited to ${MAX_PROFILE_SKILLS} skills`), {
        data: { code: 'PRECONDITION_FAILED' },
      })
    );

    const { renderer, unmount } = await mountScreen();
    pressAddButton(renderer.root);
    changeText(renderer.root, 'Skill name', 'one-more');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    await waitFor(() => h.mutations.createCustomSkill.mutateAsync.mock.calls.length > 0);
    await waitFor(() =>
      findAll(renderer.root, 'Text').some(
        node =>
          node.props.children === i18n.t('profiles.skillLimitReached', { max: MAX_PROFILE_SKILLS })
      )
    );
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('shows any other refused save as one line inside the open sheet', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    h.mutations.createCustomSkill.mutateAsync.mockRejectedValue(new Error('Internal server error'));

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'my-skill');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    await waitFor(() =>
      findAll(renderer.root, 'Text').some(
        node => node.props.children === i18n.t('profiles.skillSaveFailed')
      )
    );
    expect(
      String(lineWith(renderer.root, i18n.t('profiles.skillSaveFailed')).props.className)
    ).toContain('text-destructive');
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('keeps the generic line for a refused update, which the cap cannot explain', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    h.mutations.updateSkill.mutateAsync.mockRejectedValue(
      Object.assign(
        new Error('Skills.sh references cannot be modified; delete and re-add the skill instead'),
        { data: { code: 'PRECONDITION_FAILED' } }
      )
    );

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Edit skill code-review');
    changeText(renderer.root, 'Skill content', '---\nname: code-review\n---\nNew body');
    pressSheetDone(renderer.root);

    await waitFor(() =>
      findAll(renderer.root, 'Text').some(
        node => node.props.children === i18n.t('profiles.skillSaveFailed')
      )
    );
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('profiles.skillLimitReached', { max: MAX_PROFILE_SKILLS })
    );

    unmount();
  });

  it('drops a refused-save message when the next form is opened', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    h.mutations.createCustomSkill.mutateAsync.mockRejectedValueOnce(new Error('refused'));

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'first-skill');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);
    await waitFor(() =>
      findAll(renderer.root, 'Text').some(
        node => node.props.children === i18n.t('profiles.skillSaveFailed')
      )
    );

    // The message describes the attempt that failed; a form opened afterwards
    // is a new attempt and must not open under the old refusal.
    pressSheetCancel(renderer.root);
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });
    pressEmptyAction(renderer);

    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('profiles.skillSaveFailed')
    );
    unmount();
  });

  it('drops a save that settles after its sheet was replaced', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    const pendingSave = Promise.withResolvers<unknown>();
    h.mutations.createCustomSkill.mutateAsync.mockImplementation(() => pendingSave.promise);

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'slow-skill');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);
    expect(h.mutations.createCustomSkill.mutateAsync).toHaveBeenCalledTimes(1);

    // The save is still in flight, so the guard closes without asking: the
    // request already left and there is nothing unsaved to discard.
    pressSheetCancel(renderer.root);
    expect(h.confirm).not.toHaveBeenCalled();
    pressEmptyAction(renderer);

    await act(async () => {
      pendingSave.reject(new Error('late failure'));
      await Promise.resolve();
    });

    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('profiles.skillSaveFailed')
    );
    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('does not close the form opened after a save whose own form was replaced', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;
    const pendingSave = Promise.withResolvers<{ id: string }>();
    h.mutations.createCustomSkill.mutateAsync.mockImplementation(() => pendingSave.promise);

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeText(renderer.root, 'Skill name', 'slow-skill');
    changeText(renderer.root, 'Skill content', 'Body');
    pressSheetDone(renderer.root);

    // The save is still in flight, so the guard closes without asking.
    pressSheetCancel(renderer.root);
    expect(h.confirm).not.toHaveBeenCalled();
    pressEmptyAction(renderer);

    await act(async () => {
      pendingSave.resolve({ id: 'skill-2' });
      await Promise.resolve();
    });

    expect(findOne(renderer.root, 'SheetHeader')).toBeTruthy();

    unmount();
  });

  it('names the delete action when a delete fails without a message', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.deleteSkill.mutateAsync.mockRejectedValue(error);

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete skill code-review');
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });

    await waitFor(() => h.error.mock.calls.length > 0);
    expect(h.error).toHaveBeenCalledWith(i18n.t('profiles.skillDeleteFailed'));

    unmount();
  });

  it('names the toggle action when enabling a skill fails without a message', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.setSkillEnabled.mutate.mockImplementation(
      (_variables: unknown, options?: { onError?: (failure: Error) => void }) => {
        options?.onError?.(error);
      }
    );

    const { renderer, unmount } = await mountScreen();
    const toggle = findOne(renderer.root, 'Switch');
    act(() => {
      (toggle.props as { onValueChange: (value: boolean) => void }).onValueChange(false);
    });

    expect(h.error).toHaveBeenCalledWith(i18n.t('profiles.skillToggleFailed'));

    unmount();
  });

  it('happy: confirming delete calls deleteSkill', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    h.mutations.deleteSkill.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete skill code-review');
    await act(async () => {
      confirmRequest(h.confirm as TestConfirmMock);
      await Promise.resolve();
    });

    await waitFor(() => h.mutations.deleteSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.deleteSkill.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      skillId: 'skill-1',
    });

    unmount();
  });

  it('keeps the rows while a refetch is in flight', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;

    const { renderer, queryClient, unmount } = await mountScreen();

    h.query.isRefetching = true;
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(findOne(renderer.root, 'Switch').props.accessibilityLabel).toBe('code-review');

    unmount();
  });
  it('reopens the add sheet with its typed fields after a remount', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const first = await mountScreen();
    pressEmptyAction(first.renderer);
    changeText(first.renderer.root, 'Skill name', 'portal-skill');
    changeText(first.renderer.root, 'Skill content', 'Use the portal carefully.');
    first.unmount();

    const second = await mountScreen();
    expect(findOne(second.renderer.root, 'SheetHeader')).toBeTruthy();
    expect(findField(second.renderer.root, 'Skill name').props.defaultValue).toBe('portal-skill');
    expect(findField(second.renderer.root, 'Skill content').props.defaultValue).toBe(
      'Use the portal carefully.'
    );
    second.unmount();
  });

  it('drops the row presses of the burst that saved the sheet', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    h.mutations.updateSkill.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Edit skill code-review');
    pressSheetDone(renderer.root);
    await waitFor(() => findAll(renderer.root, 'SheetHeader').length === 0);

    // The second tap of the double tap lands on the row the sheet covered.
    pressPressable(renderer.root, 'Delete skill code-review');
    pressPressable(renderer.root, 'Edit skill code-review');
    // The test renderer exposes host props untyped; the screen passes this handler.
    const toggleProps = findOne(renderer.root, 'Switch').props as ToggleProps;
    act(() => {
      toggleProps.onValueChange(false);
    });

    expect(h.confirm).not.toHaveBeenCalled();
    expect(findAll(renderer.root, 'SheetHeader')).toHaveLength(0);
    expect(h.mutations.setSkillEnabled.mutate).not.toHaveBeenCalled();

    unmount();
  });

  it('accepts the same row presses once the guard window has passed', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;
    h.mutations.updateSkill.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Edit skill code-review');
    pressSheetDone(renderer.root);
    await waitFor(() => findAll(renderer.root, 'SheetHeader').length === 0);

    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    try {
      pressPressable(renderer.root, 'Delete skill code-review');
    } finally {
      now.mockRestore();
    }

    expect(h.confirm).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('hides a stored add sheet from a member and names the required role', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const first = await mountScreen();
    pressEmptyAction(first.renderer);
    changeText(first.renderer.root, 'Skill name', 'portal-skill');
    changeText(first.renderer.root, 'Skill content', 'Use the portal carefully.');
    first.unmount();

    permissionState.permission = 'read-only';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'SheetHeader')).toHaveLength(0);
    expect(findAll(second.renderer.root, 'FormField')).toHaveLength(0);
    expect(findAll(second.renderer.root, 'StateAction')).toHaveLength(0);
    expect(
      findAll(second.renderer.root, 'Text').filter(node => node.props.children === ROLE_SENTENCE)
    ).toHaveLength(1);
    second.unmount();
  });

  it('does not reopen the stored sheet once the denied read dropped it', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const first = await mountScreen();
    pressEmptyAction(first.renderer);
    changeText(first.renderer.root, 'Skill name', 'portal-skill');
    first.unmount();

    permissionState.permission = 'read-only';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'SheetHeader')).toHaveLength(0);

    permissionState.permission = 'allowed';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findAll(second.renderer.root, 'SheetHeader')).toHaveLength(0);
    second.unmount();
  });

  it('keeps the stored sheet while the role resolves and reopens it on its text', async () => {
    h.query.data = testSkills();
    h.query.isPending = false;

    const first = await mountScreen();
    pressEmptyAction(first.renderer);
    changeText(first.renderer.root, 'Skill name', 'portal-skill');
    changeText(first.renderer.root, 'Skill content', 'Use the portal carefully.');
    first.unmount();

    permissionState.permission = 'resolving';
    const second = await mountScreen();
    expect(findAll(second.renderer.root, 'SheetHeader')).toHaveLength(0);

    permissionState.permission = 'allowed';
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findOne(second.renderer.root, 'SheetHeader')).toBeTruthy();
    expect(findField(second.renderer.root, 'Skill name').props.defaultValue).toBe('portal-skill');
    expect(findField(second.renderer.root, 'Skill content').props.defaultValue).toBe(
      'Use the portal carefully.'
    );
    second.unmount();
  });

  it('closes the open sheet when the role drops and keeps it closed on return', async () => {
    h.query.data = testSkills([testSkill()]);
    h.query.isPending = false;

    const { renderer, queryClient, unmount } = await mountScreen();
    pressAddButton(renderer.root);
    changeText(renderer.root, 'Skill name', 'portal-skill');

    permissionState.permission = 'read-only';
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findAll(renderer.root, 'SheetHeader')).toHaveLength(0);

    permissionState.permission = 'allowed';
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findAll(renderer.root, 'SheetHeader')).toHaveLength(0);
    unmount();
  });
});

describe('ProfileSkillsScreen zip import', () => {
  const zipMarkdown = ['---', 'name: my-skill', 'description: From zip', '---', 'Body'].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    permissionState.permission = 'allowed';
    h.connectivity = 'online';
    h.query.data = testSkills();
    h.query.error = undefined;
    h.query.isError = false;
    h.query.isPending = false;
    h.query.isRefetching = false;
    for (const mutation of Object.values(h.mutations)) {
      Object.assign(mutation, { isPending: false });
    }
    const bytes = skillZip({ 'SKILL.md': zipMarkdown });
    h.picker.bytes = bytes;
    h.picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/my-skill.zip',
          name: 'My Skill.zip',
          size: bytes.byteLength,
        },
      ],
    });
    h.picker.readBytes.mockImplementation(() => Promise.resolve(h.picker.bytes));
    h.mutations.createCustomSkill.mutateAsync.mockResolvedValue({ id: 'skill-2' });
  });

  it('imports a zip with companions, derives a unique name, and deletes the cached file', async () => {
    h.query.data = testSkills([testSkill({ id: 'skill-1', name: 'my-skill' })]);
    const bytes = skillZip({
      'SKILL.md': zipMarkdown,
      'references/guide.md': 'Guide body',
    });
    h.picker.bytes = bytes;
    h.picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/my-skill.zip',
          name: 'My Skill.zip',
          size: bytes.byteLength,
        },
      ],
    });

    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    await waitFor(() => h.mutations.createCustomSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.createCustomSkill.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      name: 'my-skill-2',
      description: 'From zip',
      rawMarkdown: zipMarkdown,
      files: { 'references/guide.md': 'Guide body' },
    });
    await waitFor(() => h.success.mock.calls.length > 0);
    expect(h.success).toHaveBeenCalledWith(i18n.t('profiles.skillImportSuccess'));
    expect(h.picker.readBytes).toHaveBeenCalledWith(MAX_SKILL_ZIP_BYTES + 1);
    expect(h.picker.close).toHaveBeenCalled();
    expect(h.picker.deleteFile).toHaveBeenCalledWith('file:///cache/my-skill.zip');

    unmount();
  });

  it('omits files when the imported bundle has no companion files', async () => {
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    await waitFor(() => h.mutations.createCustomSkill.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.createCustomSkill.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      name: 'my-skill',
      description: 'From zip',
      rawMarkdown: zipMarkdown,
    });
    await waitFor(() => h.success.mock.calls.length > 0);

    unmount();
  });

  it('settles a cancelled pick to idle without error or mutation', async () => {
    h.picker.getDocumentAsync.mockResolvedValue({ canceled: true, assets: null });
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    await waitFor(() => h.picker.getDocumentAsync.mock.calls.length > 0);
    await waitFor(() => importButtonBusy(renderer.root) === false);
    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(h.picker.readBytes).not.toHaveBeenCalled();
    expect(h.picker.deleteFile).not.toHaveBeenCalled();
    expect(
      findAll(renderer.root, 'Text').some(
        node => node.props.children === i18n.t('profiles.skillImportErrors.invalidArchive')
      )
    ).toBe(false);

    unmount();
  });

  it('shows the matching inline error for a non-zip pick and deletes the cached file', async () => {
    h.picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/notes.txt', name: 'notes.txt', size: 10 }],
    });
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    const copy = i18n.t('profiles.skillImportErrors.notZip');
    await waitFor(() => findAll(renderer.root, 'Text').some(node => node.props.children === copy));
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(copy);
    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(h.picker.readBytes).not.toHaveBeenCalled();
    expect(h.picker.deleteFile).toHaveBeenCalledWith('file:///cache/notes.txt');

    unmount();
  });

  it('names a missing SKILL.md with its specific copy', async () => {
    const bytes = skillZip({ 'README.md': 'No skill here' });
    h.picker.bytes = bytes;
    h.picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/missing.zip', name: 'missing.zip', size: bytes.byteLength }],
    });
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    const copy = i18n.t('profiles.skillImportErrors.missingSkillMd');
    await waitFor(() => findAll(renderer.root, 'Text').some(node => node.props.children === copy));
    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(h.picker.deleteFile).toHaveBeenCalledWith('file:///cache/missing.zip');

    unmount();
  });

  it('shows an inline failure when the server refuses the import', async () => {
    h.mutations.createCustomSkill.mutateAsync.mockRejectedValue(new Error('refused'));
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });

    const copy = i18n.t('profiles.skillImportFailed');
    await waitFor(() => findAll(renderer.root, 'Text').some(node => node.props.children === copy));
    expect(h.picker.deleteFile).toHaveBeenCalledWith('file:///cache/my-skill.zip');

    unmount();
  });

  it('disables the import control at the skill cap', async () => {
    h.query.data = testSkills(
      Array.from({ length: MAX_PROFILE_SKILLS }, (_, index) =>
        testSkill({ id: `skill-${index}`, name: `skill-${index}` })
      )
    );
    const { renderer, unmount } = await mountScreen();
    const buttons = findAll(renderer.root, 'Button');
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    expect(buttons.every(button => button.props.disabled === true)).toBe(true);

    unmount();
  });

  it('shows the add action and import control below it when the list is empty and allowed', async () => {
    const { renderer, unmount } = await mountScreen();
    expect(findAll(renderer.root, 'StateAction')).toHaveLength(1);
    expect(findAll(renderer.root, 'Button')).toHaveLength(1);
    expect(findAll(renderer.root, 'Archive')).toHaveLength(1);

    unmount();
  });

  it('renders exactly one role sentence and no buttons when read-only', async () => {
    permissionState.permission = 'read-only';
    h.query.data = testSkills([testSkill()]);
    const { renderer, unmount } = await mountScreen();
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Archive')).toHaveLength(0);
    expect(
      findAll(renderer.root, 'Text').filter(node => node.props.children === ROLE_SENTENCE)
    ).toHaveLength(1);

    unmount();
  });

  it('admits only one import at a time while the picker is open', async () => {
    const pending = Promise.withResolvers<{
      canceled: boolean;
      assets: null;
    }>();
    h.picker.getDocumentAsync.mockImplementation(() => pending.promise);
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });
    expect(h.picker.getDocumentAsync).toHaveBeenCalledTimes(1);
    const busyButton = findAll(renderer.root, 'Button').at(-1);
    if (!busyButton) {
      throw new Error('Expected the import button to be rendered');
    }
    const busyProps = busyButton.props as {
      accessibilityState?: { busy?: boolean };
      onPress: () => void;
    };
    expect(busyProps.accessibilityState?.busy).toBe(true);
    expect(
      findAll(renderer.root, 'Text').some(node => node.props.children === i18n.t('common.loading'))
    ).toBe(true);
    act(() => {
      busyProps.onPress();
    });
    expect(h.picker.getDocumentAsync).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({ canceled: true, assets: null });
      await Promise.resolve();
    });
    await waitFor(() => importButtonBusy(renderer.root) === false);

    unmount();
  });

  it('isolates the .zip token in the Arabic import error copy', async () => {
    h.picker.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/notes.txt', name: 'notes.txt', size: 10 }],
    });
    await i18n.changeLanguage('ar');
    try {
      const { renderer, unmount } = await mountScreen();
      await act(async () => {
        pressImportButton(renderer.root);
        await Promise.resolve();
      });

      const copy = i18n
        .t('profiles.skillImportErrors.notZip')
        .replaceAll('.zip', '\u2066.zip\u2069');
      await waitFor(() =>
        findAll(renderer.root, 'Text').some(node => node.props.children === copy)
      );
      expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(copy);

      unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('drops an import after the auth epoch changes and still deletes the cached file', async () => {
    const pending = Promise.withResolvers<{
      canceled: boolean;
      assets: { uri: string; name: string; size: number }[];
    }>();
    h.picker.getDocumentAsync.mockImplementation(() => pending.promise);
    const { renderer, unmount } = await mountScreen();
    await act(async () => {
      pressImportButton(renderer.root);
      await Promise.resolve();
    });
    bumpAuthEpoch();
    await act(async () => {
      pending.resolve({
        canceled: false,
        assets: [{ uri: 'file:///cache/old.zip', name: 'old.zip', size: h.picker.bytes.length }],
      });
      await Promise.resolve();
    });
    await waitFor(() => h.picker.deleteFile.mock.calls.length > 0);

    expect(h.mutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
    expect(h.picker.deleteFile).toHaveBeenCalledWith('file:///cache/old.zip');
    await waitFor(() => importButtonBusy(renderer.root) === false);

    unmount();
  });
});

/** The name the fixture row holds; the dialog must isolate exactly this run. */
const SKILL_NAME = 'code-review';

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

describe('ProfileSkillsScreen delete confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    permissionState.permission = 'allowed';
    h.connectivity = 'online';
    h.query.data = testSkills([testSkill({ name: SKILL_NAME })]);
    h.query.error = undefined;
    h.query.isError = false;
    h.query.isPending = false;
    h.query.isRefetching = false;
    for (const mutation of Object.values(h.mutations)) {
      Object.assign(mutation, { isPending: false });
    }
  });

  // The dialog used to read "Delete" as both its title and its confirm label,
  // with the bare name as the message, so the reader was never told what
  // removing the skill would do.
  it('asks for consent with the skill name in the title and states the consequence', async () => {
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete skill ${SKILL_NAME}`);
    const request = deleteRequest();

    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(request).toMatchObject({
      title: i18n.t('profiles.skillDeleteTitle', { name: isolateLtrBidiText(SKILL_NAME) }),
      message: i18n.t('profiles.skillDeleteMessage'),
      confirmLabel: i18n.t('profiles.skillDeleteConfirm'),
    });
    expect(request.confirmLabel).not.toBe(i18n.t('common.delete'));
    expect(request.title).not.toBe(request.message);
    expect(request.title).not.toBe(SKILL_NAME);
    expect(request.message).not.toBe(SKILL_NAME);

    unmount();
  });

  // A skill name is compared character by character, so a right-to-left
  // sentence must not reorder it: one explicit left-to-right run, no more.
  it('keeps the skill name in exactly one left-to-right isolate pair', async () => {
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete skill ${SKILL_NAME}`);
    const { title } = deleteRequest();

    expect(title).toContain(`\u2066${SKILL_NAME}\u2069`);
    expect(title.split('\u2066')).toHaveLength(2);
    expect(title.split('\u2069')).toHaveLength(2);

    unmount();
  });

  it('deletes nothing until the reader confirms, then deletes that skill', async () => {
    h.mutations.deleteSkill.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, unmount } = await mountScreen();

    pressPressable(renderer.root, `Delete skill ${SKILL_NAME}`);
    const request = deleteRequest();

    expect(h.mutations.deleteSkill.mutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      request.onConfirm();
      await Promise.resolve();
    });

    expect(h.mutations.deleteSkill.mutateAsync).toHaveBeenCalledTimes(1);
    expect(h.mutations.deleteSkill.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      skillId: 'skill-1',
    });

    unmount();
  });
});
