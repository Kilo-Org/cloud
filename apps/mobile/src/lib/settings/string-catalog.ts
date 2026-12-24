import { i18n } from '@/i18n';
import {
  getStoredModelPreference,
  setDefaultModelForContext,
} from '@/lib/hooks/use-persisted-agent-model';
import {
  readToolSummaryTranslationModel,
  writeToolSummaryTranslationModel,
} from '@/lib/tool-summary-translation/tool-summary-translation-preference';
import {
  readGatewayTranscriptionModel,
  writeGatewayTranscriptionModel,
} from '@/lib/voice-input/gateway/gateway-transcription-preference';
import {
  readVoiceInputLanguage,
  writeVoiceInputLanguage,
} from '@/lib/voice-input/voice-input-language-preference';

import { stringSetting } from './bindings';
import { type AppSettingEntry } from './types';

const MODEL_ID_MAX_LENGTH = 128;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const MODEL_ID_EXPECTED =
  'a model id of at most 128 characters: letters, digits, and . _ : / @ + - only';
const isModelId = (value: string): boolean => MODEL_ID_PATTERN.test(value);
const isOptionalModelId = (value: string): boolean => value === '' || isModelId(value);
const isRequiredModelId = (value: string): boolean => value !== '' && isModelId(value);

const VARIANT_MAX_LENGTH = 64;
const VARIANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const VARIANT_EXPECTED =
  'an empty string or a model variant of at most 64 characters: letters, digits, and . _ : - only';
const isOptionalVariant = (value: string): boolean => value === '' || VARIANT_PATTERN.test(value);

const LANGUAGE_TAG_MAX_LENGTH = 35;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const LANGUAGE_TAG_EXPECTED = 'an empty string or a BCP-47 language tag of at most 35 characters';
const isOptionalLanguageTag = (value: string): boolean =>
  value === '' || LANGUAGE_TAG_PATTERN.test(value);

export const stringSettingEntries: readonly AppSettingEntry[] = [
  {
    name: 'defaultModel',
    description: 'The default model id for new chats in this organization context.',
    kind: 'string',
    bind: organizationId =>
      stringSetting(
        'defaultModel',
        () => getStoredModelPreference(organizationId)?.model ?? '',
        value => {
          setDefaultModelForContext(organizationId, {
            model: value,
            variant: getStoredModelPreference(organizationId)?.variant ?? '',
          });
        },
        {
          maxLength: MODEL_ID_MAX_LENGTH,
          isValid: isOptionalModelId,
          expected: MODEL_ID_EXPECTED,
          confirmWhen: value => `${i18n.t('common.model')} (defaultModel = ${value})`,
        }
      ),
  },
  {
    name: 'defaultVariant',
    description: 'The default model variant/reasoning effort for new chats.',
    kind: 'string',
    bind: organizationId =>
      stringSetting(
        'defaultVariant',
        () => getStoredModelPreference(organizationId)?.variant ?? '',
        value => {
          setDefaultModelForContext(organizationId, {
            model: getStoredModelPreference(organizationId)?.model ?? '',
            variant: value,
          });
        },
        {
          maxLength: VARIANT_MAX_LENGTH,
          isValid: isOptionalVariant,
          expected: VARIANT_EXPECTED,
          confirmWhen: value => `${i18n.t('common.model')} (defaultVariant = ${value})`,
        }
      ),
  },
  {
    name: 'transcriptionModel',
    description: 'The gateway transcription model id. Empty keeps the model unchosen.',
    kind: 'string',
    bind: () =>
      stringSetting(
        'transcriptionModel',
        () => readGatewayTranscriptionModel()?.id ?? '',
        value => {
          writeGatewayTranscriptionModel(value === '' ? null : { id: value, name: value });
        },
        {
          maxLength: MODEL_ID_MAX_LENGTH,
          isValid: isOptionalModelId,
          expected: MODEL_ID_EXPECTED,
          confirmWhen: value =>
            `${i18n.t('transcriptionModel.title')} (transcriptionModel = ${value})`,
        }
      ),
  },
  {
    name: 'toolSummaryTranslationModel',
    description: 'The tool-summary translation model id.',
    kind: 'string',
    bind: () =>
      stringSetting(
        'toolSummaryTranslationModel',
        () => readToolSummaryTranslationModel().id,
        value => {
          writeToolSummaryTranslationModel({ id: value, name: value });
        },
        {
          maxLength: MODEL_ID_MAX_LENGTH,
          isValid: isRequiredModelId,
          expected: MODEL_ID_EXPECTED,
          confirmWhen: value =>
            `${i18n.t('preferences.toolSummaryTranslation')} (toolSummaryTranslationModel = ${value})`,
        }
      ),
  },
  {
    name: 'voiceInputLanguage',
    description: 'The voice-input language tag. Empty means auto.',
    kind: 'string',
    bind: () =>
      stringSetting(
        'voiceInputLanguage',
        () => readVoiceInputLanguage() ?? '',
        value => {
          writeVoiceInputLanguage(value === '' ? null : value);
        },
        {
          maxLength: LANGUAGE_TAG_MAX_LENGTH,
          isValid: isOptionalLanguageTag,
          expected: LANGUAGE_TAG_EXPECTED,
        }
      ),
  },
];
