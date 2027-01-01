/* eslint-disable max-lines -- one cohesive mounted suite: rendering states, reorder and delete labels, and the save/reconcile paths share the screen's mock harness */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  changeRowText,
  commitRow,
  findAll,
  findFields,
  findOne,
  mountScreen,
  pressableDisabled,
  pressButton,
  pressMove,
  pressPressable,
  rerenderScreen,
  testCommands,
  type TestCommands,
} from '@/components/profiles/profile-commands-screen.test-helpers';
import { MAX_SETUP_COMMANDS } from '@/components/profiles/profile-commands-model';
import { i18n } from '@/i18n';
import { act, type ReactTestInstance } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';
import { resetFormDraftsForTests } from '@/lib/form-draft';
import { COMPACT_CONTROL_BOX_CLASS, COMPACT_CONTROL_HIT_SLOP } from '@/lib/a11y/tap-target';

/** The props the mocked `QueryError` host element carries; the renderer keeps them untyped. */
type RenderedQueryError = {
  variant?: string;
  title?: string;
  message?: string;
  placement?: string;
  onRetry?: () => void;
};

const h = vi.hoisted(() => ({
  error: vi.fn(),
  connectivity: 'online' as string,
  fieldRenders: new Map<string, number>(),
  query: {
    data: undefined as TestCommands | undefined,
    dataUpdatedAt: 0 as number | undefined,
    error: undefined as unknown,
    isError: false,
    isPending: true,
    isRefetching: false,
    refetch: vi.fn(),
  },
  mutations: {
    setCommands: { mutateAsync: vi.fn() },
  },
  back: vi.fn(),
}));

const permissionState = vi.hoisted(() => ({
  permission: 'allowed' as 'resolving' | 'allowed' | 'read-only',
}));

vi.mock('@/lib/hooks/use-can-manage-profiles', () => ({
  useOrganizationProfilePermission: () => permissionState.permission,
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileCommands: () => h.query,
  useAgentProfileMetadataList: () => ({
    profiles: [{ id: 'profile-1', name: 'Team profile' }],
    isLoading: false,
  }),
  useAgentProfileMutations: () => h.mutations,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: h.back, canGoBack: () => true }),
  usePreventRemove: () => undefined,
}));
vi.mock('sonner-native', () => ({ toast: { error: h.error } }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => h.connectivity,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000', destructive: '#FF0000' }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', async () => {
  // vi.mock factories are hoisted above the module's imports, so the React
  // helpers must be loaded inside the factory.
  const { createElement } = await import('react');
  return {
    StateAction: 'StateAction',
    // The real state renders its `action` below the title, so the manage slot's
    // sentence or the manager's CTA reaches the tree the way the screen hands it over.
    EmptyState: (props: { action?: unknown }) =>
      createElement('EmptyState', props, props.action as never),
  };
});
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', async () => {
  const { createElement, useRef } = await import('react');
  return {
    FormField: (props: {
      label?: string;
      defaultValue?: string;
      onChangeText?: (value: string) => void;
    }) => {
      const label = props.label ?? '';
      h.fieldRenders.set(label, (h.fieldRenders.get(label) ?? 0) + 1);
      // Native uncontrolled text only accepts defaultValue when mounted.
      const nativeText = useRef(props.defaultValue);
      // A stable identity per mounted field instance; a remount gets a new one.
      const fieldInstance = useRef<object>({});
      return createElement('FormField', {
        ...props,
        fieldInstance: fieldInstance.current,
        nativeText: nativeText.current,
        onChangeText: (value: string) => {
          nativeText.current = value;
          props.onChangeText?.(value);
        },
      });
    },
  };
});
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Terminal: 'Terminal',
  Trash2: 'Trash2',
  Plus: 'Plus',
}));

/** The role sentence a member reads in the action's place. */
const ROLE_SENTENCE = 'Only organization owners and admins can change organization profiles.';

/** Press the add CTA the empty state renders through its `action` prop. */
function pressEmptyAction(renderer: Awaited<ReturnType<typeof mountScreen>>['renderer']): void {
  const action = findAll(findOne(renderer.root, 'EmptyState'), 'StateAction')[0];
  if (!action) {
    throw new Error('the empty state rendered no add CTA');
  }
  act(() => {
    (action.props as { onPress: () => void }).onPress();
  });
}

describe('ProfileCommandsScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.fieldRenders.clear();
    resetFormDraftsForTests();
    permissionState.permission = 'allowed';
    h.connectivity = 'online';
    Object.assign(h.query, {
      data: undefined,
      dataUpdatedAt: 0,
      error: undefined,
      isError: false,
      isPending: true,
      isRefetching: false,
    });
  });

  it('loading: renders skeletons and no rows', async () => {
    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findFields(renderer.root)).toHaveLength(0);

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
    // The variant's own description would repeat the title, so the screen adds
    // the line that names who can grant access.
    expect(queryError.message).toBe('Ask an organization owner or admin to grant you access.');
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

    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.variant).toBe('server');
    expect(queryError.title).toBe("Couldn't load profiles");
    // The server variant's own description already says what to do, so the
    // screen adds no second sentence.
    expect(queryError.message).toBeUndefined();
    expect(typeof queryError.onRetry).toBe('function');
    act(() => {
      queryError.onRetry?.();
    });
    expect(h.query.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('empty: shows commandsEmpty and the add CTA opens an empty row', async () => {
    h.query.data = testCommands();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No setup commands yet');
    pressEmptyAction(renderer);
    expect(findFields(renderer.root)[0]?.props.placeholder).toBe('e.g. pnpm install');

    unmount();
  });

  it('resolving: offers neither the add CTA nor the role sentence before the role is known', async () => {
    permissionState.permission = 'resolving';
    h.query.data = testCommands();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'EmptyState').props.title).toBe('No setup commands yet');
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      ROLE_SENTENCE
    );

    unmount();
  });

  it('happy: a committed row persists the whole list', async () => {
    h.query.data = testCommands();
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeRowText(renderer.root, 0, 'pnpm install');
    commitRow(renderer.root, 0);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      commands: ['pnpm install'],
    });

    unmount();
  });

  it('edits a command as a multi-line script and stores its line breaks unchanged', async () => {
    h.query.data = testCommands();
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const script = [
      'if [ -f pnpm-lock.yaml ]; then',
      '  pnpm install --frozen-lockfile',
      'fi',
    ].join('\n');

    const { renderer, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeRowText(renderer.root, 0, script);

    // The row's field holds a script: it keeps the line breaks, and the
    // keyboard's return key only inserts a newline, so no return saves it.
    const field = findFields(renderer.root)[0];
    expect(field?.props.multiline).toBe(true);
    expect(field?.props.onSubmitEditing).toBeUndefined();
    expect(field?.props.nativeText).toBe(script);

    commitRow(renderer.root, 0);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      commands: [script],
    });

    unmount();
  });

  it('happy: moving a row persists the reordered list', async () => {
    h.query.data = testCommands(['a', 'b']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressMove(renderer.root, 'down', 1);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      commands: ['b', 'a'],
    });

    unmount();
  });

  it('re-renders only the edited command row on each keystroke', async () => {
    h.query.data = testCommands(['alpha', 'beta', 'gamma']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const before = new Map(h.fieldRenders);

    changeRowText(renderer.root, 1, 'beta edited');

    expect(h.fieldRenders.get('Command 1')).toBe(before.get('Command 1'));
    expect(h.fieldRenders.get('Command 3')).toBe(before.get('Command 3'));
    expect(h.fieldRenders.get('Command 2')).toBeGreaterThan(before.get('Command 2') ?? 0);

    unmount();
  });

  it('add mounts only the appended row while untouched rows keep their instances', async () => {
    h.query.data = testCommands(['alpha', 'beta']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const before = findFields(renderer.root);
    const untouched = before.map(field => field.props.fieldInstance);
    const rowOneRenders = h.fieldRenders.get('Command 1');
    const rowTwoRenders = h.fieldRenders.get('Command 2');

    pressButton(renderer.root);

    const after = findFields(renderer.root);
    expect(after).toHaveLength(3);
    expect(after[0]?.props.fieldInstance).toBe(untouched[0]);
    expect(after[1]?.props.fieldInstance).toBe(untouched[1]);
    expect(after[2]?.props.fieldInstance).not.toBe(untouched[0]);
    expect(after[2]?.props.fieldInstance).not.toBe(untouched[1]);
    expect(after.map(field => field.props.nativeText)).toEqual(['alpha', 'beta', '']);
    // The added row changes the row count prop, so surviving rows reconcile,
    // but they never remount (their field instances above stay identical).
    expect(h.fieldRenders.get('Command 1')).toBeGreaterThan(rowOneRenders ?? 0);
    expect(h.fieldRenders.get('Command 2')).toBeGreaterThan(rowTwoRenders ?? 0);

    unmount();
  });

  it('move carries each row instance and its native text to the new position', async () => {
    h.query.data = testCommands(['alpha', 'beta', 'gamma']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const before = findFields(renderer.root);
    const first = before[0]?.props.fieldInstance;
    const second = before[1]?.props.fieldInstance;
    const third = before[2]?.props.fieldInstance;
    const rowOneRenders = h.fieldRenders.get('Command 1');

    pressMove(renderer.root, 'down', 2);

    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual([
      'alpha',
      'gamma',
      'beta',
    ]);
    const after = findFields(renderer.root);
    expect(after[0]?.props.fieldInstance).toBe(first);
    expect(after[1]?.props.fieldInstance).toBe(third);
    expect(after[2]?.props.fieldInstance).toBe(second);
    expect(h.fieldRenders.get('Command 1')).toBe(rowOneRenders);

    unmount();
  });

  it('remove keeps each surviving row instance and native text aligned with its command', async () => {
    h.query.data = testCommands(['alpha', 'beta', 'gamma']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const before = findFields(renderer.root);
    const second = before[1]?.props.fieldInstance;
    const third = before[2]?.props.fieldInstance;

    pressPressable(renderer.root, 'Delete command 1', 0);

    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual([
      'beta',
      'gamma',
    ]);
    const after = findFields(renderer.root);
    expect(after[0]?.props.fieldInstance).toBe(second);
    expect(after[1]?.props.fieldInstance).toBe(third);

    const rowTwoRenders = h.fieldRenders.get('Command 2');
    pressPressable(renderer.root, 'Delete command 2', 0);
    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual(['beta']);
    expect(findFields(renderer.root)[0]?.props.fieldInstance).toBe(second);
    // The removed row leaves the tree instead of reconciling in place.
    expect(h.fieldRenders.get('Command 2')).toBe(rowTwoRenders);

    unmount();
  });

  it('duplicate command text keeps distinct row identities through removal', async () => {
    h.query.data = testCommands(['same', 'same']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const before = findFields(renderer.root);
    expect(before[0]?.props.fieldInstance).not.toBe(before[1]?.props.fieldInstance);
    const second = before[1]?.props.fieldInstance;

    pressPressable(renderer.root, 'Delete command 1', 0);

    const after = findFields(renderer.root);
    expect(after).toHaveLength(1);
    expect(after[0]?.props.fieldInstance).toBe(second);
    expect(after[0]?.props.nativeText).toBe('same');

    unmount();
  });

  it('reseeds clean fields only when the refreshed server list changes', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    h.query.dataUpdatedAt = 1;

    const { renderer, queryClient, unmount } = await mountScreen();
    const initial = findFields(renderer.root)[0]?.props.fieldInstance;

    h.query.data = testCommands(['old']);
    h.query.dataUpdatedAt = 2;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.fieldInstance).toBe(initial);

    h.query.data = testCommands(['remote edit']);
    h.query.dataUpdatedAt = 3;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    const reseeded = findFields(renderer.root)[0];
    expect(reseeded?.props.fieldInstance).not.toBe(initial);
    expect(reseeded?.props.nativeText).toBe('remote edit');

    unmount();
  });

  it('counts the characters left near the bound and names the bound at it', async () => {
    h.query.data = testCommands(['pnpm install']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    const counterTexts = () =>
      findAll(renderer.root, 'Text').filter(
        node =>
          typeof node.props.children === 'string' &&
          node.props.children.endsWith('characters remaining')
      );
    const hintTexts = () =>
      findAll(renderer.root, 'Text')
        .map(node => node.props.children)
        .filter((child): child is string => typeof child === 'string');

    // An ordinary command is far from the server bound, so the row stays quiet.
    expect(counterTexts()).toEqual([]);

    // Near the bound the row counts the room left, in the same visible phrase
    // the chat composer and the new-session prompt show.
    changeRowText(renderer.root, 0, 'a'.repeat(470));
    expect(counterTexts().map(node => node.props.children)).toEqual(['30 characters remaining']);
    expect(counterTexts()[0]?.props.accessibilityLabel).toBeUndefined();
    expect(hintTexts()).not.toContain('The command is limited to 500 characters');

    // At the bound the sentence replaces the count: a zero count would restate it.
    changeRowText(renderer.root, 0, 'a'.repeat(500));
    expect(counterTexts()).toEqual([]);
    expect(hintTexts()).toContain('The command is limited to 500 characters');

    unmount();
  });

  it('names the bound for a saved command that already sits on it', async () => {
    h.query.data = testCommands(['a'.repeat(500)]);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Text').filter(node => node.props.children === 0)).toEqual([]);
    const hintTexts = findAll(renderer.root, 'Text')
      .map(node => node.props.children)
      .filter((child): child is string => typeof child === 'string');
    expect(hintTexts).toContain('The command is limited to 500 characters');

    unmount();
  });

  it('names each reorder control by its one-based position', async () => {
    h.query.data = testCommands(['a', 'b', 'c']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const labels = findAll(renderer.root, 'Pressable')
      .map(node => node.props.accessibilityLabel)
      .filter(
        (label): label is string => typeof label === 'string' && label.startsWith('Move command ')
      );
    expect(labels).toEqual([
      'Move command 1 up',
      'Move command 1 down',
      'Move command 2 up',
      'Move command 2 down',
      'Move command 3 up',
      'Move command 3 down',
    ]);

    unmount();
  });

  it('names each delete control by its one-based position', async () => {
    h.query.data = testCommands(['a', 'b', 'c']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const trash = findAll(renderer.root, 'Pressable').filter(
      node => typeof node.props.accessibilityLabel === 'string'
    );
    expect(
      trash
        .map(node => node.props.accessibilityLabel as string)
        .filter(label => label.startsWith('Delete'))
    ).toEqual(['Delete command 1', 'Delete command 2', 'Delete command 3']);
    // Each destructive control also carries the row's place in the list, like
    // the move controls beside it.
    expect(
      trash
        .filter(node => String(node.props.accessibilityLabel).startsWith('Delete'))
        .map(node => node.props.accessibilityHint)
    ).toEqual(['1 / 3', '2 / 3', '3 / 3']);

    unmount();
  });

  it('reaches the touch target from the item action line without covering the input', async () => {
    h.query.data = testCommands(['a', 'b', 'c']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    const labels = ['Move command 1 up', 'Move command 1 down', 'Delete command 1'];
    const controls = findAll(renderer.root, 'Pressable').filter(node =>
      labels.includes(String(node.props.accessibilityLabel))
    );
    // The first card's reorder and delete controls, in the order the labels
    // name them; the two cards below it keep their own.
    expect(controls.map(node => node.props.accessibilityLabel)).toEqual(labels);

    // Each control is the shared 32 dp compact box, and its 8 dp slop is what
    // reaches 48 dp. The box sits in the item's own action line — a host row
    // laid out after the field — and that line carries the padding its slop
    // needs, because React Native delivers a touch only inside the parent view
    // (#11345). The mounted suite renders no layout engine, so it holds the
    // contract at the tree's shape; the gate's frame dumps measure the rendered
    // numbers. The test renderer keeps the wrapper components in the tree, so
    // the walk climbs to the nearest host node.
    for (const control of controls) {
      expect(String(control.props.className)).toContain(COMPACT_CONTROL_BOX_CLASS);
      expect(control.props.hitSlop).toEqual(COMPACT_CONTROL_HIT_SLOP);
      let ancestor: ReactTestInstance | null = control.parent;
      while (ancestor !== null && typeof ancestor.type !== 'string') {
        ancestor = ancestor.parent;
      }
      expect(ancestor).not.toBeNull();
      expect(String(ancestor?.props.className)).toContain('justify-end gap-5');
      // The line's padding is the slop's room and its negative margin gives the
      // height straight back, so the reach fits without growing the item.
      const lineClasses = String(ancestor?.props.className).split(/\s+/);
      for (const token of ['-mx-4', 'px-4', '-my-2', 'py-2']) {
        expect(lineClasses).toContain(token);
      }
    }

    // The controls end their item, under the field, so the label row above
    // them stays one text line and the field keeps its own shared gap.
    const actionLines = findAll(renderer.root, 'View').filter(node =>
      String(node.props.className).includes('justify-end gap-5')
    );
    expect(actionLines).toHaveLength(3);
    const fields = findAll(renderer.root, 'FormField');
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      expect(field.props.gapClassName).toBeUndefined();
    }

    unmount();
  });

  it('names a blank draft row after the command slot it occupies', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root);

    // The draft row is the second slot in the list, so its controls name
    // command 2 and carry that place, exactly like the saved row above it.
    expect(findAll(renderer.root, 'Pressable').map(node => node.props.accessibilityLabel)).toEqual([
      'Move command 1 up',
      'Move command 1 down',
      'Delete command 1',
      'Move command 2 up',
      'Move command 2 down',
      'Delete command 2',
    ]);
    expect(
      findAll(renderer.root, 'Pressable')
        .filter(node => String(node.props.accessibilityLabel).startsWith('Delete'))
        .map(node => node.props.accessibilityHint)
    ).toEqual(['1 / 2', '2 / 2']);
    expect(findFields(renderer.root).map(node => node.props.label)).toEqual([
      'Command 1',
      'Command 2',
    ]);

    unmount();
  });

  it('edge: the move buttons are disabled at both ends', async () => {
    h.query.data = testCommands(['a', 'b', 'c']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(pressableDisabled(renderer.root, 'Move command 1 up')).toBe(true);
    expect(pressableDisabled(renderer.root, 'Move command 1 down')).toBe(false);
    expect(pressableDisabled(renderer.root, 'Move command 3 down')).toBe(true);
    expect(pressableDisabled(renderer.root, 'Move command 3 up')).toBe(false);

    unmount();
  });

  it('happy: deleting a row persists the remaining list', async () => {
    h.query.data = testCommands(['a', 'b']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressPressable(renderer.root, 'Delete command 1', 0);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      commands: ['b'],
    });

    unmount();
  });

  it('never persists the blank draft row add() opens', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    const addButton = findOne(renderer.root, 'Button');
    act(() => {
      (addButton.props as { onPress: () => void }).onPress();
    });
    pressPressable(renderer.root, 'Delete command 1', 0);

    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.setCommands.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      commands: [],
    });

    unmount();
  });

  it('retryable: a failure with no message toasts the fallback and keeps the edit', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.setCommands.mutateAsync.mockRejectedValue(error);

    const { renderer, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'pnpm install');
    commitRow(renderer.root, 0);

    await waitFor(() => h.error.mock.calls.length > 0);
    expect(h.error.mock.calls[0]?.[0]).toBe("Couldn't save setup commands");
    expect(findFields(renderer.root)[0]?.props.defaultValue).toBe('pnpm install');

    unmount();
  });

  it('preserves edits typed while the saved list refetches', async () => {
    h.query.data = testCommands(['a']);
    h.query.isPending = false;
    h.mutations.setCommands.mutateAsync.mockResolvedValue({ success: true });
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'saved');
    commitRow(renderer.root, 0);
    changeRowText(renderer.root, 0, 'new draft');
    h.query.data = testCommands(['saved']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('new draft');
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['new draft'],
    });
    unmount();
  });

  it('remounts clean uncontrolled fields when refreshed server values change', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();
    h.query.data = testCommands(['remote edit']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('remote edit');
    unmount();
  });

  it('ignores a stale refetch until a pending save settles without discarding newer text', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'submitted');
    commitRow(renderer.root, 0);
    changeRowText(renderer.root, 0, 'newer draft');
    h.query.data = testCommands(['old']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('newer draft');
    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });
    h.query.data = testCommands(['submitted']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    commitRow(renderer.root, 0);
    await waitFor(() => h.mutations.setCommands.mutateAsync.mock.calls.length === 2);
    expect(h.mutations.setCommands.mutateAsync).toHaveBeenLastCalledWith({
      profileId: 'profile-1',
      commands: ['newer draft'],
    });
    unmount();
  });

  it('replaces a clean draft with a blank row when refreshed server truth arrives', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root);
    expect(findFields(renderer.root)).toHaveLength(2);

    h.query.data = testCommands(['remote edit']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual(['remote edit']);
    unmount();
  });

  it('keeps the rows mounted and preserves a blank draft row on an identical refetch', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root);
    const rowRenders = h.fieldRenders.get('Command 1');

    h.query.data = testCommands(['old']);
    h.query.dataUpdatedAt = 1;
    act(() => {
      rerenderScreen(renderer, queryClient);
    });

    expect(findFields(renderer.root).map(field => field.props.nativeText)).toEqual(['old', '']);
    expect(h.fieldRenders.get('Command 1')).toBe(rowRenders);
    unmount();
  });

  it('preserves a dirty edit while advancing its baseline to refreshed server truth', async () => {
    h.query.data = testCommands(['old']);
    h.query.isPending = false;
    const { renderer, queryClient, unmount } = await mountScreen();
    changeRowText(renderer.root, 0, 'draft');

    h.query.data = testCommands(['remote edit']);
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root)[0]?.props.nativeText).toBe('draft');

    // Returning to the new server truth is clean against the advanced baseline.
    changeRowText(renderer.root, 0, 'remote edit');
    commitRow(renderer.root, 0);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the rows while a refetch is in flight', async () => {
    h.query.data = testCommands(['pnpm install']);
    h.query.isPending = false;

    const { renderer, queryClient, unmount } = await mountScreen();

    h.query.isRefetching = true;
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(findFields(renderer.root)[0]?.props.defaultValue).toBe('pnpm install');

    unmount();
  });

  it('numbers every row, including a blank draft row', async () => {
    h.query.data = testCommands(['pnpm install', 'pnpm build']);
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findFields(renderer.root).map(field => field.props.label)).toEqual([
      'Command 1',
      'Command 2',
    ]);

    pressButton(renderer.root);
    expect(findFields(renderer.root).map(field => field.props.label)).toEqual([
      'Command 1',
      'Command 2',
      'Command 3',
    ]);

    unmount();
  });
  it('keeps a typed command when the screen is mounted again', async () => {
    h.query.data = testCommands(['npm install']);
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 0);
    changeRowText(first.renderer.root, 1, 'npm run build');
    first.unmount();

    const second = await mountScreen();
    expect(findFields(second.renderer.root).map(field => field.props.defaultValue)).toEqual([
      'npm install',
      'npm run build',
    ]);
    second.unmount();
  });

  it('reseeds a restored draft that only copied server truth', async () => {
    h.query.data = testCommands(['npm install']);
    h.query.isPending = false;

    const first = await mountScreen();
    first.unmount();

    // The query cache is cold, so the restored draft is the only list the mount
    // has until the server answers.
    h.query.data = undefined;
    h.query.isPending = true;
    const second = await mountScreen();
    expect(findFields(second.renderer.root)).toHaveLength(0);

    h.query.data = testCommands(['npm install', 'npm run build']);
    h.query.isPending = false;
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findFields(second.renderer.root).map(field => field.props.defaultValue)).toEqual([
      'npm install',
      'npm run build',
    ]);
    expect(h.mutations.setCommands.mutateAsync).not.toHaveBeenCalled();

    second.unmount();
  });

  it('keeps a restored draft that holds an unsaved edit when the server answers', async () => {
    h.query.data = testCommands(['npm install']);
    h.query.isPending = false;

    const first = await mountScreen();
    pressButton(first.renderer.root, 0);
    changeRowText(first.renderer.root, 1, 'npm run build');
    first.unmount();

    h.query.data = undefined;
    h.query.isPending = true;
    const second = await mountScreen();
    h.query.data = testCommands(['npm install', 'remote edit']);
    h.query.isPending = false;
    act(() => {
      rerenderScreen(second.renderer, second.queryClient);
    });
    expect(findFields(second.renderer.root).map(field => field.props.defaultValue)).toEqual([
      'npm install',
      'npm run build',
    ]);

    second.unmount();
  });

  it('keeps the just-saved list until the refetched list arrives', async () => {
    h.query.data = testCommands();
    h.query.isPending = false;
    const pending = Promise.withResolvers<{ success: boolean }>();
    h.mutations.setCommands.mutateAsync.mockReturnValueOnce(pending.promise);

    const { renderer, queryClient, unmount } = await mountScreen();
    pressEmptyAction(renderer);
    changeRowText(renderer.root, 0, 'npm install');
    commitRow(renderer.root, 0);
    await act(async () => {
      pending.resolve({ success: true });
      await pending.promise;
    });

    // `setCommands` only invalidates, so the query still answers with the list
    // from before the save; it must not replace the list just written.
    act(() => {
      rerenderScreen(renderer, queryClient);
    });
    expect(findFields(renderer.root).map(field => field.props.defaultValue)).toEqual([
      'npm install',
    ]);

    unmount();
  });

  it('names the setup command cap above the disabled add control', async () => {
    h.query.data = testCommands(
      Array.from({ length: MAX_SETUP_COMMANDS }, (_, index) => `cmd ${String(index)}`)
    );
    h.query.isPending = false;

    const atCap = await mountScreen();
    const capCopy = i18n.t('profiles.commandLimitReached', { max: MAX_SETUP_COMMANDS });
    const footer = atCap.renderer.root.findAll(
      node =>
        String(node.type) === 'Button' ||
        (String(node.type) === 'Text' && node.props.children === capCopy)
    );
    // The notice holds the slot's first line, above the add control.
    expect(footer).toHaveLength(2);
    expect(footer[0]?.type).toBe('Text');
    expect(footer[1]?.type).toBe('Button');
    expect(String(footer[0]?.props.className)).toContain('text-warn');
    expect(footer[1]?.props.disabled).toBe(true);
    atCap.unmount();

    // One row below the cap the same control is offered and says nothing.
    h.query.data = testCommands(
      Array.from({ length: MAX_SETUP_COMMANDS - 1 }, (_, index) => `cmd ${String(index)}`)
    );
    const belowCap = await mountScreen();
    expect(findAll(belowCap.renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      capCopy
    );
    expect(findAll(belowCap.renderer.root, 'Button')[0]?.props.disabled).toBe(false);
    belowCap.unmount();
  });
});
