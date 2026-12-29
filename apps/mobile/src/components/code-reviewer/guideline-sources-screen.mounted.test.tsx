/* eslint-disable max-lines -- cohesive mounted suite for the editor states, validation, saving and route gating */
import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ReviewerScopePlatform } from '@/lib/code-reviewer-config';
import { ReviewerRouteParamsProvider } from '@/lib/hooks/use-reviewer-route-params';
import GuidelineSourcesRoute from '../../app/(app)/code-reviewer/[scope]/[platform]/(edit)/guideline-sources';
import { GuidelineSourcesScreen } from './guideline-sources-screen';

type RecordedInput = {
  className?: string;
  defaultValue?: string;
  placeholder?: string;
  accessibilityLabel?: string;
  multiline?: boolean;
  editable?: boolean;
  inputAccessoryViewID?: string;
  onChangeText?: (text: string) => void;
  onBlur?: () => void;
};

const config = vi.hoisted(() => ({
  data: null as { reviewGuidelineSourceRepositories: string[] } | null,
  isLoading: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as string,
  refetch: vi.fn(),
}));
const save = vi.hoisted(() => ({
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  isPending: false,
}));
const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn() }));
const queryError = vi.hoisted(() => ({
  props: [] as { variant?: string; onRetry?: () => void; isRetrying?: boolean }[],
}));
const backGuard = vi.hoisted(() => ({
  options: null as {
    dirty: boolean;
    valid: boolean;
    onSave: () => Promise<'saved' | 'declined'>;
  } | null,
  onBack: vi.fn(),
  skipNextGuardRef: { current: false },
}));
const textInputs = vi.hoisted(() => ({ inputs: [] as RecordedInput[] }));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => router,
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
  usePreventRemove: vi.fn(),
  useFocusEffect: vi.fn(),
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  InputAccessoryView: 'InputAccessoryView',
  Keyboard: { dismiss: vi.fn() },
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: (_reducedMotion: boolean, transition: unknown) => transition,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: {},
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => config,
  useSaveReviewConfig: () => save,
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: () => {
    const retry = vi.fn();
    if (config.isError) {
      return {
        body: { status: 'error', variant: 'server', refetch: config.refetch },
        exhausted: false,
        retry,
      };
    }
    if (config.data !== null) {
      return { body: { status: 'ready' }, exhausted: false, retry };
    }
    return { body: { status: 'loading' }, exhausted: false, retry };
  },
  queryBodyFailure: (
    state: {
      body: {
        status: string;
        variant?: 'server' | 'offline';
        refetch?: () => void;
      };
      exhausted: boolean;
      retry: () => void;
    },
    isRetrying: boolean
  ) => {
    if (state.body.status === 'error') {
      return {
        variant: state.body.variant ?? 'server',
        onRetry: state.body.refetch ?? state.retry,
        isRetrying,
      };
    }
    if (state.exhausted) {
      return { variant: 'server', onRetry: state.retry, isRetrying };
    }
    return null;
  },
}));
vi.mock('@/lib/hooks/use-settings-back-guard', () => ({
  useSettingsBackGuard: (options: {
    dirty: boolean;
    valid: boolean;
    onSave: () => Promise<'saved' | 'declined'>;
  }) => {
    backGuard.options = options;
    return {
      onBack: backGuard.onBack,
      skipNextGuardRef: backGuard.skipNextGuardRef,
      dialog: null,
    };
  },
}));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({
  ReviewerHeader: (props: { title?: string; onBack?: () => void }) =>
    createElement('ReviewerHeader', props),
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
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }): ReactNode => props.children ?? null,
}));
vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: (props: { backTo: string }) => createElement('InvalidRouteState', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message: string | null; className?: string }): ReactNode =>
    props.message == null ? null : createElement('AccessibleStatus', { message: props.message }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field-label', () => ({
  FormFieldLabel: (props: { label: string }) => createElement('FormFieldLabel', props),
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: RecordedInput): ReactNode => {
    textInputs.inputs.push(props);
    return createElement('Input');
  },
}));
vi.mock('@/components/ui/input-frame', () => ({ InputFrame: 'InputFrame' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function findByHostType(renderer: TestRenderer.ReactTestRenderer, hostType: string) {
  return renderer.root.findAll(
    (node: TestRenderer.ReactTestInstance) =>
      typeof node.type === 'string' && node.type === hostType
  );
}

function statusMessages(renderer: TestRenderer.ReactTestRenderer): string[] {
  return findByHostType(renderer, 'AccessibleStatus').map(node => node.props.message as string);
}

function saveButton(renderer: TestRenderer.ReactTestRenderer) {
  const button = findByHostType(renderer, 'Button')[0];
  if (!button) {
    throw new Error('save button not rendered');
  }
  return button;
}

function latestInput(): RecordedInput {
  const input = textInputs.inputs.at(-1);
  if (!input) {
    throw new Error('guideline sources input not rendered');
  }
  return input;
}

function changeText(text: string) {
  act(() => {
    latestInput().onChangeText?.(text);
  });
}

function blurInput() {
  act(() => {
    latestInput().onBlur?.();
  });
}

function mountScreen(
  scope = 'personal',
  platform: 'github' | 'gitlab' = 'github'
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(GuidelineSourcesScreen, { scope, platform }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('screen did not render');
  }
  return renderer;
}

function mountRoute(params: ReviewerScopePlatform): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <ReviewerRouteParamsProvider params={params}>
        <GuidelineSourcesRoute />
      </ReviewerRouteParamsProvider>
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('route did not render');
  }
  return renderer;
}

beforeEach(() => {
  config.data = null;
  config.isLoading = false;
  config.isError = false;
  config.isFetching = false;
  config.fetchStatus = 'idle';
  config.refetch.mockReset();
  save.mutate.mockReset();
  save.mutateAsync.mockReset();
  save.mutateAsync.mockResolvedValue({ success: true });
  save.isPending = false;
  router.back.mockReset();
  router.push.mockReset();
  queryError.props = [];
  backGuard.options = null;
  backGuard.onBack.mockReset();
  backGuard.skipNextGuardRef.current = false;
  textInputs.inputs = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GuidelineSourcesScreen states', () => {
  it('renders a skeleton while the config read is loading', () => {
    const renderer = mountScreen();

    expect(findByHostType(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(textInputs.inputs).toHaveLength(0);
    renderer.unmount();
  });

  it('renders a retryable error when the config read fails', () => {
    config.isError = true;
    const renderer = mountScreen();

    expect(findByHostType(renderer, 'QueryError')).toHaveLength(1);
    expect(queryError.props[0]?.variant).toBe('server');
    queryError.props[0]?.onRetry?.();
    expect(config.refetch).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('renders the editor with an empty value and allows saving an empty list', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountScreen();

    expect(findByHostType(renderer, 'InputFrame')).toHaveLength(1);
    expect(latestInput().defaultValue).toBe('');
    expect(latestInput().multiline).toBe(true);
    expect(statusMessages(renderer)).toEqual([]);
    expect(saveButton(renderer).props.disabled).toBe(false);
    renderer.unmount();
  });

  it('renders the stored repositories as the initial draft', () => {
    config.data = {
      reviewGuidelineSourceRepositories: ['acme/review-guidelines', 'acme/engineering'],
    };
    const renderer = mountScreen();

    expect(latestInput().defaultValue).toBe('acme/review-guidelines\nacme/engineering');
    expect(statusMessages(renderer)).toEqual([]);
    renderer.unmount();
  });
});

describe('GuidelineSourcesScreen validation', () => {
  it('shows an inline error on blur and clears it once the draft is valid again', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountScreen();

    changeText('acme/repo\nnot-a-repository');
    expect(statusMessages(renderer)).toEqual([]);

    blurInput();
    expect(statusMessages(renderer)).toEqual([
      i18n.t('codeReviewer.guidelineSources.invalid', { repository: 'not-a-repository' }),
    ]);
    expect(saveButton(renderer).props.disabled).toBe(true);
    expect(backGuard.options?.valid).toBe(false);
    expect(backGuard.options?.dirty).toBe(true);

    changeText('acme/repo\nacme/two');
    expect(statusMessages(renderer)).toEqual([]);
    expect(saveButton(renderer).props.disabled).toBe(false);
    expect(backGuard.options?.valid).toBe(true);
    renderer.unmount();
  });

  it('rejects a list over 100 entries', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountScreen();
    const tooMany = Array.from({ length: 101 }, (_, index) => `acme/repo-${index}`).join('\n');

    changeText(tooMany);
    blurInput();

    expect(statusMessages(renderer)).toEqual([
      i18n.t('codeReviewer.guidelineSources.tooMany', { entered: 101, max: 100 }),
    ]);
    expect(saveButton(renderer).props.disabled).toBe(true);
    renderer.unmount();
  });
});

describe('GuidelineSourcesScreen saving', () => {
  it('saves the trimmed repository list and returns to the overview', async () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountScreen();

    changeText(' acme/repo \n\n acme/two ');
    const button = saveButton(renderer);
    expect(button.props.disabled).toBe(false);

    await act(async () => {
      (button.props.onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(save.mutateAsync).toHaveBeenCalledWith({
      reviewGuidelineSourceRepositories: ['acme/repo', 'acme/two'],
    });
    expect(backGuard.skipNextGuardRef.current).toBe(true);
    expect(router.back).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('gives each mounted editor its own keyboard accessory id', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(Fragment, null, [
          createElement(GuidelineSourcesScreen, {
            key: 'first',
            scope: 'personal',
            platform: 'github',
          }),
          createElement(GuidelineSourcesScreen, {
            key: 'second',
            scope: 'personal',
            platform: 'github',
          }),
        ])
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('screen did not render');
    }

    const ids = findByHostType(renderer, 'InputAccessoryView').map(
      node => node.props.nativeID as string
    );

    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    expect(new Set(textInputs.inputs.map(input => input.inputAccessoryViewID))).toEqual(
      new Set(ids)
    );
    renderer.unmount();
  });
});

describe('GuidelineSourcesRoute platform gating', () => {
  it('renders InvalidRouteState for a non-GitHub platform', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountRoute({
      kind: 'org',
      organizationId: '00000000-0000-4000-8000-000000000001',
      platform: 'gitlab',
    });

    expect(findByHostType(renderer, 'InvalidRouteState')).toHaveLength(1);
    expect(findByHostType(renderer, 'ReviewerHeader')).toHaveLength(0);
    renderer.unmount();
  });

  it('renders the editor for GitHub', () => {
    config.data = { reviewGuidelineSourceRepositories: [] };
    const renderer = mountRoute({ kind: 'personal', platform: 'github' });

    expect(findByHostType(renderer, 'InvalidRouteState')).toHaveLength(0);
    expect(findByHostType(renderer, 'ReviewerHeader')).toHaveLength(1);
    renderer.unmount();
  });
});
