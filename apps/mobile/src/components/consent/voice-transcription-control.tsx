import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { Button } from '@/components/ui/button';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useGatewayTranscriptionPreference } from '@/lib/voice-input/gateway/gateway-transcription-preference';
import { voiceInputController } from '@/lib/voice-input/native-voice-input';
import {
  useVoiceInputLanguage,
  useVoiceInputLanguageLoaded,
} from '@/lib/voice-input/voice-input-language-preference';
import {
  isVoiceInputLanguageInstalledOnDevice,
  resolveVoiceInputSessionLanguageTag,
} from '@/lib/voice-input/voice-input-language';
import { resolveVoiceInputEngineName } from '@/lib/voice-input/voice-input-engine-mode';
import { resolveVoiceInputRouting } from '@/lib/voice-input/voice-input-recognition-mode';
import {
  readVoiceNetworkConsent,
  subscribeToVoiceNetworkConsent,
  type VoiceNetworkConsent,
  writeVoiceNetworkConsent,
} from '@/lib/voice-input/voice-network-consent';

export function VoiceTranscriptionControl() {
  const { userId, isLoading, isFetchError, refetch } = useCurrentUserId();
  const { gatewayTranscriptionEnabled, hasLoaded } = useGatewayTranscriptionPreference();
  const supportsOnDevice = voiceInputController.supportsOnDevice();
  // Consent is stored alongside the account that loaded it so a switch renders
  // `unset` immediately instead of leaking the previous account's choice.
  const [consentState, setConsentState] = useState<{
    userId: string | undefined;
    value: VoiceNetworkConsent;
  }>({ userId: undefined, value: 'unset' });
  const consent = consentState.userId === userId ? consentState.value : 'unset';
  // Increments on every account boundary so async work from a previous account
  // cannot publish; the consent attempt increments on reads and toggles so a
  // stale read or an older write cannot overwrite a newer choice.
  const accountGenerationRef = useRef(0);
  const consentAttemptRef = useRef(0);
  const pendingWriteValueRef = useRef<'granted' | 'declined' | null>(null);
  const storedLanguageTag = useVoiceInputLanguage();
  // The stored tag is the SecureStore default (`null`) until the module-scope
  // read settles, which can take seconds on a slow keychain read; deriving the
  // session tag from the app language in that window would claim a mode for a
  // choice that may exist (voice-input-settings-screen.tsx gates this exact
  // read the same way). Keep the row on the loading placeholder until it lands.
  const languageLoaded = useVoiceInputLanguageLoaded();
  const { t, i18n } = useTranslation();

  // The privacy row consumes the same engine and routing decision as the mic
  // (use-voice-input-actions.ts): the gateway preference resolves the engine,
  // and the OS decision is refined by the resolved language's offline model.
  // Resolve the same session tag the mic does, then run the same installed-model
  // gate, and re-derive when the stored choice or the app language changes. The
  // probe is keyed to those inputs so a pending or outdated probe reports
  // loading rather than a stale claim. The gate never errors:
  // `isVoiceInputLanguageInstalledOnDevice` treats a failed probe as
  // installed, matching the mic's fail-open start path.
  const engine = resolveVoiceInputEngineName(gatewayTranscriptionEnabled);
  const appLanguage = i18n.language;
  const probeKey = `${engine}:${storedLanguageTag ?? ''}:${appLanguage}`;
  const [languageProbe, setLanguageProbe] = useState<{
    key: string;
    installed: boolean;
  } | null>(null);

  useEffect(() => {
    // Clear any previous probe result before resolving or skipping this key so
    // a restored key cannot render a stale claim while the fresh probe runs.
    setLanguageProbe(null);
    if (engine === 'gateway' || !supportsOnDevice || !languageLoaded) {
      return undefined;
    }
    let active = true;
    void (async () => {
      const languageTag = await resolveVoiceInputSessionLanguageTag(
        storedLanguageTag,
        engine,
        appLanguage
      );
      const installed = await isVoiceInputLanguageInstalledOnDevice(languageTag);
      // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- active is cleared on unmount
      if (active) {
        setLanguageProbe({ key: probeKey, installed });
      }
    })();
    return () => {
      active = false;
    };
  }, [engine, supportsOnDevice, languageLoaded, storedLanguageTag, appLanguage, probeKey]);

  const languageInstalled = languageProbe?.key === probeKey ? languageProbe.installed : null;

  useEffect(() => {
    accountGenerationRef.current += 1;
    const accountGeneration = accountGenerationRef.current;
    consentAttemptRef.current += 1;
    pendingWriteValueRef.current = null;
    if (!userId) {
      setConsentState({ userId: undefined, value: 'unset' });
      return undefined;
    }
    setConsentState({ userId, value: 'unset' });
    consentAttemptRef.current += 1;
    const readAttempt = consentAttemptRef.current;
    void (async () => {
      const value = await readVoiceNetworkConsent(userId);
      if (
        accountGeneration === accountGenerationRef.current &&
        readAttempt === consentAttemptRef.current
      ) {
        setConsentState({ userId, value });
      }
    })();
    const unsubscribe = subscribeToVoiceNetworkConsent((changedUserId, value) => {
      if (changedUserId !== userId || accountGeneration !== accountGenerationRef.current) {
        return;
      }
      // A notification from a superseded write must not publish over the
      // newer choice that is currently being saved.
      const pendingValue = pendingWriteValueRef.current;
      if (pendingValue !== null && pendingValue !== value) {
        return;
      }
      setConsentState({ userId, value });
    });
    return () => {
      accountGenerationRef.current += 1;
      unsubscribe();
    };
  }, [userId]);

  // The gateway preference owns the whole session while it is on, so it is
  // named before any on-device claim: a device that supports on-device
  // recognition still sends every dictation to the gateway when the switch is
  // on (voice-input-engine-mode.ts), and printing "On device" there was wrong.
  //
  // The account read gates every claim the row makes, so its loading and error
  // states come before the gateway and on-device branches: a device that
  // supports on-device recognition used to print "On device" while the account
  // read had failed, so the retryable error branch never surfaced on it (vr1
  // e1 device repro, 2026-09-15). `isFetchError` (not `isError`) is the gate:
  // a failed refetch keeps the cached identity, and presenting that cached
  // destination as the current one is exactly the state this branch exists to
  // avoid. One loading branch covers both reads so the row never stacks two
  // indicators.
  if (!hasLoaded || isLoading) {
    // A SecureStore or account read is still pending; do not claim a state
    // that has not been read yet.
    return <Text className="mt-3 text-sm text-muted-foreground">{t('common.loading')}</Text>;
  }

  if (isFetchError) {
    return (
      <View className="mt-3 gap-2">
        <Text className="text-sm text-muted-foreground">
          {t('consent.couldNotLoadTranscription')}
        </Text>
        <Button variant="outline" onPress={refetch} accessibilityLabel={t('common.retry')}>
          <Text>{t('common.retry')}</Text>
        </Button>
      </View>
    );
  }

  // Devices without service support skip the mode gate entirely and fall
  // through to the online consent row.
  const routing = resolveVoiceInputRouting({
    engine,
    serviceSupportsOnDevice: supportsOnDevice,
    languageInstalledOnDevice: languageInstalled,
    consent,
  });

  if (routing.privacyClaim === 'gateway') {
    // Status row only: the engine is chosen in Preferences, so this row carries
    // no switch — matching the on-device row below.
    return (
      <View className="mt-3 flex-row items-center justify-between gap-3">
        <Text className="flex-1 text-sm text-muted-foreground">
          {t('consent.voiceTranscriptionTitle')}
        </Text>
        <Text className="text-sm font-medium text-foreground">{t('consent.viaGateway')}</Text>
      </View>
    );
  }

  if (routing.privacyClaim === 'loading') {
    return <Text className="mt-3 text-sm text-muted-foreground">{t('common.loading')}</Text>;
  }

  if (routing.privacyClaim === 'on-device') {
    // Status row in the toggle row's geometry (label left, value right) so it
    // reads as the transcription state, not a stray fragment under the Who
    // line (e4 spot check, 2026-09-07). The label is the neutral section
    // name: "Online transcription → On device" contradicted itself (vr1
    // review, 2026-09-07). On-device is always used when supported, so there
    // is no online choice to offer.
    return (
      <View className="mt-3 flex-row items-center justify-between gap-3">
        <Text className="flex-1 text-sm text-muted-foreground">
          {t('consent.voiceTranscriptionTitle')}
        </Text>
        <Text className="text-sm font-medium text-foreground">{t('consent.onDevice')}</Text>
      </View>
    );
  }

  // No non-retryable unhappy state exists: `readVoiceNetworkConsent` never
  // fails (an absent or corrupt value reads as 'unset'), and the control has no
  // terminal failure mode — a write failure is always retryable.
  if (!userId) {
    return (
      <Text className="mt-3 text-sm text-muted-foreground">
        {t('consent.signInToManageTranscription')}
      </Text>
    );
  }

  const allowed = consent === 'granted';
  const label = allowed ? t('consent.onlineAllowed') : t('consent.onlineNotAllowed');

  const handleToggle = async (next: boolean) => {
    const value: 'granted' | 'declined' = next ? 'granted' : 'declined';
    const previous = consent;
    const accountGeneration = accountGenerationRef.current;
    consentAttemptRef.current += 1;
    const attempt = consentAttemptRef.current;
    pendingWriteValueRef.current = value;
    setConsentState({ userId, value });
    const stored = await writeVoiceNetworkConsent(userId, value);
    if (
      accountGeneration !== accountGenerationRef.current ||
      attempt !== consentAttemptRef.current
    ) {
      // A newer toggle or account switch owns the displayed consent now.
      return;
    }
    pendingWriteValueRef.current = null;
    if (!stored) {
      // Roll back the optimistic flip so the switch reflects the stored value.
      setConsentState({ userId, value: previous });
      toast.error(t('consent.couldNotSaveChoice'));
    }
  };

  return (
    <View className="mt-3 flex-row items-center justify-between gap-3">
      <Text className="flex-1 text-sm text-muted-foreground">{label}</Text>
      {renderRowTrailing({
        kind: 'switch',
        value: allowed,
        // The switch handler's contract is void; the write is awaited inside.
        onValueChange: next => {
          void handleToggle(next);
        },
        accessibilityLabel: t('consent.onlineTranscription'),
      })}
    </View>
  );
}
