/* eslint-disable max-classes-per-file -- the File mock sits beside the FakeAudioRecorder mock in one suite. */
/* eslint-disable require-await, @typescript-eslint/require-await -- the binding's fakes resolve immediately, so they settle without await */
import { setAudioModeAsync } from 'expo-audio';
import * as SecureStore from 'expo-secure-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeOrganizationSelection } from '@/lib/organization-selection-storage';
import { ProtectedDataUnavailableError } from '@/lib/protected-data';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import {
  gatewayVoiceInputNative,
  resolveGatewayTranscriptionModelId,
} from './native-gateway-voice-input';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('expo-file-system', () => ({
  UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  File: class {
    uri: string;
    constructor(uri: string) {
      this.uri = uri;
    }
  },
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (): Promise<string | null> => null),
  setItemAsync: vi.fn(async (): Promise<void> => undefined),
  deleteItemAsync: vi.fn(async (): Promise<void> => undefined),
}));
const storedModel = vi.hoisted(() => ({ current: null as { id: string; name: string } | null }));
const writeTranscriptionModel = vi.hoisted(() =>
  vi.fn<(model: { id: string; name: string } | null) => void>()
);
const modelLoad = vi.hoisted(() => ({ whenLoaded: vi.fn(async (): Promise<void> => undefined) }));
vi.mock('./gateway-transcription-preference', () => ({
  readGatewayTranscriptionModel: vi.fn(() => storedModel.current),
  writeGatewayTranscriptionModel: writeTranscriptionModel,
  whenGatewayTranscriptionModelLoaded: modelLoad.whenLoaded,
}));
const transcriptionModels = vi.hoisted(() => ({
  fetchTranscriptionModels: vi.fn(async (): Promise<{ id: string; name: string }[]> => []),
}));
vi.mock('@/lib/hooks/use-transcription-models', () => ({
  fetchTranscriptionModels: transcriptionModels.fetchTranscriptionModels,
  useTranscriptionModels: vi.fn(),
}));
const gatewayAuth = vi.hoisted(() => ({ gatewayAccessToken: vi.fn<() => Promise<string>>() }));
vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken: gatewayAuth.gatewayAccessToken,
}));

const platformMock = vi.hoisted(() => ({ OS: 'ios' as string }));
vi.mock('react-native', () => ({ Platform: platformMock }));

/** The full nested preset the binding hands to `prepareToRecordAsync`. */
const HIGH_QUALITY = vi.hoisted(() => ({
  extension: '.m4a',
  sampleRate: 44_100,
  numberOfChannels: 2,
  bitRate: 128_000,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: { outputFormat: 'aac ', audioQuality: 127, linearPCMBitDepth: 16 },
  web: { mimeType: 'audio/webm', bitsPerSecond: 128_000 },
}));

/** Options handed to each `new AudioModule.AudioRecorder(...)` plus the receiver. */
const recorderBox = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  instances: [] as { preparedWith: unknown }[],
}));

// Mirrors the real expo-audio 57 surface: the native `AudioRecorder`
// constructor takes flattened options, and the package installs a shim on
// `AudioRecorder.prototype.prepareToRecordAsync` that flattens the shared
// nested preset per platform before the native prepare call.
vi.mock('expo-audio', () => {
  class FakeAudioRecorder {
    uri: string | null = null;
    stopped = false;
    released = false;
    preparedWith: unknown = null;
    constructor(options: Record<string, unknown>) {
      recorderBox.calls.push(options);
      recorderBox.instances.push(this);
    }
    async prepareToRecordAsync(options?: Record<string, unknown>): Promise<void> {
      this.preparedWith = options ?? null;
    }
    record(): void {
      this.uri = 'file:///recordings/recording.m4a';
    }
    async stop(): Promise<void> {
      this.stopped = true;
    }
    release(): void {
      this.released = true;
    }
  }
  return {
    AudioModule: { AudioRecorder: FakeAudioRecorder },
    AudioQuality: { MAX: 127 },
    RecordingPresets: { HIGH_QUALITY },
    setAudioModeAsync: vi.fn(async (): Promise<void> => undefined),
    getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: false })),
    requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: false })),
  };
});

const START_OPTIONS = {
  continuous: false,
  interimResults: true,
  lang: 'en-US',
  maxAlternatives: 1,
  requiresOnDeviceRecognition: false,
} as const;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let storedResolve: (() => void) | undefined = undefined;
  const promise = new Promise<void>(resolve => {
    storedResolve = resolve;
  });
  return { promise, resolve: () => storedResolve?.() };
}

describe('gatewayVoiceInputNative recorder construction', () => {
  beforeEach(() => {
    recorderBox.calls.length = 0;
    recorderBox.instances.length = 0;
    platformMock.OS = 'ios';
  });

  afterEach(() => {
    // These cases only start a session. The engine keeps a segment rotation
    // armed until the session ends, so end it here; otherwise a rotation timer
    // outlives the test.
    gatewayVoiceInputNative.abort();
  });

  it('pairs allowsRecording with playsInSilentMode so expo-audio iOS accepts the recording mode', async () => {
    gatewayVoiceInputNative.start(START_OPTIONS);
    await vi.waitFor(() => {
      expect(vi.mocked(setAudioModeAsync)).toHaveBeenCalled();
    });

    expect(vi.mocked(setAudioModeAsync)).toHaveBeenCalledWith({
      allowsRecording: true,
      playsInSilentMode: true,
    });
  });

  it('constructs the recorder with the same shared options on iOS and Android', async () => {
    platformMock.OS = 'ios';
    gatewayVoiceInputNative.start(START_OPTIONS);
    await vi.waitFor(() => {
      expect(recorderBox.calls).toHaveLength(1);
    });

    platformMock.OS = 'android';
    gatewayVoiceInputNative.start(START_OPTIONS);
    await vi.waitFor(() => {
      expect(recorderBox.calls).toHaveLength(2);
    });

    expect(recorderBox.calls).toHaveLength(2);
    // One implementation for both platforms: the construction options are
    // byte-identical, no per-platform record is applied at construction.
    expect(recorderBox.calls[0]).toStrictEqual(recorderBox.calls[1]);
    const [options] = recorderBox.calls;
    expect(options).toStrictEqual({
      extension: '.m4a',
      sampleRate: 44_100,
      numberOfChannels: 2,
      bitRate: 128_000,
      isMeteringEnabled: false,
      audioQuality: 127,
    });
    expect(options).not.toHaveProperty('ios');
    expect(options).not.toHaveProperty('android');
    expect(options).not.toHaveProperty('web');
    expect(options).not.toHaveProperty('outputFormat');
  });

  it.each(['ios', 'android'] as const)(
    'hands the full nested preset to prepareToRecordAsync on %s, where the expo-audio shim flattens it',
    async os => {
      platformMock.OS = os;

      gatewayVoiceInputNative.start(START_OPTIONS);
      await vi.waitFor(() => {
        expect(recorderBox.instances).toHaveLength(1);
        expect(recorderBox.instances[0]?.preparedWith).toBe(HIGH_QUALITY);
      });

      // Identity: the binding passes the shared preset object through to the
      // shimmed prototype method, which applies the platform record on both.
      expect(recorderBox.instances[0]?.preparedWith).toBe(HIGH_QUALITY);
    }
  );
});

describe('resolveGatewayTranscriptionModelId', () => {
  beforeEach(() => {
    storedModel.current = null;
    transcriptionModels.fetchTranscriptionModels.mockReset();
    writeTranscriptionModel.mockReset();
    modelLoad.whenLoaded.mockReset();
    modelLoad.whenLoaded.mockImplementation(async () => undefined);
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
  });

  it('returns the stored model without reading the catalogue', async () => {
    storedModel.current = { id: 'stored-model', name: 'Stored Model' };

    await expect(resolveGatewayTranscriptionModelId()).resolves.toEqual(storedModel.current);
    expect(transcriptionModels.fetchTranscriptionModels).not.toHaveBeenCalled();
    expect(writeTranscriptionModel).not.toHaveBeenCalled();
  });

  it('scopes the catalogue read to the stored organization and treats the legacy Personal marker as personal', async () => {
    const orgModel = { id: 'org-model', name: 'Org Model' };
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce('org-42');
    transcriptionModels.fetchTranscriptionModels.mockResolvedValue([orgModel]);
    await expect(resolveGatewayTranscriptionModelId()).resolves.toEqual(orgModel);
    expect(transcriptionModels.fetchTranscriptionModels).toHaveBeenCalledWith('org-42');

    const personalModel = { id: 'personal-model', name: 'Personal Model' };
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key =>
      key === ORGANIZATION_PERSONAL_STORAGE_KEY ? 'personal' : null
    );
    transcriptionModels.fetchTranscriptionModels.mockResolvedValue([personalModel]);
    await expect(resolveGatewayTranscriptionModelId()).resolves.toEqual(personalModel);
    expect(transcriptionModels.fetchTranscriptionModels).toHaveBeenCalledWith(undefined);
  });

  it('waits for a queued organization switch before scoping the catalogue read', async () => {
    const stored = new Map<string, string>([[ORGANIZATION_STORAGE_KEY, 'org-previous']]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => stored.get(key) ?? null);
    const writeGate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      await writeGate.promise;
      stored.set(key, value);
    });
    const currentModel = { id: 'current-model', name: 'Current Model' };
    transcriptionModels.fetchTranscriptionModels.mockResolvedValue([currentModel]);

    const pendingWrite = writeOrganizationSelection('org-current', () => true);
    const pendingResolve = resolveGatewayTranscriptionModelId();
    await Promise.resolve();
    expect(transcriptionModels.fetchTranscriptionModels).not.toHaveBeenCalled();

    writeGate.resolve();
    await pendingWrite;

    await expect(pendingResolve).resolves.toEqual(currentModel);
    expect(transcriptionModels.fetchTranscriptionModels).toHaveBeenCalledWith('org-current');
  });

  it('falls back to the first catalogue entry and persists it when none is stored', async () => {
    transcriptionModels.fetchTranscriptionModels.mockResolvedValue([
      { id: 'first-model', name: 'First Model' },
      { id: 'second-model', name: 'Second Model' },
    ]);

    await expect(resolveGatewayTranscriptionModelId()).resolves.toEqual({
      id: 'first-model',
      name: 'First Model',
    });
    expect(writeTranscriptionModel).toHaveBeenCalledWith({
      id: 'first-model',
      name: 'First Model',
    });
  });

  it('awaits the stored-model read before falling back, so a cold start cannot overwrite an existing choice', async () => {
    const load = deferred();
    modelLoad.whenLoaded.mockReturnValueOnce(load.promise);
    transcriptionModels.fetchTranscriptionModels.mockResolvedValue([
      { id: 'first-model', name: 'First Model' },
    ]);
    storedModel.current = null;

    const pending = resolveGatewayTranscriptionModelId();

    // The disk read lands with the user's existing choice, then the store load
    // settles. The resolver must keep that choice, not persist the fallback.
    storedModel.current = { id: 'stored-model', name: 'Stored Model' };
    load.resolve();

    await expect(pending).resolves.toEqual({ id: 'stored-model', name: 'Stored Model' });
    expect(transcriptionModels.fetchTranscriptionModels).not.toHaveBeenCalled();
    expect(writeTranscriptionModel).not.toHaveBeenCalled();
  });

  it('reads an empty or unreachable catalogue as no model and writes nothing', async () => {
    transcriptionModels.fetchTranscriptionModels.mockResolvedValueOnce([]);
    await expect(resolveGatewayTranscriptionModelId()).resolves.toBeNull();
    transcriptionModels.fetchTranscriptionModels.mockRejectedValueOnce(new Error('offline'));
    await expect(resolveGatewayTranscriptionModelId()).resolves.toBeNull();
    expect(writeTranscriptionModel).not.toHaveBeenCalled();
  });
});

describe('gatewayVoiceInputNative auth token', () => {
  beforeEach(() => {
    recorderBox.calls.length = 0;
    recorderBox.instances.length = 0;
    storedModel.current = { id: 'stored-model', name: 'Stored Model' };
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    gatewayAuth.gatewayAccessToken.mockReset();
  });

  afterEach(() => {
    gatewayVoiceInputNative.abort();
  });

  it('reports a locked keychain as a retryable client error instead of prompting sign-in', async () => {
    gatewayAuth.gatewayAccessToken.mockRejectedValueOnce(new ProtectedDataUnavailableError());
    let started = false;
    const events: { event: string; payload: unknown }[] = [];
    const record = (event: string) => (payload: unknown) => {
      events.push({ event, payload });
    };
    const offStart = gatewayVoiceInputNative.addListener('start', () => {
      started = true;
    });
    const offError = gatewayVoiceInputNative.addListener('error', record('error'));
    const offEnd = gatewayVoiceInputNative.addListener('end', record('end'));

    try {
      gatewayVoiceInputNative.start(START_OPTIONS);
      await vi.waitFor(() => {
        expect(started).toBe(true);
      });
      gatewayVoiceInputNative.stop();
      await vi.waitFor(() => {
        expect(events.map(entry => entry.event)).toEqual(['error', 'end']);
      });

      expect(gatewayAuth.gatewayAccessToken).toHaveBeenCalledTimes(1);
      expect(events[0]?.payload).toMatchObject({ error: 'client' });
    } finally {
      offStart.remove();
      offError.remove();
      offEnd.remove();
    }
  });
});
