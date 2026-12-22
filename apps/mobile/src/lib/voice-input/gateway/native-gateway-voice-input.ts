import { AudioModule, AudioQuality, RecordingPresets, setAudioModeAsync } from 'expo-audio';
import { File } from 'expo-file-system';
import * as SecureStore from '@/lib/auth/secure-store';

import { gatewayAccessToken } from '@/lib/auth/uts-api';
import { fetchTranscriptionModels } from '@/lib/hooks/use-transcription-models';
import { organizationIdFromStoredSelection } from '@/lib/organization-selection-value';
import { ProtectedDataUnavailableError } from '@/lib/protected-data';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { createGatewayVoiceInputEngine, type GatewayRecorder } from './gateway-voice-input-engine';
import { persistFirstTranscriptionModel } from './gateway-transcription-model-selection';
import {
  type GatewayTranscriptionModel,
  readGatewayTranscriptionModel,
  whenGatewayTranscriptionModelLoaded,
} from './gateway-transcription-preference';

const HIGH_QUALITY = RecordingPresets.HIGH_QUALITY;

/** The organization scope the voice flow reads and uploads under; null is personal. */
async function readStoredOrganizationId(): Promise<string | null> {
  const value = await SecureStore.getItemAsync(ORGANIZATION_STORAGE_KEY);
  return organizationIdFromStoredSelection(value);
}

/**
 * The model the gateway engine transcribes with: the stored choice, else the
 * first model the gateway catalogue offers (persisted so it survives launches
 * even when the user never opens the settings page), else null. A catalogue
 * that cannot be reached reads as "no model", which surfaces the actionable
 * picker message on the first dictation instead of an upload that must fail.
 */
export async function resolveGatewayTranscriptionModelId(): Promise<GatewayTranscriptionModel | null> {
  // Wait for the persisted-model read before treating null as "never chose
  // one": a cold start reports null until SecureStore settles, and persisting
  // the fallback first would mark the store dirty and discard the choice.
  await whenGatewayTranscriptionModelLoaded();
  const stored = readGatewayTranscriptionModel();
  if (stored !== null) {
    return stored;
  }
  try {
    // Scope the catalogue read to the selected organization: the upload that
    // follows carries the same organization header, so an unscoped default
    // could pick a model the scoped upload then rejects.
    const organizationId = await readStoredOrganizationId();
    const models = await fetchTranscriptionModels(organizationId ?? undefined);
    return persistFirstTranscriptionModel(models);
  } catch {
    return null;
  }
}

/**
 * The recorder is constructed with the preset's common keys only and receives
 * the full preset at prepare time: expo-audio installs a cross-platform shim
 * on `AudioRecorder.prototype.prepareToRecordAsync` (its internal
 * `createRecordingOptions`, not exported) that flattens the shared
 * `RecordingPresets` shape — common keys plus the active platform's `ios` or
 * `android` record — before the native call, identically on both platforms.
 * The one constructor asymmetry is `audioQuality`: the iOS deserializer
 * requires it top-level when constructing `AudioRecorder` (an iOS-only
 * field with no Android equivalent — the Android record converter ignores the
 * unknown key). Its value only configures the transient pre-prepare recorder;
 * the prepare call rebuilds the recorder from the preset's real platform
 * record.
 */
// The type is intentionally inferred: the native constructor takes the
// flattened options shape, whose top-level `audioQuality` the exported
// `RecordingOptions` type keeps nested under `ios` only.
const RECORDER_BOOTSTRAP_OPTIONS = {
  extension: HIGH_QUALITY.extension,
  sampleRate: HIGH_QUALITY.sampleRate,
  numberOfChannels: HIGH_QUALITY.numberOfChannels,
  bitRate: HIGH_QUALITY.bitRate,
  isMeteringEnabled: HIGH_QUALITY.isMeteringEnabled ?? false,
  audioQuality: AudioQuality.MAX,
};

/**
 * The gateway half of the voice-input native binding: expo-audio's recorder,
 * the transcription client, and the persisted preference/auth reads, wired
 * into the engine. expo-audio 57 exports recording only through the
 * `useAudioRecorder` hook, but the hook is a thin wrapper over the
 * constructible `AudioModule.AudioRecorder` shared object — so the engine gets
 * an imperative factory here (with explicit `release()`) and no React provider
 * is needed at the app root.
 */
export const gatewayVoiceInputNative = createGatewayVoiceInputEngine({
  setAudioMode: async mode => {
    // expo-audio's iOS validation (AudioUtils.validateAudioMode) throws
    // InvalidAudioModeException when allowsRecording is set while the stored
    // playsInSilentMode is false — and the native default is false. Pair the
    // two here so the gateway recorder can actually record on iOS; the field
    // is iOS-only and Android ignores it.
    await setAudioModeAsync({ ...mode, playsInSilentMode: true });
  },
  createRecorder: (): GatewayRecorder => {
    const recorder = new AudioModule.AudioRecorder(RECORDER_BOOTSTRAP_OPTIONS);
    return {
      get uri(): string | null {
        return recorder.uri;
      },
      prepareToRecordAsync: async () => {
        await recorder.prepareToRecordAsync(HIGH_QUALITY);
      },
      record: () => {
        recorder.record();
      },
      stop: async () => {
        await recorder.stop();
      },
      release: () => {
        recorder.release();
      },
    };
  },
  readModelId: resolveGatewayTranscriptionModelId,
  readAuthToken: async () => {
    try {
      return await gatewayAccessToken();
    } catch (error) {
      // A locked keychain is not a signed-out account: let the engine report a retryable client
      // failure instead of prompting the person to sign in.
      if (error instanceof ProtectedDataUnavailableError) {
        throw error;
      }
      return null;
    }
  },
  readOrganizationId: readStoredOrganizationId,
  deleteRecording: (uri: string) => {
    // `release()` frees the native object, not the file: delete the recording
    // so dictation does not accumulate audio on disk. The modern File API
    // deletes synchronously; a missing file is a no-op.
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  },
});
