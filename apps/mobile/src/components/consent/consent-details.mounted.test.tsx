/* oxlint-disable @typescript-eslint/no-unsafe-member-access @typescript-eslint/no-unsafe-argument -- footer prop inspection walks raw React element tree */
/* oxlint-disable eslint/max-lines -- loading and error state coverage grows the file past 300 lines */
import { createElement } from 'react';
import { TestRenderer } from '@/test/renderer';
import { toast } from 'sonner-native';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n';
import {
  FLOOR_BOX_MEASURED_DP,
  INLINE_LINK_BOX_CLASS,
  INLINE_LINK_NEIGHBOUR_RESERVE_CLASS,
  tapTargetReachDp,
  TOUCH_TARGET_DP,
} from '@/lib/a11y/tap-target';
import { ConsentDetails } from './consent-details';
import { VoiceTranscriptionControl } from './voice-transcription-control';

// ---- mocks ----

const mockedPush = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useRouter: () => ({ replace: vi.fn(), push: mockedPush, back: vi.fn() }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  View: 'View',
}));

vi.mock('@/components/consent/section', () => ({
  Section: 'Section',
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: 'ScreenHeader',
}));

vi.mock('@/components/ui/button', () => ({
  Button: 'Button',
}));

vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
}));

vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://kilo.ai',
}));

const useCurrentUserIdMock = vi.hoisted(() => ({
  useCurrentUserId: vi.fn(() => ({
    userId: 'u1' as string | undefined,
    email: 'a@b.c',
    isLoading: false,
    isError: false,
    isFetchError: false,
    refetch: vi.fn(),
  })),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: useCurrentUserIdMock.useCurrentUserId,
}));

vi.mock('sonner-native', () => ({
  toast: { error: vi.fn() },
}));

const voiceInputControllerMock = vi.hoisted(() => ({
  supportsOnDevice: vi.fn<() => boolean>(() => true),
}));

vi.mock('@/lib/voice-input/native-voice-input', () => ({
  voiceInputController: voiceInputControllerMock,
}));

// The per-language installed-model gate the row shares with the mic. Values
// are set per-test with mockResolvedValue; the beforeEach default mirrors the
// common emulator state: the model is installed, so the "On device" claim
// stands.
const voiceLanguageGateMock = vi.hoisted(() => ({
  resolveVoiceInputSessionLanguageTag:
    vi.fn<
      (storedTag: string | null, engine: 'os' | 'gateway', appLanguage: string) => Promise<string>
    >(),
  isVoiceInputLanguageInstalledOnDevice: vi.fn<() => Promise<boolean>>(),
  useVoiceInputLanguage: vi.fn(() => null as string | null),
  languageLoaded: true,
}));

vi.mock('@/lib/voice-input/voice-input-language', () => ({
  resolveVoiceInputSessionLanguageTag: voiceLanguageGateMock.resolveVoiceInputSessionLanguageTag,
  isVoiceInputLanguageInstalledOnDevice:
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice,
}));

vi.mock('@/lib/voice-input/voice-input-language-preference', () => ({
  useVoiceInputLanguage: voiceLanguageGateMock.useVoiceInputLanguage,
  useVoiceInputLanguageLoaded: () => voiceLanguageGateMock.languageLoaded,
}));

const voiceNetworkConsentMock = vi.hoisted(() => ({
  readVoiceNetworkConsent: vi.fn<() => Promise<'granted' | 'declined' | 'unset'>>(),
  writeVoiceNetworkConsent: vi.fn(),
  subscribeToVoiceNetworkConsent: vi.fn(() => () => undefined),
}));

vi.mock('@/lib/voice-input/voice-network-consent', () => voiceNetworkConsentMock);

// The real preference module reads expo-secure-store at import time; the row
// only needs the hook's three values.
const gatewayTranscriptionPreferenceMock = vi.hoisted(() => ({
  gatewayTranscriptionEnabled: false,
  hasLoaded: true,
  setGatewayTranscriptionEnabled: vi.fn(),
}));

vi.mock('@/lib/voice-input/gateway/gateway-transcription-preference', () => ({
  useGatewayTranscriptionPreference: () => ({
    gatewayTranscriptionEnabled: gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled,
    hasLoaded: gatewayTranscriptionPreferenceMock.hasLoaded,
    setGatewayTranscriptionEnabled:
      gatewayTranscriptionPreferenceMock.setGatewayTranscriptionEnabled,
  }),
}));

// ---- helpers ----

type SectionProps = {
  title?: string;
  what?: string;
  why?: string;
  who?: string;
  footer?: React.ReactElement;
};

function findAllSectionProps(root: TestRenderer.ReactTestInstance): SectionProps[] {
  return root
    .findAll(n => typeof n.type === 'string' && (n.type as string) === 'Section')
    .map(n => n.props as SectionProps);
}

/** Walk a React element tree and collect string children from "Text" nodes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectTextStrings(element: any): string[] {
  if (
    element == null ||
    typeof element === 'string' ||
    typeof element === 'number' ||
    typeof element === 'boolean'
  ) {
    return [];
  }

  // React element
  const children: string[] = [];
  if (element.type === 'Text' && typeof element.props?.children === 'string') {
    children.push(element.props.children);
  }

  // Walk props.children (which can be string, element, or array)
  const childProp = element.props?.children;
  if (childProp !== undefined && childProp !== null) {
    if (Array.isArray(childProp)) {
      for (const child of childProp) {
        children.push(...collectTextStrings(child));
      }
    } else {
      children.push(...collectTextStrings(childProp));
    }
  }

  return children;
}

function mount(mode?: 'onboarding' | 'review'): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  TestRenderer.act(() => {
    renderer = TestRenderer.create(createElement(ConsentDetails, { mode }));
  });
  // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- act callback assignment, not statically guaranteed
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function findTextStrings(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(n => typeof n.type === 'string' && (n.type as string) === 'Text')
    .map(n => (n.props as { children?: unknown }).children)
    .filter((child): child is string => typeof child === 'string');
}

function findSwitches(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Switch');
}

async function flush() {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 10);
  });
}

// ---- tests ----

describe('ConsentDetails copy', () => {
  it('renders all sections', () => {
    const renderer = mount();
    const sections = findAllSectionProps(renderer.root);
    const titles = sections.map(s => s.title);
    expect(titles).toContain('AI model providers');
    expect(titles).toContain('Kilo Gateway (our backend)');
    expect(titles).toContain('Crash reporting');
    expect(titles).toContain('Product analytics');
    expect(titles).not.toContain('Error screenshots and session replay');
    expect(titles).not.toContain('Performance profiling');
    expect(titles).toContain('Install attribution');
    expect(titles).toContain('Voice transcription');
    expect(titles).toContain('Feature rollout');
  });

  it('feature rollout section discloses the email, its purpose, and PostHog', () => {
    const renderer = mount();
    const section = findAllSectionProps(renderer.root).find(s => s.title === 'Feature rollout');
    expect(section).toBeDefined();
    expect(section?.what).toBe('Your account email.');
    expect(section?.why).toBe(
      'To decide which features you see, including ones we are still rolling out.'
    );
    expect(section?.who).toBe('PostHog, the feature-flag service.');
  });

  it('onboarding heading states the default-on behavior', () => {
    const renderer = mount('onboarding');
    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Optional — on unless you turn it off');
  });

  it('review heading does not claim optional telemetry is on', () => {
    const renderer = mount('review');
    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Optional');
    expect(texts).not.toContain('Optional — on unless you turn it off');
  });

  it('product analytics footer names the correct surface', () => {
    const renderer = mount();
    const sections = findAllSectionProps(renderer.root);
    const productAnalytics = sections.find(s => s.title === 'Product analytics');
    expect(productAnalytics).toBeDefined();
    if (!productAnalytics) {
      throw new Error('Product analytics section not found');
    }

    // footer is a React element passed as a prop — inspect it directly
    const footer = productAnalytics.footer;
    expect(footer).toBeDefined();

    const texts = collectTextStrings(footer);
    expect(texts.some((t: string) => t.includes('No prompt or conversation content'))).toBe(true);
    expect(texts.some((t: string) => t.includes('product analytics'))).toBe(true);
  });

  it('crash reporting section does not name the analytics surface', () => {
    const renderer = mount();
    const sections = findAllSectionProps(renderer.root);
    const crashReporting = sections.find(s => s.title === 'Crash reporting');
    expect(crashReporting).toBeDefined();

    const footer = crashReporting?.footer;
    expect(footer).toBeDefined();

    const texts = collectTextStrings(footer);
    // Must state that crash reports never include screen captures or view hierarchy.
    expect(
      texts.some((t: string) =>
        t.includes("never include screen captures or your screen's view hierarchy")
      )
    ).toBe(true);
    // Must NOT contain the analytics callout — it moved to Product analytics.
    expect(texts.some((t: string) => t.includes('No prompt or conversation content'))).toBe(false);
  });

  it('does not disclose disabled replay, screenshot, or profiling sections', () => {
    const renderer = mount();
    const titles = findAllSectionProps(renderer.root).map(s => s.title);
    expect(titles).not.toContain('Error screenshots and session replay');
    expect(titles).not.toContain('Performance profiling');
  });

  it('names the gateway voice-transcription destination and what the gateway carries', () => {
    const renderer = mount();
    const sections = findAllSectionProps(renderer.root);
    const voiceTranscription = sections.find(s => s.title === 'Voice transcription');
    const gateway = sections.find(s => s.title === 'Kilo Gateway (our backend)');
    expect(voiceTranscription).toBeDefined();
    expect(gateway).toBeDefined();

    expect(voiceTranscription?.who).toBe(
      'Your device, the Kilo gateway with your chosen transcription model, or Apple or Google for online recognition.'
    );
    expect(gateway?.what).toBe(
      'Account ID, request metadata, token usage, and the prompts and voice recordings the app sends through it.'
    );
  });

  it('gives the retention sentence privacy link a full target and opens the policy natively', async () => {
    const renderer = mount();
    const links = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Pressable' &&
        (n.props as { accessibilityRole?: string }).accessibilityRole === 'link'
    );
    expect(links).toHaveLength(1);
    const link = links[0];
    if (!link) {
      throw new Error('privacy link not found');
    }
    // Test renderer props are untyped (`any` from the JSON tree); name them once.
    const props = link.props as { className?: string; hitSlop?: { top?: number; bottom?: number } };
    expect(String(props.className)).toContain(INLINE_LINK_BOX_CLASS);
    // The sentence row carries the reserve that keeps a control below it out of
    // the link's downward band.
    expect(String(link.parent?.props.className)).toContain(INLINE_LINK_NEIGHBOUR_RESERVE_CLASS);
    // Measured from the box's Android height, not the declared 28dp floor.
    expect(tapTargetReachDp(FLOOR_BOX_MEASURED_DP, props.hitSlop?.top ?? 0)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
    expect(props.hitSlop?.bottom).toBe(props.hitSlop?.top);

    await TestRenderer.act(async () => {
      await Promise.resolve();
      (link.props as { onPress: () => void }).onPress();
    });
    expect(mockedPush).toHaveBeenCalledWith({
      pathname: '/(app)/legal/[document]',
      params: { document: 'privacy' },
    });
  });
});

describe('Voice transcription section', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
    voiceLanguageGateMock.resolveVoiceInputSessionLanguageTag.mockResolvedValue('en-US');
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockResolvedValue(true);
    voiceLanguageGateMock.useVoiceInputLanguage.mockReturnValue(null);
    voiceLanguageGateMock.languageLoaded = true;
    gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled = false;
    gatewayTranscriptionPreferenceMock.hasLoaded = true;
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: 'u1',
      email: 'a@b.c',
      isLoading: false,
      isError: false,
      isFetchError: false,
      refetch: vi.fn(),
    });
  });

  function mountVoiceControl(): TestRenderer.ReactTestRenderer {
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    TestRenderer.act(() => {
      renderer = TestRenderer.create(createElement(VoiceTranscriptionControl));
    });
    // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- act callback assignment, not statically guaranteed
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    return renderer;
  }

  it('shows On device with no switch when on-device is supported and the language model is installed', async () => {
    const renderer = mountVoiceControl();
    // The on-device claim now waits for the per-language installed-model gate.
    await TestRenderer.act(flush);

    const strings = findTextStrings(renderer.root);
    expect(strings).toContain('On device');
    expect(strings).toContain('Voice transcription');
    expect(strings).not.toContain('Online transcription');
    expect(findSwitches(renderer.root).length).toBe(0);
    // The gate resolved the same session tag the mic would use.
    expect(voiceLanguageGateMock.resolveVoiceInputSessionLanguageTag).toHaveBeenCalledWith(
      null,
      'os',
      'en'
    );
    expect(voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice).toHaveBeenCalledWith(
      'en-US'
    );
  });

  it('shows the online consent row instead of On device when the language model is missing', async () => {
    // Regression (drain 2026-10-19): the row printed "On device" from the
    // service-level supportsOnDevice() alone, while the mic refined that check
    // with the offline model of the resolved language and raised the "Speech
    // is processed online" disclosure for the same state. The row must
    // present the online choice the start path actually requires.
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockResolvedValue(false);
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    const strings = findTextStrings(renderer.root);
    expect(strings).not.toContain('On device');
    expect(strings).toContain('Online, not allowed');
    expect(findSwitches(renderer.root).length).toBe(1);
  });

  it('re-derives when the stored voice language changes', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockResolvedValue(false);
    voiceLanguageGateMock.resolveVoiceInputSessionLanguageTag.mockResolvedValue('en-US');
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);
    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');

    // The user installs the model / the choice changes; the gate re-runs and
    // resolves the new session tag.
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockResolvedValue(true);
    voiceLanguageGateMock.resolveVoiceInputSessionLanguageTag.mockResolvedValue('de-DE');
    await TestRenderer.act(async () => {
      voiceLanguageGateMock.useVoiceInputLanguage.mockReturnValue('de-DE');
      renderer.update(createElement(VoiceTranscriptionControl));
      await flush();
    });

    const strings = findTextStrings(renderer.root);
    expect(strings).toContain('On device');
    expect(strings).not.toContain('Online, not allowed');
    expect(voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice).toHaveBeenCalledWith(
      'de-DE'
    );
  });

  it('does not reuse a previous probe result while a restored probe key is re-resolving', async () => {
    // Regression: a probe result cached for one key was matched again when
    // that key became current after an intermediate skip (e.g. gateway
    // toggled on and off), claiming the old mode while the fresh probe ran.
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled = false;
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);
    expect(findTextStrings(renderer.root)).toContain('On device');

    gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled = true;
    await TestRenderer.act(async () => {
      renderer.update(createElement(VoiceTranscriptionControl));
      await flush();
    });
    expect(findTextStrings(renderer.root)).toContain('Via the Kilo gateway');

    let resolveProbe: (installed: boolean) => void = () => undefined;
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockReturnValue(
      new Promise<boolean>(resolve => {
        resolveProbe = resolve;
      })
    );
    gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled = false;
    await TestRenderer.act(async () => {
      renderer.update(createElement(VoiceTranscriptionControl));
      await flush();
    });

    const pending = findTextStrings(renderer.root);
    expect(pending).toContain('Loading…');
    expect(pending).not.toContain('On device');

    await TestRenderer.act(async () => {
      resolveProbe(false);
      await flush();
    });
    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');
  });

  it('shows the loading placeholder while the per-language gate is pending', () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    voiceLanguageGateMock.isVoiceInputLanguageInstalledOnDevice.mockReturnValue(
      new Promise<boolean>(() => undefined)
    );
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Loading…');
    expect(texts).not.toContain('On device');
    expect(texts).not.toContain('Online, not allowed');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('names the Kilo gateway and drops the On device claim when gateway transcription is on', () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    gatewayTranscriptionPreferenceMock.gatewayTranscriptionEnabled = true;
    const renderer = mountVoiceControl();

    const strings = findTextStrings(renderer.root);
    expect(strings).toContain('Via the Kilo gateway');
    expect(strings).not.toContain('On device');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('shows the loading placeholder while the gateway preference is read', () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    gatewayTranscriptionPreferenceMock.hasLoaded = false;
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Loading…');
    expect(texts).not.toContain('On device');
    expect(texts).not.toContain('Via the Kilo gateway');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('shows the loading placeholder while the stored voice-language read resolves', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    voiceLanguageGateMock.languageLoaded = false;
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Loading…');
    expect(texts).not.toContain('On device');
    expect(texts).not.toContain('Online, not allowed');
    expect(findSwitches(renderer.root).length).toBe(0);

    // Once the read lands, the row derives from the stored tag.
    voiceLanguageGateMock.languageLoaded = true;
    await TestRenderer.act(async () => {
      renderer.update(createElement(VoiceTranscriptionControl));
      await flush();
    });
    expect(findTextStrings(renderer.root)).not.toContain('Loading…');
  });

  it('shows Online, allowed with the switch on when consent is granted', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    expect(findTextStrings(renderer.root)).toContain('Online, allowed');
    const switches = findSwitches(renderer.root);
    expect(switches.length).toBe(1);
    const sw = switches[0];
    if (!sw) {
      throw new Error('expected a Switch');
    }
    expect((sw.props as { value?: boolean }).value).toBe(true);
  });

  it('shows Online, not allowed with the switch off when consent is unset', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');
    const switches = findSwitches(renderer.root);
    expect(switches.length).toBe(1);
    const sw = switches[0];
    if (!sw) {
      throw new Error('expected a Switch');
    }
    expect((sw.props as { value?: boolean }).value).toBe(false);
  });

  it('rolls back the switch and toasts when the write fails', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
    // The real write resolves `false` on a keychain failure (it reports at
    // warning level and stays total); the row owns the rollback.
    voiceNetworkConsentMock.writeVoiceNetworkConsent.mockResolvedValue(false);
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    const switches = findSwitches(renderer.root);
    expect(switches.length).toBe(1);
    const sw = switches[0];
    if (!sw) {
      throw new Error('expected a Switch');
    }
    expect((sw.props as { value?: boolean }).value).toBe(false);

    await TestRenderer.act(async () => {
      (sw.props.onValueChange as (v: boolean) => void)(true);
      await flush();
    });

    // Rolled back to the prior value, no stuck optimistic state.
    const switchesAfter = findSwitches(renderer.root);
    expect(switchesAfter.length).toBe(1);
    const swAfter = switchesAfter[0];
    if (!swAfter) {
      throw new Error('expected a Switch after rollback');
    }
    expect((swAfter.props as { value?: boolean }).value).toBe(false);
    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');
    expect(toast.error).toHaveBeenCalledWith('Could not save your choice. Please try again.');
    expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith('u1', 'granted');
  });

  it('does not show the previous account consent while the next account read is pending', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValueOnce('granted');
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);
    expect(findTextStrings(renderer.root)).toContain('Online, allowed');

    let resolveRead: (value: 'granted' | 'declined' | 'unset') => void = () => undefined;
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: 'u2',
      email: 'user@example.com',
      isLoading: false,
      isError: false,
      isFetchError: false,
      refetch: vi.fn(),
    });
    await TestRenderer.act(async () => {
      renderer.update(createElement(VoiceTranscriptionControl));
      await flush();
    });

    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');
    expect(findTextStrings(renderer.root)).not.toContain('Online, allowed');
    const pendingSwitch = findSwitches(renderer.root)[0];
    if (!pendingSwitch) {
      throw new Error('expected a Switch');
    }
    expect((pendingSwitch.props as { value?: boolean }).value).toBe(false);
    expect(voiceNetworkConsentMock.readVoiceNetworkConsent).toHaveBeenCalledWith('u2');

    await TestRenderer.act(async () => {
      resolveRead('granted');
      await flush();
    });
    expect(findTextStrings(renderer.root)).toContain('Online, allowed');
  });

  it('ignores a consent read that resolves after the user toggles the switch', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    let resolveRead: (value: 'granted' | 'declined' | 'unset') => void = () => undefined;
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );
    voiceNetworkConsentMock.writeVoiceNetworkConsent.mockResolvedValue(true);
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    const sw = findSwitches(renderer.root)[0];
    if (!sw) {
      throw new Error('expected a Switch');
    }
    await TestRenderer.act(async () => {
      (sw.props.onValueChange as (v: boolean) => void)(true);
      await flush();
    });
    expect(findTextStrings(renderer.root)).toContain('Online, allowed');
    expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith('u1', 'granted');

    await TestRenderer.act(async () => {
      resolveRead('declined');
      await flush();
    });

    expect(findTextStrings(renderer.root)).toContain('Online, allowed');
    const swAfter = findSwitches(renderer.root)[0];
    if (!swAfter) {
      throw new Error('expected a Switch after stale read');
    }
    expect((swAfter.props as { value?: boolean }).value).toBe(true);
  });

  it('does not roll back or toast a stale failed write after a newer toggle', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
    let resolveFirstWrite: (stored: boolean) => void = () => undefined;
    voiceNetworkConsentMock.writeVoiceNetworkConsent
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveFirstWrite = resolve;
          })
      )
      .mockResolvedValueOnce(true);
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    const firstSwitch = findSwitches(renderer.root)[0];
    if (!firstSwitch) {
      throw new Error('expected a Switch');
    }
    await TestRenderer.act(async () => {
      (firstSwitch.props.onValueChange as (v: boolean) => void)(true);
      await flush();
    });
    const secondSwitch = findSwitches(renderer.root)[0];
    if (!secondSwitch) {
      throw new Error('expected a Switch after first toggle');
    }
    await TestRenderer.act(async () => {
      (secondSwitch.props.onValueChange as (v: boolean) => void)(false);
      await flush();
    });

    await TestRenderer.act(async () => {
      resolveFirstWrite(false);
      await flush();
    });

    expect(toast.error).not.toHaveBeenCalled();
    expect(findTextStrings(renderer.root)).toContain('Online, not allowed');
    const finalSwitch = findSwitches(renderer.root)[0];
    if (!finalSwitch) {
      throw new Error('expected a Switch after stale write failure');
    }
    expect((finalSwitch.props as { value?: boolean }).value).toBe(false);
    expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenLastCalledWith(
      'u1',
      'declined'
    );
  });

  it('shows a sign-in message and no switch when there is no user', async () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: undefined,
      email: 'a@b.c',
      isLoading: false,
      isError: false,
      isFetchError: false,
      refetch: vi.fn(),
    });
    const renderer = mountVoiceControl();
    await TestRenderer.act(flush);

    expect(findTextStrings(renderer.root)).toContain('Sign in to manage online transcription.');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('shows a loading placeholder and no switch while the user loads', () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: undefined,
      email: 'a@b.c',
      isLoading: true,
      isError: false,
      isFetchError: false,
      refetch: vi.fn(),
    });
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Loading…');
    expect(texts).not.toContain('Sign in to manage online transcription.');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('shows a retry CTA that refetches when loading the user fails', () => {
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(false);
    const refetch = vi.fn();
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: undefined,
      email: 'a@b.c',
      isLoading: false,
      isError: true,
      isFetchError: true,
      refetch,
    });
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Could not load your transcription setting.');
    expect(texts).not.toContain('Sign in to manage online transcription.');
    expect(findSwitches(renderer.root).length).toBe(0);

    const buttons = renderer.root.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Button'
    );
    expect(buttons.length).toBe(1);
    const button = buttons[0];
    if (!button) {
      throw new Error('expected a Retry Button');
    }
    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });
    expect(refetch).toHaveBeenCalled();
  });

  it('shows the retry CTA instead of the on-device claim when loading the user fails', () => {
    // The device's on-device support is not a substitute for the account read:
    // with the account unreachable the row must not claim "On device", it must
    // surface the retryable error and its Retry (vr1 e1 device repro: the
    // on-device branch shadowed this one).
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    const refetch = vi.fn();
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: undefined,
      email: 'a@b.c',
      isLoading: false,
      isError: true,
      isFetchError: true,
      refetch,
    });
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Could not load your transcription setting.');
    expect(texts).not.toContain('On device');
    expect(findSwitches(renderer.root).length).toBe(0);

    const buttons = renderer.root.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Button'
    );
    expect(buttons.length).toBe(1);
    const button = buttons[0];
    if (!button) {
      throw new Error('expected a Retry Button');
    }
    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });
    expect(refetch).toHaveBeenCalled();
  });

  it('shows the loading placeholder instead of the on-device claim while the user loads', () => {
    // Same precedence while the account read is still in flight: the row waits
    // for it before claiming an on-device destination.
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: undefined,
      email: 'a@b.c',
      isLoading: true,
      isError: false,
      isFetchError: false,
      refetch: vi.fn(),
    });
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Loading…');
    expect(texts).not.toContain('On device');
    expect(findSwitches(renderer.root).length).toBe(0);
  });

  it('shows the retry CTA instead of a cached on-device claim when the account refetch fails', () => {
    // Offline with a warm read cache: the identity is still cached, so the
    // hook's `isError` stays false, but the latest account fetch failed. The
    // row must not present the cached destination as current — it shows the
    // retryable error and its Retry (vr1 e1 device repro: the API killed after
    // the state was restored left the row on "On device").
    voiceInputControllerMock.supportsOnDevice.mockReturnValue(true);
    const refetch = vi.fn();
    useCurrentUserIdMock.useCurrentUserId.mockReturnValue({
      userId: 'u1',
      email: 'a@b.c',
      isLoading: false,
      isError: false,
      isFetchError: true,
      refetch,
    });
    const renderer = mountVoiceControl();

    const texts = findTextStrings(renderer.root);
    expect(texts).toContain('Could not load your transcription setting.');
    expect(texts).not.toContain('On device');
    expect(findSwitches(renderer.root).length).toBe(0);

    const buttons = renderer.root.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Button'
    );
    expect(buttons.length).toBe(1);
    const button = buttons[0];
    if (!button) {
      throw new Error('expected a Retry Button');
    }
    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });
    expect(refetch).toHaveBeenCalled();
  });
});
