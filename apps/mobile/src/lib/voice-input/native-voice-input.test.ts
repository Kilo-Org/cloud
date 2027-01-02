import { beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayPreference = vi.hoisted(() => {
  let enabled = false;
  const listeners = new Set<() => void>();
  return {
    listeners,
    reset(): void {
      enabled = false;
      listeners.clear();
    },
    isGatewayTranscriptionEnabled: vi.fn(() => enabled),
    subscribeToGatewayTranscriptionEnabled: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    setEnabled(next: boolean): void {
      enabled = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

const controller = vi.hoisted(() => ({
  abortEngine: vi.fn(),
  refreshAvailability: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-speech-recognition', () => ({ ExpoSpeechRecognitionModule: {} }));
vi.mock('./gateway/gateway-transcription-preference', () => gatewayPreference);
vi.mock('./gateway/native-gateway-voice-input', () => ({ gatewayVoiceInputNative: {} }));
vi.mock('./os-voice-input-native', () => ({
  createOsVoiceInputNative: vi.fn(() => ({})),
}));
vi.mock('./voice-input-engine-mode', () => ({
  resolveVoiceInputEngineName: (enabled: boolean) => (enabled ? 'gateway' : 'os'),
}));
vi.mock('./voice-input-controller', () => ({
  createVoiceInputController: vi.fn(() => controller),
}));

async function loadNativeVoiceInput(): Promise<void> {
  await import('./native-voice-input');
}

describe('native voice input gateway preference binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    gatewayPreference.reset();
    gatewayPreference.isGatewayTranscriptionEnabled.mockClear();
    gatewayPreference.subscribeToGatewayTranscriptionEnabled.mockClear();
  });

  it('aborts gateway recording when gateway transcription is disabled', async () => {
    await loadNativeVoiceInput();
    gatewayPreference.setEnabled(true);
    controller.abortEngine.mockClear();

    gatewayPreference.setEnabled(false);

    expect(controller.refreshAvailability).toHaveBeenCalled();
    expect(controller.abortEngine).toHaveBeenCalledWith('gateway');
  });

  it('leaves recording alone when gateway transcription stays enabled', async () => {
    await loadNativeVoiceInput();

    gatewayPreference.setEnabled(true);

    expect(controller.refreshAvailability).toHaveBeenCalled();
    expect(controller.abortEngine).not.toHaveBeenCalled();
  });
});
