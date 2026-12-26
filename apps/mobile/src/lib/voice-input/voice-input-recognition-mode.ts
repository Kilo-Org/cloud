import { type VoiceInputEngineName } from './voice-input-engine-mode';
import { type VoiceNetworkConsent } from './voice-network-consent';

/**
 * How a start attempt runs once the engine is the OS recogniser and the
 * resolved language has been checked. `on-device` needs both service support
 * and the language's installed offline model; `network` needs granted consent;
 * `blocked` waits for the consent disclosure.
 */
export type VoiceInputRecognitionMode = 'on-device' | 'network' | 'blocked';

/**
 * The transcription state a privacy review may claim. `gateway` means every
 * dictation is sent through the Kilo gateway; `on-device` means dictation
 * stays local; `online` means dictation needs the per-user network consent
 * and sends the recording to the OS recognition provider; `loading` means the
 * on-device language-model probe has not resolved yet.
 */
export type VoiceInputPrivacyClaim = 'gateway' | 'on-device' | 'online' | 'loading';

type VoiceInputRoutingInputBase = {
  engine: VoiceInputEngineName;
  serviceSupportsOnDevice: boolean;
  consent: VoiceNetworkConsent;
};

/**
 * The engine and recognition routing for a session, with the privacy claim
 * derived from the same decision so the privacy row, the start flow, and
 * language reconciliation cannot drift apart.
 */
export type VoiceInputGatewayRoutingDecision = {
  engine: 'gateway';
  status: 'ready';
  privacyClaim: 'gateway';
  recognitionMode: 'network';
  requiresOnDeviceRecognition: false;
};

export type VoiceInputOsReadyRoutingDecision = {
  engine: 'os';
  status: 'ready';
  privacyClaim: 'on-device' | 'online';
  recognitionMode: VoiceInputRecognitionMode;
  requiresOnDeviceRecognition: boolean;
  onDeviceSupport: 'available' | 'model-missing' | 'unsupported';
};

export type VoiceInputLoadingRoutingDecision = {
  engine: 'os';
  status: 'loading';
  privacyClaim: 'loading';
};

export type VoiceInputReadyRoutingDecision =
  | VoiceInputGatewayRoutingDecision
  | VoiceInputOsReadyRoutingDecision;

export type VoiceInputRoutingDecision =
  | VoiceInputReadyRoutingDecision
  | VoiceInputLoadingRoutingDecision;

type VoiceInputRoutingInputs = VoiceInputRoutingInputBase & {
  /**
   * Whether the resolved language has its offline model installed. `null`
   * means the per-language probe for a supported service has not resolved
   * yet; callers that have awaited the probe pass a boolean.
   */
  languageInstalledOnDevice: boolean | null;
};

/**
 * Resolve the single routing decision every voice-input surface consumes.
 *
 * Gateway mode owns the session while enabled: it claims the gateway and
 * starts network recognition without consulting the OS on-device state or
 * network consent. With the OS engine, on-device recognition is selected only
 * when the recognition service supports it AND the resolved language's offline
 * model is installed — `requiresOnDeviceRecognition` for a model-less language
 * fails on every start — and it takes precedence over consent. A pending
 * language probe reports `loading` instead of making a privacy claim, while
 * gateway mode and services without on-device support resolve immediately.
 * Without usable on-device recognition, network recognition requires granted
 * consent and otherwise blocks until the user decides.
 */
export function resolveVoiceInputRouting(
  inputs: VoiceInputRoutingInputs & { engine: 'gateway'; languageInstalledOnDevice: boolean | null }
): VoiceInputGatewayRoutingDecision;
export function resolveVoiceInputRouting(
  inputs: VoiceInputRoutingInputs & { engine: 'os'; languageInstalledOnDevice: boolean }
): VoiceInputOsReadyRoutingDecision;
export function resolveVoiceInputRouting(
  inputs: VoiceInputRoutingInputs & { engine: 'os' }
): VoiceInputOsReadyRoutingDecision | VoiceInputLoadingRoutingDecision;
export function resolveVoiceInputRouting(
  inputs: VoiceInputRoutingInputs
): VoiceInputRoutingDecision;
export function resolveVoiceInputRouting({
  engine,
  serviceSupportsOnDevice,
  languageInstalledOnDevice,
  consent,
}: VoiceInputRoutingInputs): VoiceInputRoutingDecision {
  if (engine === 'gateway') {
    return {
      engine: 'gateway',
      status: 'ready',
      privacyClaim: 'gateway',
      recognitionMode: 'network',
      requiresOnDeviceRecognition: false,
    };
  }

  if (!serviceSupportsOnDevice) {
    return {
      engine: 'os',
      status: 'ready',
      privacyClaim: 'online',
      recognitionMode: consent === 'granted' ? 'network' : 'blocked',
      requiresOnDeviceRecognition: false,
      onDeviceSupport: 'unsupported',
    };
  }

  if (languageInstalledOnDevice === null) {
    return {
      engine: 'os',
      status: 'loading',
      privacyClaim: 'loading',
    };
  }

  if (languageInstalledOnDevice) {
    return {
      engine: 'os',
      status: 'ready',
      privacyClaim: 'on-device',
      recognitionMode: 'on-device',
      requiresOnDeviceRecognition: true,
      onDeviceSupport: 'available',
    };
  }

  return {
    engine: 'os',
    status: 'ready',
    privacyClaim: 'online',
    recognitionMode: consent === 'granted' ? 'network' : 'blocked',
    requiresOnDeviceRecognition: false,
    onDeviceSupport: 'model-missing',
  };
}
