import { i18n } from '@/i18n';
import { getStoredModelPreference } from '@/lib/hooks/use-persisted-agent-model';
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
import { applyModelPreference } from './model-preference';
import { type AppSettingEntry } from './types';

const MODEL_ID_MAX_LENGTH = 128;
const MODEL_ID_PATTERN = /^[A-Za-z0-9~][A-Za-z0-9._:/@+~-]*$/;
const MODEL_ID_EXPECTED =
  'a model id of at most 128 characters: letters, digits, and . _ : / @ + ~ - only';
const isModelId = (value: string): boolean => MODEL_ID_PATTERN.test(value);
const isOptionalModelId = (value: string): boolean => value === '' || isModelId(value);
const isRequiredModelId = (value: string): boolean => value !== '' && isModelId(value);

const VARIANT_MAX_LENGTH = 64;
const VARIANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const VARIANT_EXPECTED =
  'an empty string or a model variant of at most 64 characters: letters, digits, and . _ : - only';
const isOptionalVariant = (value: string): boolean => value === '' || VARIANT_PATTERN.test(value);

const LANGUAGE_TAG_MAX_LENGTH = 35;
const LANGUAGE_TAG_EXPECTED =
  'an empty string or a BCP-47 language tag of at most 35 characters (hyphens or underscores)';

const LANGUAGE_SUBTAG = /^[A-Za-z]{2,8}$/;
const EXTLANG_SUBTAG = /^[A-Za-z]{3}$/;
const SCRIPT_SUBTAG = /^[A-Za-z]{4}$/;
const REGION_SUBTAG = /^(?:[A-Za-z]{2}|\d{3})$/;
const VARIANT_SUBTAG = /^(?:[A-Za-z0-9]{5,8}|\d[A-Za-z0-9]{3})$/;
const EXTENSION_SINGLETON = /^[0-9A-WY-Za-wy-z]$/;
const EXTENSION_SUBTAG = /^[A-Za-z0-9]{2,8}$/;
const PRIVATE_USE_TAG = /^[xX]$/;
const PRIVATE_USE_SUBTAG = /^[A-Za-z0-9]{1,8}$/;

/** Folds ASCII letters to a comparison key; BCP-47 subtags are ASCII-only. */
const asciiComparisonKey = (value: string): string =>
  value.replaceAll(/[A-Z]/g, letter => String.fromCodePoint((letter.codePointAt(0) ?? 0) + 32));

/** Whether a tag follows the BCP-47 well-formed language tag grammar. */
function isLanguageTag(value: string): boolean {
  const subtags = value.replaceAll('_', '-').split('-');
  let index = 0;

  const take = (pattern: RegExp): boolean => {
    const subtag = subtags[index];
    if (subtag === undefined || !pattern.test(subtag)) {
      return false;
    }
    index += 1;
    return true;
  };
  const takeWhile = (pattern: RegExp, limit = Number.POSITIVE_INFINITY): number => {
    let count = 0;
    while (count < limit && take(pattern)) {
      count += 1;
    }
    return count;
  };

  if (!take(LANGUAGE_SUBTAG)) {
    return false;
  }
  const language = subtags[0] ?? '';
  if (language.length <= 3) {
    // Up to three extlangs may follow a 2-3 letter primary subtag.
    takeWhile(EXTLANG_SUBTAG, 3);
  }
  take(SCRIPT_SUBTAG);
  take(REGION_SUBTAG);
  takeWhile(VARIANT_SUBTAG);

  const usedSingletons = new Set<string>();
  while (take(EXTENSION_SINGLETON)) {
    const singleton = asciiComparisonKey(subtags[index - 1] ?? '');
    if (usedSingletons.has(singleton)) {
      return false;
    }
    usedSingletons.add(singleton);
    if (takeWhile(EXTENSION_SUBTAG) === 0) {
      return false;
    }
  }
  if (take(PRIVATE_USE_TAG) && takeWhile(PRIVATE_USE_SUBTAG) === 0) {
    return false;
  }
  return index === subtags.length;
}

const isOptionalLanguageTag = (value: string): boolean => value === '' || isLanguageTag(value);

export const stringSettingEntries: readonly AppSettingEntry[] = [
  {
    name: 'defaultModel',
    description: 'The default model id for new chats in this organization context.',
    kind: 'string',
    bind: organizationId =>
      stringSetting(
        'defaultModel',
        () => getStoredModelPreference(organizationId)?.model ?? '',
        value =>
          applyModelPreference(organizationId, current => {
            if (value === '') {
              return { action: 'clear' };
            }
            // Variants are model-specific: preserve the canonical server
            // variant only when the requested model matches the server's
            // current model, and clear it when the model changes.
            const variant = current?.model === value ? (current.variant ?? '') : '';
            return { action: 'set', entry: { model: value, variant } };
          }),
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
        value =>
          // Base the decision on the canonical server preference read inside
          // the serialized operation: the local SecureStore entry may be empty
          // or stale relative to the server, so an absent server preference
          // stays a local variant-only write that keeps any stored local model.
          applyModelPreference(organizationId, current =>
            current?.model
              ? { action: 'set', entry: { model: current.model, variant: value } }
              : {
                  action: 'local',
                  entry: {
                    model: getStoredModelPreference(organizationId)?.model ?? '',
                    variant: value,
                  },
                }
          ),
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
