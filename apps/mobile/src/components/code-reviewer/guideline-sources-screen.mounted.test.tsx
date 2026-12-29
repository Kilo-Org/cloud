/* eslint-disable max-lines -- mounted suite keeps the route guard and dialog harness inline */

import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { enteringAncestors } from '@/components/code-reviewer/entering-animation.test-helpers';
import { GUIDELINE_SOURCE_EXAMPLE } from '@/lib/code-reviewer-guideline-sources';
import { type ReviewerScopePlatform } from '@/lib/code-reviewer-config';
import { ReviewerRouteParamsProvider } from '@/lib/hooks/use-reviewer-route-params';
import GuidelineSourcesRoute from '@/app/(app)/code-reviewer/[scope]/[platform]/(edit)/guideline-sources';

const config = vi.hoisted(() => ({
  data: null as { reviewGuidelineSourceRepositories?: string[] } | null,
  isLoading: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as string,
  refetch: vi.fn(),
}));
const configReadCalls = vi.hoisted(() => ({ count: 0 }));
const connectivity = vi.hoisted(() => ({ known: true }));
const queryError = vi.hoisted(() => ({
  props: [] as { variant?: string; onRetry?: () => void; isRetrying?: boolean }[],
}));
const save = vi.hoisted(() => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }));
const saveTarget = vi.hoisted(() => ({ scope: '', platform: '' }));
const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn() }));
const navigation = vi.hoisted(() => ({ dispatch: vi.fn(), goBack: vi.fn() }));
const preventRemove = vi.hoisted(() => ({
  enabled: false,
  handler: undefined as ((options: { repeat: () => void }) => void) | undefined,
}));
type RecordedInput = {
  children?: ReactNode;
  className?: string;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  accessibilityLabel?: string;
  onChangeText: (text: string) => void;
  inputAccessoryViewID?: string;
  multiline?: boolean;
  style?: { direction?: string; writingDirection?: string; textAlign?: string };
};
const textInputs = vi.hoisted(() => ({ inputs: [] as RecordedInput[] }));
const confirmDialog = vi.hoisted(() => ({
  current: null as {
    title?: string;
    message?: string;
    cancelLabel?: string;
    confirmLabel?: string;
    extraAction?: { label: string; onPress: () => void };
    onConfirm: () => void;
    onCancel: () => void;
  } | null,
}));
const skeletons = vi.hoisted(() => ({
  count: 0,
  classNames: [] as (string | undefined)[],
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => router,
  useNavigation: () => navigation,
  usePreventRemove: (enabled: boolean, handler: (options: { repeat: () => void }) => void) => {
    preventRemove.enabled = enabled;
    preventRemove.handler = handler;
  },
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => {
    configReadCalls.count += 1;
    return config;
  },
  useSaveReviewConfig: (scope: string, platform: string) => {
    saveTarget.scope = scope;
    saveTarget.platform = platform;
    return save;
  },
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  InputAccessoryView: 'InputAccessoryView',
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'android' },
  TextInput: (props: RecordedInput): ReactNode => {
    textInputs.inputs.push(props);
    return createElement('TextInput');
  },
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: { duration: () => ({}) },
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: <T,>(reducedMotion: boolean, crossfade: T) =>
    reducedMotion ? undefined : crossfade,
}));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => (connectivity.known ? 'online' : 'unknown'),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: {
    variant?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  }): ReactNode => {
    queryError.props.push(props);
    return createElement('QueryError');
  },
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/destructive-confirm-dialog', () => ({
  DestructiveConfirmDialog: (props: {
    title?: string;
    message?: string;
    cancelLabel?: string;
    confirmLabel?: string;
    extraAction?: { label: string; onPress: () => void };
    onConfirm: () => void;
    onCancel: () => void;
  }): ReactNode => {
    confirmDialog.current = props;
    return createElement('DestructiveConfirmDialog');
  },
}));
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: ({ className }: { className?: string }): ReactNode => {
    skeletons.count += 1;
    skeletons.classNames.push(className);
    return createElement('Skeleton');
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message?: string | null }): ReactNode =>
    props.message == null ? null : createElement('AccessibleStatus', props),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#f5f5f5', mutedForeground: '#666' }),
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: Record<string, unknown>): ReactNode => createElement('ScreenHeader', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }): ReactNode => props.children ?? null,
}));

function Harness({
  params = { kind: 'personal', platform: 'github' },
}: Readonly<{ params?: ReviewerScopePlatform }>) {
  return (
    <ReviewerRouteParamsProvider params={params}>
      <GuidelineSourcesRoute />
    </ReviewerRouteParamsProvider>
  );
}

function mount(element: ReactElement = createElement(Harness)): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(element);
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('route did not render');
  }
  return renderer;
}

function findByHostType(renderer: TestRenderer.ReactTestRenderer, hostType: string) {
  return renderer.root.findAll(
    (node: TestRenderer.ReactTestInstance) =>
      typeof node.type === 'string' && node.type === hostType
  );
}

function renderedTexts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return findByHostType(renderer, 'Text').flatMap(node =>
    node.children.filter((child): child is string => typeof child === 'string')
  );
}

function latestInput() {
  const input = textInputs.inputs.at(-1);
  if (!input) {
    throw new Error('guideline sources input not found');
  }
  return input;
}

function pressSaveButton(renderer: TestRenderer.ReactTestRenderer) {
  const saveButton = renderer.root.findAll(node => String(node.type) === 'Button').at(-1);
  if (!saveButton) {
    throw new Error('save button not found');
  }
  const onPress = (saveButton.props as Record<string, unknown>).onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError('save button onPress is not a function');
  }
  (onPress as () => void)();
}

function triggerPreventRemove() {
  const action = { type: 'GO_BACK' };
  preventRemove.handler?.({
    repeat: () => {
      navigation.dispatch(action);
    },
  });
}

async function flush(trigger: () => void) {
  await act(async () => {
    trigger();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const STORED = ['acme/guidelines', 'acme/policies'];
const INPUT_CLASSES = [
  'min-h-32',
  'max-h-56',
  'pl-3',
  'pr-3',
  'pt-2.5',
  'pb-2.5',
  'text-sm',
  'leading-[1.25rem]',
];

beforeEach(() => {
  config.data = null;
  config.isLoading = false;
  config.isError = false;
  config.isFetching = false;
  config.fetchStatus = 'fetching';
  config.refetch.mockReset();
  configReadCalls.count = 0;
  connectivity.known = true;
  queryError.props = [];
  save.isPending = false;
  saveTarget.scope = '';
  saveTarget.platform = '';
  save.mutate.mockReset();
  save.mutateAsync.mockReset();
  save.mutateAsync.mockResolvedValue({ success: true });
  router.back.mockReset();
  router.push.mockReset();
  navigation.dispatch.mockReset();
  navigation.goBack.mockReset();
  preventRemove.enabled = false;
  preventRemove.handler = undefined;
  textInputs.inputs = [];
  confirmDialog.current = null;
  skeletons.count = 0;
  skeletons.classNames = [];
});

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

function mountStored(repositories: string[] = STORED) {
  config.data = { reviewGuidelineSourceRepositories: repositories };
  return mount();
}

describe('GuidelineSourcesRoute guards', () => {
  it('rejects a non-GitHub platform without reading config', () => {
    const renderer = mount(
      createElement(Harness, {
        params: {
          kind: 'org',
          organizationId: '00000000-0000-4000-8000-000000000001',
          platform: 'gitlab',
        },
      })
    );

    expect(findByHostType(renderer, 'InvalidRouteState')).toHaveLength(1);
    expect(configReadCalls.count).toBe(0);
    expect(textInputs.inputs).toHaveLength(0);
  });

  it('rejects Bitbucket without reading or mutating config', () => {
    const renderer = mount(
      createElement(Harness, {
        params: {
          kind: 'org',
          organizationId: '00000000-0000-4000-8000-000000000001',
          platform: 'bitbucket',
        },
      })
    );

    expect(findByHostType(renderer, 'InvalidRouteState')).toHaveLength(1);
    expect(configReadCalls.count).toBe(0);
    expect(save.mutateAsync).not.toHaveBeenCalled();
  });
});

describe('GuidelineSourcesScreen states', () => {
  it('renders a loading skeleton while the config read is pending', () => {
    mount();

    expect(skeletons.count).toBeGreaterThanOrEqual(5);
    expect(
      skeletons.classNames.filter(className => className?.includes('h-4')).length
    ).toBeGreaterThanOrEqual(4);
    expect(textInputs.inputs).toHaveLength(0);
  });

  it('renders a retryable read error', () => {
    config.isError = true;
    config.isFetching = false;
    config.fetchStatus = 'idle';
    mount();

    expect(queryError.props).toHaveLength(1);
    act(() => {
      queryError.props[0]?.onRetry?.();
    });
    expect(config.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows the empty hint for an empty stored list', () => {
    const renderer = mountStored([]);

    expect(latestInput().defaultValue).toBe('');
    expect(renderedTexts(renderer)).toContain(i18n.t('codeReviewer.guidelineSources.emptyHint'));
  });

  it('seeds the multiline input from the stored list with an uncontrolled value', () => {
    const renderer = mountStored();

    const input = latestInput();
    expect(input.multiline).toBe(true);
    expect(input.defaultValue).toBe('acme/guidelines\nacme/policies');
    expect(input.value).toBeUndefined();
    expect(input.placeholder).toBe(GUIDELINE_SOURCE_EXAMPLE);
    expect(input.accessibilityLabel).toBe(i18n.t('codeReviewer.guidelineSources.fieldLabel'));
    expect(input.style).toMatchObject({
      direction: 'ltr',
      writingDirection: 'ltr',
      textAlign: 'left',
    });
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'View' &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('border-destructive')
      ).length
    ).toBe(0);
    const classes = (input.className ?? '').split(' ');
    for (const className of INPUT_CLASSES) {
      expect(classes).toContain(className);
    }
    const inputNode = findByHostType(renderer, 'TextInput')[0];
    expect(enteringAncestors(inputNode)).toEqual([]);
  });

  it('shows the empty hint once the draft is cleared', () => {
    const renderer = mountStored();

    act(() => {
      latestInput().onChangeText('  \n\n');
    });

    expect(renderedTexts(renderer)).toContain(i18n.t('codeReviewer.guidelineSources.emptyHint'));
  });

  it('start-aligns the description, empty hint, and validation alert for RTL', () => {
    const renderer = mountStored([]);
    const description = findByHostType(renderer, 'Text').find(node =>
      node.children.includes(i18n.t('codeReviewer.guidelineSources.description'))
    );
    const emptyHint = findByHostType(renderer, 'Text').find(node =>
      node.children.includes(i18n.t('codeReviewer.guidelineSources.emptyHint'))
    );

    expect(description?.props.className).toContain('text-left');
    expect(emptyHint?.props.className).toContain('text-left');

    act(() => {
      latestInput().onChangeText('not a repo');
    });
    expect(findByHostType(renderer, 'AccessibleStatus')[0]?.props.className).toContain('text-left');
  });
});

describe('GuidelineSourcesScreen validation and save', () => {
  it('shows an inline validation alert and blocks saving an invalid draft', async () => {
    const renderer = mountStored();
    act(() => {
      latestInput().onChangeText('acme/guidelines\nhttps://github.com/acme/x');
    });

    const alerts = findByHostType(renderer, 'AccessibleStatus');
    expect(alerts).toHaveLength(1);
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'View' &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('border-destructive')
      ).length
    ).toBe(1);
    expect(alerts[0]?.props.message).toBe(
      i18n.t('codeReviewer.guidelineSources.invalid', {
        repository: 'https://github.com/acme/x',
      })
    );

    await flush(() => {
      pressSaveButton(renderer);
    });
    expect(save.mutateAsync).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
  });

  it('reports too many entries in the inline alert', () => {
    const renderer = mountStored();
    const oversized = Array.from({ length: 101 }, (_, index) => `acme/repo-${index}`).join('\n');
    act(() => {
      latestInput().onChangeText(oversized);
    });

    expect(findByHostType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('codeReviewer.guidelineSources.tooMany', { count: 101, max: 100 })
    );
  });

  it('saves the normalized valid list and navigates back', async () => {
    const renderer = mountStored();
    act(() => {
      latestInput().onChangeText(' acme/other \n\n acme/second ');
    });

    await flush(() => {
      pressSaveButton(renderer);
    });

    expect(saveTarget).toEqual({ scope: 'personal', platform: 'github' });
    expect(save.mutateAsync).toHaveBeenCalledWith({
      reviewGuidelineSourceRepositories: ['acme/other', 'acme/second'],
    });
    expect(router.back).toHaveBeenCalledTimes(1);
  });

  it('saves an empty list', async () => {
    const renderer = mountStored();
    act(() => {
      latestInput().onChangeText('');
    });

    await flush(() => {
      pressSaveButton(renderer);
    });

    expect(save.mutateAsync).toHaveBeenCalledWith({ reviewGuidelineSourceRepositories: [] });
    expect(router.back).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft mounted when the save rejects', async () => {
    save.mutateAsync.mockRejectedValueOnce(new Error('server refused'));
    const renderer = mountStored();
    act(() => {
      latestInput().onChangeText('acme/other');
    });

    await flush(() => {
      pressSaveButton(renderer);
    });

    expect(router.back).not.toHaveBeenCalled();
    expect(findByHostType(renderer, 'TextInput')).toHaveLength(1);
  });

  it('offers only Keep editing and Discard for an invalid dirty draft', () => {
    mountStored();
    act(() => {
      latestInput().onChangeText('https://github.com/acme/x');
    });
    act(() => {
      triggerPreventRemove();
    });

    expect(confirmDialog.current?.cancelLabel).toBe(i18n.t('common.keepEditing'));
    expect(confirmDialog.current?.confirmLabel).toBe(i18n.t('common.discard'));
    expect(confirmDialog.current?.extraAction).toBeUndefined();
  });

  it('offers Save, Discard, and Keep editing for a valid dirty draft', () => {
    mountStored();
    act(() => {
      latestInput().onChangeText('acme/other');
    });
    act(() => {
      triggerPreventRemove();
    });

    expect(confirmDialog.current?.cancelLabel).toBe(i18n.t('common.keepEditing'));
    expect(confirmDialog.current?.confirmLabel).toBe(i18n.t('common.discard'));
    expect(confirmDialog.current?.extraAction?.label).toBe(
      i18n.t('securityAgent.settingsSave.saveChanges')
    );
  });

  it('dismisses the keyboard through the Done accessory bar', () => {
    const renderer = mountStored();
    const bars = findByHostType(renderer, 'InputAccessoryView');
    expect(bars).toHaveLength(1);
    const done = bars[0]?.findAll(
      node =>
        String(node.type) === 'Pressable' && node.props.accessibilityLabel === i18n.t('common.done')
    );
    expect(done).toHaveLength(1);
  });

  it('uses a unique accessory id per mounted editor', () => {
    const first = mountStored();
    const firstId = latestInput().inputAccessoryViewID;
    first.unmount();

    const second = mountStored();
    const secondId = latestInput().inputAccessoryViewID;
    second.unmount();

    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(firstId).not.toBe(secondId);
  });
});
