import { describe, expect, it } from 'vitest';

import { type VoiceNetworkConsent } from './voice-network-consent';
import { resolveVoiceInputRouting } from './voice-input-recognition-mode';

describe('resolveVoiceInputRouting', () => {
  describe('gateway engine', () => {
    it('claims the gateway and routes to network regardless of on-device support, installed model, or consent', () => {
      for (const languageInstalledOnDevice of [true, false, null] as const) {
        expect(
          resolveVoiceInputRouting({
            engine: 'gateway',
            serviceSupportsOnDevice: true,
            languageInstalledOnDevice,
            consent: 'unset',
          })
        ).toEqual({
          engine: 'gateway',
          status: 'ready',
          privacyClaim: 'gateway',
          recognitionMode: 'network',
          requiresOnDeviceRecognition: false,
        });
      }
    });
  });

  describe('os engine', () => {
    const consents: VoiceNetworkConsent[] = ['granted', 'declined', 'unset'];

    it('claims on-device and requires on-device recognition only when the service supports it AND the resolved language has its offline model', () => {
      for (const consent of consents) {
        expect(
          resolveVoiceInputRouting({
            engine: 'os',
            serviceSupportsOnDevice: true,
            languageInstalledOnDevice: true,
            consent,
          })
        ).toEqual({
          engine: 'os',
          status: 'ready',
          privacyClaim: 'on-device',
          recognitionMode: 'on-device',
          requiresOnDeviceRecognition: true,
          onDeviceSupport: 'available',
        });
      }
    });

    it('falls back to online without claiming on-device when the service supports on-device but the language model is missing', () => {
      // Regression: the privacy row printed "On device" from the service-level
      // check alone, while the mic raised the online disclosure for the same
      // state (the language's offline model is not installed).
      expect(
        resolveVoiceInputRouting({
          engine: 'os',
          serviceSupportsOnDevice: true,
          languageInstalledOnDevice: false,
          consent: 'unset',
        })
      ).toEqual({
        engine: 'os',
        status: 'ready',
        privacyClaim: 'online',
        recognitionMode: 'blocked',
        requiresOnDeviceRecognition: false,
        onDeviceSupport: 'model-missing',
      });
    });

    it('is online when the service cannot recognize on-device at all, even if the language flag is installed', () => {
      expect(
        resolveVoiceInputRouting({
          engine: 'os',
          serviceSupportsOnDevice: false,
          languageInstalledOnDevice: true,
          consent: 'granted',
        })
      ).toEqual({
        engine: 'os',
        status: 'ready',
        privacyClaim: 'online',
        recognitionMode: 'network',
        requiresOnDeviceRecognition: false,
        onDeviceSupport: 'unsupported',
      });
    });

    it('reports loading while the language probe is pending for a supported service', () => {
      expect(
        resolveVoiceInputRouting({
          engine: 'os',
          serviceSupportsOnDevice: true,
          languageInstalledOnDevice: null,
          consent: 'unset',
        })
      ).toEqual({
        engine: 'os',
        status: 'loading',
        privacyClaim: 'loading',
      });
    });

    it('allows network recognition only on granted consent when on-device is unusable', () => {
      expect(
        resolveVoiceInputRouting({
          engine: 'os',
          serviceSupportsOnDevice: false,
          languageInstalledOnDevice: false,
          consent: 'granted',
        })
      ).toMatchObject({
        privacyClaim: 'online',
        recognitionMode: 'network',
        requiresOnDeviceRecognition: false,
      });
      for (const consent of ['unset', 'declined'] as const) {
        expect(
          resolveVoiceInputRouting({
            engine: 'os',
            serviceSupportsOnDevice: false,
            languageInstalledOnDevice: false,
            consent,
          })
        ).toMatchObject({
          privacyClaim: 'online',
          recognitionMode: 'blocked',
          requiresOnDeviceRecognition: false,
        });
      }
    });
  });
});
