import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SUPPORTED_LANGUAGES } from '@/i18n/languages';

import {
  __resetVoiceInputLanguageTagCacheForTests,
  reconcileVoiceInputLanguageTag,
  resolveVoiceInputLanguageSelection,
  resolveVoiceInputSessionLanguageTag,
} from './voice-input-language';

const localizationMock = vi.hoisted(() => ({
  getLocales: vi.fn<() => { languageTag: string }[]>(() => [{ languageTag: 'en-US' }]),
}));

const getSupportedLocalesMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ locales: string[]; installedLocales: string[] }>>().mockResolvedValue({
    locales: [],
    installedLocales: [],
  })
);

vi.mock('expo-localization', () => ({
  getLocales: localizationMock.getLocales,
}));

vi.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    getSupportedLocales: getSupportedLocalesMock,
  },
}));

describe('reconcileVoiceInputLanguageTag', () => {
  it('returns null for the Automatic choice', () => {
    expect(reconcileVoiceInputLanguageTag(null, ['de-DE'])).toBeNull();
  });

  it('keeps an exact match in the option list spelling', () => {
    expect(reconcileVoiceInputLanguageTag('en_US', ['en-US', 'de-DE'])).toBe('en-US');
  });

  it('maps a gateway app tag onto the device locale sharing its language (zh-Hans → zh-CN)', () => {
    expect(reconcileVoiceInputLanguageTag('zh-Hans', ['zh-CN', 'de-DE'])).toBe('zh-CN');
  });

  it('maps a device locale onto the gateway app language (de-DE → de)', () => {
    expect(reconcileVoiceInputLanguageTag('de-DE', SUPPORTED_LANGUAGES)).toBe('de');
  });

  it('returns null when no option shares the stored language', () => {
    expect(reconcileVoiceInputLanguageTag('fil-PH', ['en-US', 'de-DE'])).toBeNull();
  });
});

describe('resolveVoiceInputLanguageSelection', () => {
  it('always selects Automatic for the Automatic stored choice in every list state', () => {
    expect(resolveVoiceInputLanguageSelection(null, { status: 'loading' })).toEqual({
      status: 'automatic',
    });
    expect(resolveVoiceInputLanguageSelection(null, { status: 'unavailable' })).toEqual({
      status: 'automatic',
    });
    expect(resolveVoiceInputLanguageSelection(null, { status: 'ready', tags: ['de-DE'] })).toEqual({
      status: 'automatic',
    });
  });

  it('reports loading for an explicit choice while the option list is still loading', () => {
    expect(resolveVoiceInputLanguageSelection('zh-Hans', { status: 'loading' })).toEqual({
      status: 'loading',
    });
  });

  it('keeps an explicit stored tag when the option list is unavailable', () => {
    expect(resolveVoiceInputLanguageSelection('zh-Hans', { status: 'unavailable' })).toEqual({
      status: 'language',
      tag: 'zh-Hans',
    });
  });

  it('reconciles an explicit choice onto a ready option list', () => {
    expect(
      resolveVoiceInputLanguageSelection('zh-Hans', {
        status: 'ready',
        tags: ['cmn-Hant-TW'],
      })
    ).toEqual({ status: 'language', tag: 'cmn-Hant-TW' });
  });

  it('selects Automatic when a ready option list has no matching language', () => {
    expect(
      resolveVoiceInputLanguageSelection('tl-PH', { status: 'ready', tags: ['de-DE'] })
    ).toEqual({ status: 'automatic' });
  });
});

describe('resolveVoiceInputSessionLanguageTag', () => {
  beforeEach(() => {
    __resetVoiceInputLanguageTagCacheForTests();
    vi.clearAllMocks();
  });

  it('starts in the stored gateway tag when it maps to an app language (de-DE → de)', async () => {
    expect(await resolveVoiceInputSessionLanguageTag('de-DE', 'gateway', 'en')).toBe('de');
  });

  it('does not fetch device locales for the gateway engine', async () => {
    await resolveVoiceInputSessionLanguageTag('de-DE', 'gateway', 'en');

    expect(getSupportedLocalesMock).not.toHaveBeenCalled();
  });

  it('resolves automatic gateway language to the app language without fetching device locales', async () => {
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['en-US', 'de-DE'],
      installedLocales: [],
    });

    expect(await resolveVoiceInputSessionLanguageTag(null, 'gateway', 'en')).toBe('en');
    expect(getSupportedLocalesMock).not.toHaveBeenCalled();
  });

  it('resolves an unmatched gateway tag to the app language without fetching device locales', async () => {
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['en-US', 'de-DE'],
      installedLocales: [],
    });

    expect(await resolveVoiceInputSessionLanguageTag('tl-PH', 'gateway', 'de')).toBe('de');
    expect(getSupportedLocalesMock).not.toHaveBeenCalled();
  });

  it('reconciles a gateway tag onto the device locale with the OS engine (zh-Hans → zh-CN)', async () => {
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['zh-CN', 'de-DE'],
      installedLocales: [],
    });

    expect(await resolveVoiceInputSessionLanguageTag('zh-Hans', 'os', 'en')).toBe('zh-CN');
  });

  it('falls back to the app/device resolution when the stored tag has no option for the engine', async () => {
    localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['de-DE', 'en-US'],
      installedLocales: [],
    });

    expect(await resolveVoiceInputSessionLanguageTag('fil-PH', 'os', 'de')).toBe('de-DE');
  });

  it('resolves fresh for the Automatic choice', async () => {
    localizationMock.getLocales.mockReturnValue([{ languageTag: 'nl-NL' }]);
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['en-US', 'nl-NL'],
      installedLocales: [],
    });

    expect(await resolveVoiceInputSessionLanguageTag(null, 'os', 'nl')).toBe('nl-NL');
  });

  it('keeps the stored tag when the device locale probe fails', async () => {
    getSupportedLocalesMock.mockRejectedValueOnce(new Error('service unavailable'));

    expect(await resolveVoiceInputSessionLanguageTag('nl-NL', 'os', 'en')).toBe('nl-NL');
  });

  it('keeps the stored tag when the service reports no locales', async () => {
    getSupportedLocalesMock.mockResolvedValue({ locales: [], installedLocales: [] });

    expect(await resolveVoiceInputSessionLanguageTag('nl-NL', 'os', 'en')).toBe('nl-NL');
  });
});
