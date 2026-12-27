import { type Href } from 'expo-router';
import { type TFunction } from 'i18next';
import { type ReactNode } from 'react';
import { Cpu, Globe, Mic } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  SettingsSearchScrollView,
  SettingsTarget,
} from '@/components/settings-search/settings-target';
import { ConfigureRow } from '@/components/ui/configure-row';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { VoiceTestField } from '@/components/voice-test-field';
import { SUPPORTED_LANGUAGES } from '@/i18n/languages';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useOrganization } from '@/lib/organization-context';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { VOICE_INPUT_SETTINGS } from '@/lib/settings-search/preference-sources';
import { useGatewayTranscriptionModelSelection } from '@/lib/voice-input/gateway/gateway-transcription-model-selection';
import { useGatewayTranscriptionPreference } from '@/lib/voice-input/gateway/gateway-transcription-preference';
import { useVoiceRecognitionLanguages } from '@/lib/voice-input/use-voice-recognition-languages';
import { resolveVoiceInputEngineName } from '@/lib/voice-input/voice-input-engine-mode';
import {
  resolveVoiceInputLanguageSelection,
  voiceInputLanguageDisplayName,
  type VoiceInputLanguageOptions,
  type VoiceInputLanguageSelection,
} from '@/lib/voice-input/voice-input-language';
import {
  useVoiceInputLanguage,
  useVoiceInputLanguageLoaded,
} from '@/lib/voice-input/voice-input-language-preference';

/**
 * Neutral row value while the catalogue is missing (failed or empty). The
 * state block below carries the reason and the Retry, so the row must not
 * claim a selection nor repeat the failure copy.
 */
const NO_MODEL_VALUE = '—';

function languageSelectionSubtitle(t: TFunction, selection: VoiceInputLanguageSelection): string {
  if (selection.status === 'loading') {
    return t('common.loading');
  }
  if (selection.status === 'automatic') {
    return t('voiceLanguage.automatic');
  }
  return voiceInputLanguageDisplayName(selection.tag);
}

/**
 * Shared Language row shell. The active-mode wrapper decides the subtitle so
 * this row and the picker always name the option the picker marks selected.
 */
function VoiceInputLanguageRow({
  subtitle,
  disabled,
  onPress,
}: Readonly<{ subtitle: string; disabled: boolean; onPress: () => void }>) {
  const { t } = useTranslation();
  return (
    <SettingsTarget item={VOICE_INPUT_SETTINGS.language}>
      <ConfigureRow
        icon={Globe}
        title={t(VOICE_INPUT_SETTINGS.language.label)}
        subtitle={subtitle}
        disabled={disabled}
        onPress={onPress}
      />
    </SettingsTarget>
  );
}

function GatewayVoiceLanguageRow({
  chosen,
  onPress,
}: Readonly<{ chosen: string | null; onPress: () => void }>) {
  const { t } = useTranslation();
  const selection = resolveVoiceInputLanguageSelection(chosen, {
    status: 'ready',
    tags: SUPPORTED_LANGUAGES,
  });
  return (
    <VoiceInputLanguageRow
      subtitle={languageSelectionSubtitle(t, selection)}
      disabled={false}
      onPress={onPress}
    />
  );
}

function DeviceVoiceLanguageRow({
  chosen,
  onPress,
}: Readonly<{ chosen: string | null; onPress: () => void }>) {
  const { t } = useTranslation();
  const { languages, isLoading, isError } = useVoiceRecognitionLanguages();
  let options: VoiceInputLanguageOptions = { status: 'loading' };
  if (!isLoading && (isError || languages.length === 0)) {
    options = { status: 'unavailable' };
  } else if (!isLoading) {
    options = { status: 'ready', tags: languages };
  }
  const selection = resolveVoiceInputLanguageSelection(chosen, options);
  return (
    <VoiceInputLanguageRow
      subtitle={languageSelectionSubtitle(t, selection)}
      disabled={false}
      onPress={onPress}
    />
  );
}

/**
 * Voice input settings subpage. The gateway switch is the s1 move; the model
 * row renders the live-selection states so "no model selected" is never a
 * present state while the switch is on.
 */
export function VoiceInputSettingsScreen({
  settingsTarget,
}: Readonly<{ settingsTarget?: string }>) {
  const pushOnce = useSinglePushRoute();
  const { organizationId } = useOrganization();
  const {
    gatewayTranscriptionEnabled,
    hasLoaded: gatewayTranscriptionLoaded,
    setGatewayTranscriptionEnabled,
    getRequestedGatewayTranscriptionEnabled,
  } = useGatewayTranscriptionPreference();
  const { status, model, isFetching, refetch } = useGatewayTranscriptionModelSelection(
    organizationId ?? undefined
  );
  const chosen = useVoiceInputLanguage();
  const languageLoaded = useVoiceInputLanguageLoaded();
  const languageEngine = resolveVoiceInputEngineName(gatewayTranscriptionEnabled);
  const languageRowReady = gatewayTranscriptionLoaded && languageLoaded;
  const { t } = useTranslation();

  // Only a live choice can open the picker; while off, loading, or without a
  // catalogue there is nothing to pick (retry lives in the state below).
  const modelRowDisabled =
    status === 'off' || status === 'loading' || status === 'error' || status === 'empty';

  let modelSubtitle = t('transcriptionModel.noneChosen');
  if (status === 'loading') {
    modelSubtitle = t('common.loading');
  } else if (status === 'error' || status === 'empty') {
    // The state block below is the single message for a missing catalogue, so
    // the row carries a neutral placeholder instead of repeating the failure.
    modelSubtitle = NO_MODEL_VALUE;
  } else if (status !== 'off' && model !== null) {
    // ready (auto-selected or kept) and unavailable (kept) both name the model
    // in effect so the row never reads as unset while the switch is on. While
    // off no model is in effect, so the row keeps the "None chosen" caption
    // instead of naming the catalogue's first entry.
    modelSubtitle = model.name;
  }

  const openLanguagePicker = () => {
    pushOnce('/(app)/voice-language-picker' as Href);
  };

  let languageRow: ReactNode = null;
  if (!languageRowReady) {
    languageRow = (
      <VoiceInputLanguageRow subtitle={t('common.loading')} disabled onPress={openLanguagePicker} />
    );
  } else if (languageEngine === 'gateway') {
    languageRow = <GatewayVoiceLanguageRow chosen={chosen} onPress={openLanguagePicker} />;
  } else {
    languageRow = <DeviceVoiceLanguageRow chosen={chosen} onPress={openLanguagePicker} />;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('preferences.voiceInput')} backFallback={PROFILE_TAB_HREF} />
      <SettingsSearchScrollView
        settingsTarget={settingsTarget}
        // iOS IME inset and focused-field auto-reveal (AGENTS.md: input screens).
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        // The test field and its Clear control live in this scroll view. With
        // the keyboard up, the default ('never') spends the first tap outside
        // the input on dismissing the keyboard, so tapping Clear only closed
        // the keyboard and kept the text (e3, 2026-09-12). 'handled' delivers
        // the tap to the Clear pressable itself; taps on inert space still
        // dismiss.
        keyboardShouldPersistTaps="handled"
      >
        <Section>
          <RowGroup leadingTile>
            <SettingsTarget item={VOICE_INPUT_SETTINGS.gatewayTranscription}>
              <PreferenceRow
                icon={Mic}
                title={t(VOICE_INPUT_SETTINGS.gatewayTranscription.label)}
                value={gatewayTranscriptionEnabled}
                disabled={!gatewayTranscriptionLoaded}
                onValueChange={setGatewayTranscriptionEnabled}
                resolveValue={getRequestedGatewayTranscriptionEnabled}
              />
            </SettingsTarget>
            <SettingsTarget item={VOICE_INPUT_SETTINGS.transcriptionModel}>
              <ConfigureRow
                icon={Cpu}
                title={t(VOICE_INPUT_SETTINGS.transcriptionModel.label)}
                subtitle={modelSubtitle}
                disabled={modelRowDisabled}
                onPress={() => {
                  pushOnce('/(app)/transcription-model-picker' as Href);
                }}
              />
            </SettingsTarget>
            {languageRow}
          </RowGroup>
          {/* The explanation is the caption the card answers to, so the switch
              row keeps its two-line budget whatever the language or width. */}
          <Text variant="caption">{t('preferences.gatewayTranscriptionSubtitle')}</Text>
        </Section>
        {status === 'unavailable' ? (
          // A stored model the live catalogue dropped is kept (the engine still
          // has an id) but retry cannot restore it, so the enabled row above
          // opens the picker and this notice names that one action. It must not
          // reuse the dictation error copy, which sends the user to Preferences
          // while they are standing in them.
          <Text variant="caption">{t('voiceInput.gatewayModelUnavailableNotice')}</Text>
        ) : null}
        {status === 'error' ? (
          <QueryError
            variant="server"
            placement="top"
            title={t('transcriptionModel.loadFailed')}
            onRetry={() => void refetch()}
            isRetrying={isFetching}
          />
        ) : null}
        {status === 'empty' ? (
          <QueryError
            placement="top"
            title={t('transcriptionModel.emptyTitle')}
            message={t('transcriptionModel.emptyDescription')}
            onRetry={() => void refetch()}
            isRetrying={isFetching}
          />
        ) : null}
        <VoiceTestField />
      </SettingsSearchScrollView>
    </View>
  );
}
