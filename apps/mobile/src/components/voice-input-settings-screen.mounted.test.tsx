/* eslint-disable max-lines -- this harness mocks every native module and covers the switch, model states, language states, and settings search. */
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import {
  expectGatewaySwitchState,
  findConfigureRow,
  findQueryErrors,
  findTexts,
  mountVoiceInputSettingsScreen,
  unmountVoiceInputSettingsScreen,
} from '@/components/voice-input-settings-screen.test-helpers';
import { expectRenderedSettingsTargets } from '@/test/settings-search-targets';

type SelectionStatus = 'off' | 'loading' | 'error' | 'empty' | 'unavailable' | 'ready';
type SelectionState = {
  status: SelectionStatus;
  model: { id: string; name: string } | null;
  models: { id: string; name: string }[];
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => void;
};

function emptySelection(): SelectionState {
  return {
    status: 'off',
    model: null,
    models: [],
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  };
}

const push = vi.hoisted(() => vi.fn());
const gatewayTranscription = vi.hoisted(() => ({
  enabled: false,
  hasLoaded: true,
  setEnabled: vi.fn(),
}));
const selection = vi.hoisted(() => ({ current: emptySelection() }));
const selectionArgs = vi.hoisted(() => ({ organizationId: undefined as string | undefined }));
const organization = vi.hoisted(() => ({ organizationId: 'org-1' as string | null }));
const voiceLanguage = vi.hoisted(() => ({ chosen: null as string | null, loaded: true }));
const deviceLanguage = vi.hoisted(() => ({
  current: {
    languages: [] as string[],
    isLoading: false,
    isError: false,
    refetch: vi.fn<() => void>(),
  },
}));
const useVoiceRecognitionLanguages = vi.hoisted(() => vi.fn());

vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Switch: 'Switch',
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push }) }));
// `openModelPicker` takes the screen's guarded push (this file's spy).
vi.mock('@/lib/hooks/use-single-push-route', () => ({ useSinglePushRoute: () => push }));
vi.mock('@/components/ui/icons', () => ({
  Cpu: 'Cpu',
  Globe: 'Globe',
  Mic: 'Mic',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: 'ScrollView',
  SettingsTarget: 'SettingsTarget',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/voice-test-field', () => ({ VoiceTestField: 'VoiceTestField' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ secondaryForeground: '#000000', mutedForeground: '#000000' }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: organization.organizationId }),
}));
// The real module resolves endonyms through `@/i18n/resolve-language`, which
// imports the native localization/recognition modules; stub the native edges
// so the row's display name runs for real without the device services.
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
}));
vi.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: { getSupportedLocales: vi.fn() },
}));
vi.mock('@/lib/voice-input/voice-input-language-preference', () => ({
  useVoiceInputLanguage: () => voiceLanguage.chosen,
  useVoiceInputLanguageLoaded: () => voiceLanguage.loaded,
}));
vi.mock('@/lib/voice-input/gateway/gateway-transcription-preference', () => ({
  useGatewayTranscriptionPreference: () => ({
    gatewayTranscriptionEnabled: gatewayTranscription.enabled,
    hasLoaded: gatewayTranscription.hasLoaded,
    setGatewayTranscriptionEnabled: gatewayTranscription.setEnabled,
  }),
}));
vi.mock('@/lib/voice-input/gateway/gateway-transcription-model-selection', () => ({
  useGatewayTranscriptionModelSelection: (organizationId?: string) => {
    selectionArgs.organizationId = organizationId;
    return selection.current;
  },
}));
vi.mock('@/lib/voice-input/use-voice-recognition-languages', () => ({
  useVoiceRecognitionLanguages,
}));

const MODELS = [
  { id: 'kilo/whisper-large-v3', name: 'Whisper Large v3' },
  { id: 'openai/gpt-4o-mini-transcribe', name: 'GPT-4o Mini Transcribe' },
];

type LanguageCase = {
  name: string;
  chosen: string | null;
  loaded: boolean;
  gatewayEnabled: boolean;
  gatewayLoaded: boolean;
  deviceState: Partial<{ languages: string[]; isLoading: boolean; isError: boolean }>;
  subtitle: string;
  disabled: boolean;
  fetched: boolean;
};

const LANGUAGE_CASES: LanguageCase[] = [
  {
    name: 'automatic',
    chosen: null,
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: 'Automatic',
    disabled: false,
    fetched: false,
  },
  {
    name: 'language preference loading',
    chosen: 'de-DE',
    loaded: false,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: 'Loading…',
    disabled: true,
    fetched: false,
  },
  {
    name: 'gateway Deutsch',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: true,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: 'Deutsch',
    disabled: false,
    fetched: false,
  },
  {
    name: 'gateway cmn-Hans-CN',
    chosen: 'cmn-Hans-CN',
    loaded: true,
    gatewayEnabled: true,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: '简体中文',
    disabled: false,
    fetched: false,
  },
  {
    name: 'gateway unmatched tag',
    chosen: 'tl-PH',
    loaded: true,
    gatewayEnabled: true,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: 'Automatic',
    disabled: false,
    fetched: false,
  },
  {
    name: 'gateway preference loading',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: true,
    gatewayLoaded: false,
    deviceState: {},
    subtitle: 'Loading…',
    disabled: true,
    fetched: false,
  },
  {
    name: 'device Deutsch',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: {},
    subtitle: 'Deutsch',
    disabled: false,
    fetched: true,
  },
  {
    name: 'device cmn-Hans-CN',
    chosen: 'cmn-Hans-CN',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { languages: ['zh-CN'] },
    subtitle: '简体中文',
    disabled: false,
    fetched: true,
  },
  {
    name: 'device zh-Hant reconciled',
    chosen: 'zh-Hant',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { languages: ['zh-CN'] },
    subtitle: '简体中文',
    disabled: false,
    fetched: true,
  },
  {
    name: 'device unmatched tag',
    chosen: 'fil-PH',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { languages: ['en-US'] },
    subtitle: 'Automatic',
    disabled: false,
    fetched: true,
  },
  {
    name: 'device probe loading',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { isLoading: true },
    subtitle: 'Loading…',
    disabled: true,
    fetched: true,
  },
  {
    name: 'device probe error',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { isError: true },
    subtitle: 'Deutsch',
    disabled: false,
    fetched: true,
  },
  {
    name: 'device probe empty',
    chosen: 'de-DE',
    loaded: true,
    gatewayEnabled: false,
    gatewayLoaded: true,
    deviceState: { languages: [] },
    subtitle: 'Deutsch',
    disabled: false,
    fetched: true,
  },
];

function setSelection(patch: Partial<SelectionState>): void {
  selection.current = { ...selection.current, ...patch };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  gatewayTranscription.enabled = false;
  gatewayTranscription.hasLoaded = true;
  organization.organizationId = 'org-1';
  selectionArgs.organizationId = undefined;
  voiceLanguage.chosen = null;
  voiceLanguage.loaded = true;
  deviceLanguage.current = {
    languages: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn<() => void>(),
  };
  useVoiceRecognitionLanguages.mockImplementation(() => deviceLanguage.current);
  selection.current = emptySelection();
});
afterEach(() => {
  unmountVoiceInputSettingsScreen();
});

describe('VoiceInputSettingsScreen', () => {
  it('renders the gateway transcription switch and its title and subtitle', async () => {
    const renderer = await mountVoiceInputSettingsScreen();

    expectGatewaySwitchState(renderer, { checked: false, disabled: false });

    const texts = findTexts(renderer);
    expect(texts).toContain('Gateway transcription');
    expect(texts).toContain(
      "Transcribe voice input with a Kilo gateway model instead of the device's speech recognition. Your recording is sent to the Kilo gateway."
    );
  });

  it('scopes the model catalogue read to the selected organization', async () => {
    organization.organizationId = 'org-42';
    await mountVoiceInputSettingsScreen();

    expect(selectionArgs.organizationId).toBe('org-42');
  });

  it('reads the catalogue unscoped for a personal account', async () => {
    organization.organizationId = null;
    await mountVoiceInputSettingsScreen();

    expect(selectionArgs.organizationId).toBeUndefined();
  });

  it.each([
    {
      state: { status: 'off' as const, model: MODELS[0], models: MODELS },
      enabled: false,
      expected: { icon: 'Cpu', subtitle: 'None chosen', disabled: true },
    },
    {
      state: { status: 'loading' as const, isLoading: true },
      enabled: true,
      expected: { subtitle: 'Loading…', disabled: true },
    },
  ])(
    'disables the model row with its $expected.subtitle caption',
    async ({ state, enabled, expected }) => {
      // The catalogue is loaded for the off case, so the hook reports a model;
      // the off status must still win and keep the caption unset.
      gatewayTranscription.enabled = enabled;
      setSelection(state);
      const renderer = await mountVoiceInputSettingsScreen();

      expect(findConfigureRow(renderer, 'Transcription model').props).toMatchObject(expected);
      expect(findQueryErrors(renderer)).toHaveLength(0);
    }
  );

  it('shows the auto-selected model and opens the picker when ready', async () => {
    gatewayTranscription.enabled = true;
    setSelection({ status: 'ready', model: MODELS[0], models: MODELS });
    const renderer = await mountVoiceInputSettingsScreen();

    const row = findConfigureRow(renderer, 'Transcription model');
    expect(row.props).toMatchObject({ subtitle: 'Whisper Large v3', disabled: false });

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/transcription-model-picker');
  });

  it('keeps an unavailable stored model, opens the picker, and shows the notice with no retry', async () => {
    gatewayTranscription.enabled = true;
    setSelection({ status: 'unavailable', model: MODELS[0], models: MODELS });
    const renderer = await mountVoiceInputSettingsScreen();

    const row = findConfigureRow(renderer, 'Transcription model');
    expect(row.props).toMatchObject({ subtitle: 'Whisper Large v3', disabled: false });

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/transcription-model-picker');

    expect(findTexts(renderer)).toContain(
      'This model is no longer offered. Tap Transcription model to choose another.'
    );
    // The dictation error copy sends the reader to Preferences, where this
    // screen already is; only the row-pointing notice renders here.
    expect(findTexts(renderer)).not.toContain(
      "This transcription model isn't available. Pick another one in Preferences."
    );
    // A retry cannot restore a dropped model, so no error state/retry renders.
    expect(findQueryErrors(renderer)).toHaveLength(0);
    expect(findTexts(renderer)).not.toContain('Retry');
  });

  it('shows the error state with a working retry and keeps the switch enabled', async () => {
    gatewayTranscription.enabled = true;
    const refetch = vi.fn<() => void>();
    setSelection({ status: 'error', isLoading: false, isError: true, refetch });
    const renderer = await mountVoiceInputSettingsScreen();

    // The row is disabled and carries no failure copy: the state block below is
    // the single message, so the same failure is never read twice.
    expect(findConfigureRow(renderer, 'Transcription model').props).toMatchObject({
      subtitle: '—',
      disabled: true,
    });
    expectGatewaySwitchState(renderer, { disabled: false });

    const [errorState] = findQueryErrors(renderer);
    if (!errorState) {
      throw new Error('QueryError not found');
    }
    expect(errorState.props).toMatchObject({
      variant: 'server',
      placement: 'top',
      title: "Couldn't load transcription models.",
    });
    act(() => {
      (errorState.props.onRetry as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('shows the empty state with a working retry and keeps the switch enabled', async () => {
    gatewayTranscription.enabled = true;
    const refetch = vi.fn<() => void>();
    setSelection({ status: 'empty', isLoading: false, isError: false, models: [], refetch });
    const renderer = await mountVoiceInputSettingsScreen();

    // The row is disabled and carries no failure copy: the state block below is
    // the single message, so the same failure is never read twice.
    expect(findConfigureRow(renderer, 'Transcription model').props).toMatchObject({
      subtitle: '—',
      disabled: true,
    });
    expectGatewaySwitchState(renderer, { disabled: false });

    const [emptyState] = findQueryErrors(renderer);
    if (!emptyState) {
      throw new Error('QueryError not found');
    }
    expect(emptyState.props).toMatchObject({
      placement: 'top',
      title: 'No transcription models',
      message: 'The gateway offers no transcription models right now.',
    });
    act(() => {
      (emptyState.props.onRetry as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it.each(['ready', 'unavailable'] as const)(
    'never renders the empty caption while enabled with a non-empty list (%s)',
    async status => {
      gatewayTranscription.enabled = true;
      setSelection({ status, model: MODELS[0], models: MODELS });
      const renderer = await mountVoiceInputSettingsScreen();

      expect(findTexts(renderer)).not.toContain('None chosen');
    }
  );

  it('keeps the gateway switch disabled until the preference has loaded', async () => {
    gatewayTranscription.hasLoaded = false;
    const renderer = await mountVoiceInputSettingsScreen();

    expectGatewaySwitchState(renderer, { disabled: true });
  });

  // The row mirrors the picker's active-mode selection. Android's speech
  // service stores `cmn-Hans-CN`; device mode maps it onto the fetched locale
  // list, and an unmatched or stored-only tag shows Automatic.
  it.each(LANGUAGE_CASES)(
    'reconciles the language row for $name',
    async ({
      chosen,
      loaded,
      gatewayEnabled,
      gatewayLoaded,
      deviceState,
      subtitle,
      disabled,
      fetched,
    }) => {
      voiceLanguage.chosen = chosen;
      voiceLanguage.loaded = loaded;
      gatewayTranscription.enabled = gatewayEnabled;
      gatewayTranscription.hasLoaded = gatewayLoaded;
      deviceLanguage.current = { ...deviceLanguage.current, ...deviceState };
      const renderer = await mountVoiceInputSettingsScreen();

      const row = findConfigureRow(renderer, 'Language');
      expect(row.props).toMatchObject({ icon: 'Globe', subtitle, disabled });
      if (fetched) {
        expect(useVoiceRecognitionLanguages).toHaveBeenCalled();
      } else {
        expect(useVoiceRecognitionLanguages).not.toHaveBeenCalled();
      }
      if (chosen === null) {
        act(() => {
          (row.props.onPress as () => void)();
        });
        expect(push).toHaveBeenCalledWith('/(app)/voice-language-picker');
      }
    }
  );

  it('renders the voice testing field below the model states', async () => {
    const renderer = await mountVoiceInputSettingsScreen();

    const fields = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'VoiceTestField'
    );
    expect(fields).toHaveLength(1);
  });

  it('insets the scroll content and persists taps on the test-field controls', async () => {
    const renderer = await mountVoiceInputSettingsScreen();

    const [scroll] = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'ScrollView'
    );
    if (!scroll) {
      throw new Error('ScrollView not found');
    }
    // The test field sits at the bottom of the content. The native iOS inset
    // reserves the IME and reveals the focused field, as AGENTS.md requires of
    // an input screen; the shared scroll view lets the native inset own the
    // keyboard for callers that set this, so it is reserved once.
    expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(true);
    // With the keyboard up, the default ('never') spends the first tap on the
    // Clear control dismissing the keyboard, so the text survives the tap
    // (e3, 2026-09-12). 'handled' hands the tap to the control itself.
    expect(scroll.props.keyboardShouldPersistTaps).toBe('handled');
  });

  it('renders a search target for every indexed Voice input row', async () => {
    expectRenderedSettingsTargets(
      await mountVoiceInputSettingsScreen(),
      '/(app)/(tabs)/(3_profile)/voice-input'
    );
  });
});
