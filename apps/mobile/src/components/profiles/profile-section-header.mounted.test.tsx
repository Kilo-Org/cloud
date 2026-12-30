import { type Href } from 'expo-router';
import { type ComponentProps, createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import { act, TestRenderer } from '@/test/renderer';

/** The destination the Profile tab's routes pass to this header. */
const PROFILES_LIST_HREF = '/(app)/(tabs)/(3_profile)/profiles' as Href;

const h = vi.hoisted(() => ({
  metadata: {
    profiles: [] as { id: string; name: string }[],
    isLoading: true,
  },
  metadataCalls: [] as (string | undefined)[],
  overview: vi.fn(),
  back: vi.fn(),
  canGoBack: vi.fn(() => true),
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ back: h.back, canGoBack: h.canGoBack }),
  useNavigationContainerRef: () => ({ addListener: () => () => undefined }),
}));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 800, fontScale: 1 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000' }),
}));
vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileMetadataList: (organizationId?: string) => {
    h.metadataCalls.push(organizationId);
    return h.metadata;
  },
  useAgentProfileOverview: h.overview,
}));

function renderHeader(
  props: ComponentProps<typeof ProfileSectionHeader>
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(ProfileSectionHeader, props));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/**
 * The header's text lines, in the order the heading renders them. The heading
 * block only: the title and subtitle each sit in their own `min-w-0 flex-1`
 * column under it, and the leading column lays a zero-ink twin of the subtitle
 * beside the title that is not a line any reader sees.
 */
function headerLines(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findByProps({ className: 'min-w-0 flex-1 justify-center' })
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => String(node.props.children));
}

/** The subtitle slot's placeholder bars. */
function placeholders(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'Skeleton'
  );
}

describe('ProfileSectionHeader mounted', () => {
  beforeEach(() => {
    h.metadata = { profiles: [], isLoading: true };
    h.metadataCalls = [];
    h.overview.mockReset();
    h.back.mockReset();
    h.canGoBack.mockReturnValue(true);
  });

  it('names the matching profile from the metadata list without the overview read', () => {
    h.metadata = {
      profiles: [
        { id: 'profile-2', name: 'Another Profile' },
        { id: 'profile-1', name: 'Shared Agency Review Profile' },
      ],
      isLoading: false,
    };
    const renderer = renderHeader({
      profileId: 'profile-1',
      organizationId: 'org-1',
      title: 'Profile agents',
      backFallback: PROFILES_LIST_HREF,
    });

    expect(headerLines(renderer)).toEqual(['Profile agents', 'Shared Agency Review Profile']);
    expect(placeholders(renderer)).toHaveLength(0);
    expect(h.metadataCalls).toEqual(['org-1']);
    expect(h.overview).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('holds the subtitle line with a placeholder while the profile read is unsettled', () => {
    const renderer = renderHeader({
      profileId: 'profile-1',
      title: 'Skills',
      backFallback: PROFILES_LIST_HREF,
    });

    // The reserved line is the same style as the name that replaces it, so the
    // header keeps its height instead of growing when the name arrives; while
    // the read is in flight it holds a placeholder instead of an empty slot.
    expect(headerLines(renderer)).toEqual(['Skills', '\u00A0']);
    expect(placeholders(renderer)).toHaveLength(1);

    act(() => {
      h.metadata = { profiles: [], isLoading: false };
      renderer.update(
        createElement(ProfileSectionHeader, {
          profileId: 'profile-1',
          title: 'Skills',
          backFallback: PROFILES_LIST_HREF,
        })
      );
    });
    expect(placeholders(renderer)).toHaveLength(0);
    renderer.unmount();
  });

  it('keeps the caller Back press', () => {
    const onBack = vi.fn<() => void>();
    const renderer = renderHeader({
      profileId: 'profile-1',
      title: 'Setup commands',
      backFallback: PROFILES_LIST_HREF,
      onBack,
    });

    const back = renderer.root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        node.props.accessibilityLabel === 'Go back'
    );
    act(() => {
      (back.props.onPress as () => void)();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(h.back).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it("renders the caller's create control in the header's trailing slot", () => {
    const renderer = renderHeader({
      profileId: 'profile-1',
      title: 'Profile agents',
      backFallback: PROFILES_LIST_HREF,
      headerRight: createElement('Text', { accessibilityLabel: 'Header create control' }, 'Add'),
    });

    const forwarded = renderer.root.find(
      node =>
        typeof node.type === 'string' && node.props.accessibilityLabel === 'Header create control'
    );
    expect(String(forwarded.props.children)).toBe('Add');
    renderer.unmount();
  });
});
