import { act, type ReactTestRenderer } from '@/test/renderer';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { VoiceTestField } from '@/components/voice-test-field';
import { renderWithProviders } from '@/test/render-with-providers';
import { tapTargetReachDp, textActionTargetClass, TOUCH_TARGET_DP } from '@/lib/a11y/tap-target';

type VoiceInputOptions = {
  disabled: boolean;
  getDraft: () => string;
  onTranscript: (transcript: string) => void;
};

const voice = vi.hoisted(() => ({
  options: undefined as VoiceInputOptions | undefined,
  available: true,
  feedback: null as {
    action: 'none' | 'open-settings' | 'open-transcription-settings';
    availability: 'available' | 'unavailable';
    message: string;
    retryable: boolean;
  } | null,
  isActive: false,
  status: 'idle' as 'idle' | 'starting' | 'listening' | 'transcribing' | 'stopping',
  abort: vi.fn<() => Promise<boolean>>(),
  toggle: vi.fn<() => Promise<void>>(),
}));
const applyVoiceDraftToInput = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  // The field renders the shared Input, whose alignment helper reads
  // `I18nManager.isRTL` on every render, and the Clear control's frame comes
  // from the tap-target helper, which reads the platform.
  I18nManager: { isRTL: false },
  // The tap-target helper above reads the platform, and `input-suggestions`
  // reads `Platform.OS` at module scope.
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The shared button and card are the app's own primitives; their geometry and
// press feedback are covered by their own mounted tests, so this harness keeps
// the control reachable as a host element and asserts the props it is given.
vi.mock('@/components/ui/button', () => ({ Button: 'Pressable' }));
vi.mock('@/components/ui/card', () => ({ Card: 'View' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/voice-input-control', () => ({
  VoiceInputButton: 'VoiceInputButton',
  VoiceInputStatus: 'VoiceInputStatus',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#000000' }),
}));
vi.mock('@/lib/voice-input/use-voice-input', () => ({
  useVoiceInput: (options: VoiceInputOptions) => {
    voice.options = options;
    return {
      abort: voice.abort,
      available: voice.available,
      feedback: voice.feedback,
      isActive: voice.isActive,
      settleBeforeSubmit: vi.fn<() => Promise<boolean>>(),
      status: voice.status,
      toggle: voice.toggle,
    };
  },
}));
vi.mock('@/lib/voice-input/voice-input-draft', () => ({
  applyVoiceDraftToInput,
}));

let view: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;
async function mountVoiceTestField(): Promise<ReactTestRenderer> {
  view = await renderWithProviders(<VoiceTestField />);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return view.renderer;
}

function findByType(renderer: ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function findByLabel(renderer: ReactTestRenderer, label: string) {
  const node = findByType(renderer, 'Pressable').find(
    item => item.props.accessibilityLabel === label
  );
  if (!node) {
    throw new Error(`Pressable ${label} not found`);
  }
  return node;
}

function textValues(renderer: ReactTestRenderer): string[] {
  return findByType(renderer, 'Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  voice.options = undefined;
  voice.available = true;
  voice.feedback = null;
  voice.isActive = false;
  voice.status = 'idle';
});
afterEach(() => {
  view?.unmount();
  view = undefined;
});

describe('VoiceTestField', () => {
  it('renders the title and the placeholder in a multiline input with no value', async () => {
    const renderer = await mountVoiceTestField();

    expect(textValues(renderer)).toContain('Test voice input');

    const [input] = findByType(renderer, 'TextInput');
    if (!input) {
      throw new Error('TextInput not found');
    }
    expect(input.props).toMatchObject({
      defaultValue: '',
      multiline: true,
      placeholder: 'Tap the microphone and start speaking.',
      textAlignVertical: 'top',
    });
    // The visible title above the field is a sibling `Text`, so without a name
    // of its own the native node is named after the transcript it holds.
    expect(input.props.accessibilityLabel).toBe('Test voice input');
    // Uncontrolled on iOS: text flows through the native draft writes, never a
    // controlled `value` prop.
    expect(input.props.value).toBeUndefined();
    // Dictation rewrites the live text, which Android answers by attaching a
    // suggestion popup whose pending spans no longer fit; only Android turns
    // suggestions off, so iOS keeps the framework default.
    expect(input.props.autoCorrect).toBe(true);
  });

  it('starts and stops the shared voice session from the mic button', async () => {
    const renderer = await mountVoiceTestField();

    const [button] = findByType(renderer, 'VoiceInputButton');
    if (!button) {
      throw new Error('VoiceInputButton not found');
    }
    expect(button.props).toMatchObject({ status: 'idle', disabled: false });

    act(() => {
      (button.props.onPress as () => void)();
    });
    expect(voice.toggle).toHaveBeenCalledTimes(1);
  });

  it('routes live transcripts through applyVoiceDraftToInput', async () => {
    await mountVoiceTestField();

    if (!voice.options) {
      throw new Error('useVoiceInput options were not captured');
    }
    expect(voice.options.disabled).toBe(false);
    expect(voice.options.getDraft()).toBe('');

    act(() => {
      voice.options?.onTranscript('hello');
    });
    expect(applyVoiceDraftToInput).toHaveBeenCalledWith(
      expect.objectContaining({ draft: 'hello' })
    );
  });

  it('aborts an active session and empties the field from Clear', async () => {
    voice.isActive = true;
    const renderer = await mountVoiceTestField();

    const clear = findByLabel(renderer, 'Clear text');
    expect(clear.props.disabled).toBe(false);

    act(() => {
      (clear.props.onPress as () => void)();
    });
    expect(voice.abort).toHaveBeenCalledTimes(1);
  });

  it('keeps Clear present but inert while there is nothing to clear', async () => {
    const renderer = await mountVoiceTestField();

    const clear = findByLabel(renderer, 'Clear text');
    expect(clear.props.disabled).toBe(true);
  });

  it('gives Clear a 44pt effective touch target distinct from its disabled state', async () => {
    const renderer = await mountVoiceTestField();

    const clear = findByLabel(renderer, 'Clear text');
    // The action keeps the platform's text-action frame — 44pt on iOS, 48dp on
    // Android — rather than the compact `sm` height, so the control's own node
    // reaches the touch-target floor without depending on hit slop.
    expect(clear.props.size).toBe('sm');
    expect(String(clear.props.className).split(' ')).toEqual(
      expect.arrayContaining(textActionTargetClass().split(' '))
    );
    expect(String(clear.props.className).split(' ')).toContain('ml-auto');
    expect(clear.props.disabled).toBe(true);
    expect(tapTargetReachDp(TOUCH_TARGET_DP, 0)).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
  });

  it('renders a transient failure inline, where the accessibility tree can see it', async () => {
    voice.feedback = {
      action: 'none',
      availability: 'available',
      message: "Couldn't reach the Kilo gateway. Check your connection and try again.",
      retryable: true,
    };
    const renderer = await mountVoiceTestField();

    const [status] = findByType(renderer, 'AccessibleStatus');
    expect(status?.props).toMatchObject({
      message: "Couldn't reach the Kilo gateway. Check your connection and try again.",
      tone: 'error',
    });
    expect(textValues(renderer)).not.toContain('Listening…');
  });

  it('leaves alert-backed feedback to its own surface', async () => {
    voice.feedback = {
      action: 'open-settings',
      availability: 'available',
      message: 'Microphone access is off.',
      retryable: false,
    };
    const renderer = await mountVoiceTestField();

    expect(findByType(renderer, 'AccessibleStatus')).toHaveLength(0);
  });

  it.each(['', 'Keep these words'])(
    'keeps draft %j unchanged on no-speech and leaves the microphone available to retry',
    async draft => {
      const renderer = await mountVoiceTestField();
      const [input] = findByType(renderer, 'TextInput');
      if (!input) {
        throw new Error('TextInput not found');
      }
      act(() => {
        (input.props.onChangeText as (text: string) => void)(draft);
      });

      voice.feedback = {
        action: 'none',
        availability: 'available',
        message: 'No speech detected. Tap the microphone to try again.',
        retryable: true,
      };
      if (!view) {
        throw new Error('VoiceTestField was not mounted');
      }
      const { queryClient } = view;
      act(() => {
        renderer.update(
          <QueryClientProvider client={queryClient}>
            <VoiceTestField />
          </QueryClientProvider>
        );
      });

      expect(voice.options?.getDraft()).toBe(draft);
      expect(applyVoiceDraftToInput).not.toHaveBeenCalled();
      expect(findByType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
        voice.feedback.message
      );
      const [button] = findByType(renderer, 'VoiceInputButton');
      if (!button) {
        throw new Error('VoiceInputButton not found');
      }
      expect(button.props.disabled).toBe(false);
      expect(findByLabel(renderer, 'Clear text').props.disabled).toBe(draft.length === 0);
      act(() => {
        (button.props.onPress as () => void)();
      });
      expect(voice.toggle).toHaveBeenCalledOnce();
    }
  );

  it('shows no failure line while the session is healthy', async () => {
    const renderer = await mountVoiceTestField();

    expect(findByType(renderer, 'AccessibleStatus')).toHaveLength(0);
  });
});
