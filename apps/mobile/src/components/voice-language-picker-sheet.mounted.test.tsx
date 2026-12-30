import {
  deviceState,
  findByType,
  mountSheet,
  preferenceState,
  resetVoiceLanguagePickerMocks,
  routerBack,
  rowLabels,
  setQuery,
  useVoiceRecognitionLanguagesMock,
} from '@/components/voice-language-picker-sheet.test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, type TestRenderer } from '@/test/renderer';
import { VoiceLanguagePickerSheet } from '@/components/voice-language-picker-sheet';
import { type foldForSearch } from '@/i18n/fold-for-search';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { type resolveVoiceInputLanguageSelection } from '@/lib/voice-input/voice-input-language';

const workCount = vi.hoisted(() => ({ foldForSearch: 0, resolveSelection: 0 }));

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: typeof foldForSearch }>();
  return {
    ...actual,
    foldForSearch: (value: string) => {
      workCount.foldForSearch += 1;
      return actual.foldForSearch(value);
    },
  };
});

vi.mock('@/lib/voice-input/voice-input-language', async importOriginal => {
  const actual = await importOriginal<{
    resolveVoiceInputLanguageSelection: typeof resolveVoiceInputLanguageSelection;
  }>();
  return {
    ...actual,
    resolveVoiceInputLanguageSelection: (
      ...args: Parameters<typeof actual.resolveVoiceInputLanguageSelection>
    ) => {
      workCount.resolveSelection += 1;
      return actual.resolveVoiceInputLanguageSelection(...args);
    },
  };
});

describe('voice-language-picker-sheet', () => {
  function listData(renderer: TestRenderer.ReactTestRenderer): unknown {
    const list = renderer.root.findAll(node => typeof node.props.renderItem === 'function')[0];
    if (!list) {
      throw new Error('FlashList not found');
    }
    return list.props.data;
  }

  describe('VoiceLanguagePickerSheet', () => {
    beforeEach(resetVoiceLanguagePickerMocks);

    it('lists the app languages in gateway mode and writes the pressed tag', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      const german = rows.find(row => row.props.label === 'Deutsch');
      if (!german) {
        throw new Error('Deutsch row not found');
      }
      expect(german.props.description).toBe('German');
      // Gateway mode is static: it must not fetch the device's locale list.
      expect(useVoiceRecognitionLanguagesMock).not.toHaveBeenCalled();

      act(() => {
        (german.props.onPress as () => void)();
      });
      expect(preferenceState.writeLanguage).toHaveBeenCalledWith('de');
      expect(routerBack).toHaveBeenCalledTimes(1);

      renderer.unmount();
    });

    it('lists the device locales first with Automatic in device mode', async () => {
      deviceState.current = {
        languages: ['de-DE', 'nl-NL'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      expect(rows[0]?.props.label).toBe('Automatic');
      expect(rows[1]?.props).toMatchObject({ label: 'Deutsch', description: 'de-DE' });
      expect(rows[2]?.props).toMatchObject({ label: 'Nederlands', description: 'nl-NL' });
      expect(useVoiceRecognitionLanguagesMock).toHaveBeenCalled();

      renderer.unmount();
    });

    it('marks the stored tag and writes it on press', async () => {
      preferenceState.language = 'nl-NL';
      deviceState.current = {
        languages: ['de-DE', 'nl-NL'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      expect(rows[0]?.props.selected).toBe(false);
      expect(rows[2]?.props.selected).toBe(true);

      const german = rows.find(row => row.props.label === 'Deutsch');
      if (!german) {
        throw new Error('Deutsch row not found');
      }
      act(() => {
        (german.props.onPress as () => void)();
      });
      expect(preferenceState.writeLanguage).toHaveBeenCalledWith('de-DE');
      expect(routerBack).toHaveBeenCalledTimes(1);

      renderer.unmount();
    });

    it('checks the device locale that shares the stored gateway language', async () => {
      // A gateway choice (`zh-Hans`) is an app tag, but device mode offers OS
      // locales; the same-language match must be the one checked.
      preferenceState.language = 'zh-Hans';
      deviceState.current = {
        languages: ['zh-CN', 'de-DE'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      const selected = rows.filter(row => row.props.selected === true);
      expect(selected).toHaveLength(1);
      expect(selected[0]?.props).toMatchObject({ description: 'zh-CN' });

      renderer.unmount();
    });

    it('checks the app language that shares the stored device locale in gateway mode', async () => {
      preferenceState.gatewayEnabled = true;
      preferenceState.language = 'de-DE';
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      const selected = rows.filter(row => row.props.selected === true);
      expect(selected).toHaveLength(1);
      expect(selected[0]?.props).toMatchObject({ label: 'Deutsch', description: 'German' });

      renderer.unmount();
    });

    it('checks the app Chinese script for the Android Mandarin tag in gateway mode', async () => {
      // p16: the device speech service stores the explicit choice as `cmn-Hans-CN`
      // (ISO 639-3 Mandarin). The gateway list offers the app languages, so the
      // picker must check the 简体中文 row — the same language the settings row
      // names — instead of falling back to Automatic with nothing checked.
      preferenceState.gatewayEnabled = true;
      preferenceState.language = 'cmn-Hans-CN';
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      const selected = rows.filter(row => row.props.selected === true);
      expect(selected).toHaveLength(1);
      expect(selected[0]?.props).toMatchObject({
        label: '简体中文',
        description: 'Chinese (Simplified)',
      });

      renderer.unmount();
    });

    it('describes Automatic with the localized app language in gateway mode', async () => {
      // The helper resolves the app language to German while the device locale
      // is en-US: the gateway row must name the language the session starts
      // with, in its own language rather than English.
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      expect(rows[0]?.props).toMatchObject({ label: 'Automatic', description: 'Deutsch' });

      renderer.unmount();
    });

    it('checks Automatic when the stored tag has no option in the active mode', async () => {
      preferenceState.language = 'fil-PH';
      deviceState.current = {
        languages: ['de-DE'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      const selected = rows.filter(row => row.props.selected === true);
      expect(selected).toHaveLength(1);
      expect(selected[0]?.props.label).toBe('Automatic');

      renderer.unmount();
    });

    it('shows the retryable error state and retries through refetch', async () => {
      const refetch = vi.fn<() => void>();
      deviceState.current = {
        languages: [],
        isLoading: false,
        isError: true,
        refetch,
      };
      const renderer = await mountSheet();

      const errorState = findByType(renderer.root, 'QueryError')[0];
      if (!errorState) {
        throw new Error('QueryError not found');
      }
      expect(errorState.props.title).toBe("Couldn't load the languages this device supports.");
      expect(findByType(renderer.root, 'ChoiceRow')).toHaveLength(0);

      act(() => {
        (errorState.props.onRetry as () => void)();
      });
      expect(refetch).toHaveBeenCalledTimes(1);

      renderer.unmount();
    });

    it('shows the non-retryable empty state with no retry when the service reports zero locales', async () => {
      deviceState.current = {
        languages: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const emptyState = findByType(renderer.root, 'EmptyState')[0];
      expect(emptyState?.props).toMatchObject({
        title: 'No supported languages',
        description: "This device's speech recognition reports no supported languages.",
      });
      expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
      expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);

      renderer.unmount();
    });

    it('holds skeleton rows while the device fetch is loading', async () => {
      deviceState.current = {
        languages: [],
        isLoading: true,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      expect(findByType(renderer.root, 'Skeleton')).toHaveLength(12);
      const skeletonRows = findByType(renderer.root, 'View').filter(
        node =>
          typeof node.props.className === 'string' &&
          node.props.className.includes(ROW_TARGET_CLASS) &&
          node.props.className.includes('py-3')
      );
      expect(skeletonRows).toHaveLength(6);
      expect(findByType(renderer.root, 'ChoiceRow')).toHaveLength(0);

      renderer.unmount();
    });

    it('holds skeleton rows until the preference store settles', async () => {
      preferenceState.languageLoaded = false;
      const renderer = await mountSheet();

      expect(findByType(renderer.root, 'Skeleton')).toHaveLength(12);
      expect(findByType(renderer.root, 'ChoiceRow')).toHaveLength(0);
      expect(useVoiceRecognitionLanguagesMock).not.toHaveBeenCalled();

      renderer.unmount();
    });

    it('keeps Automatic first in the row list', async () => {
      deviceState.current = {
        languages: ['en-US'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      const rows = findByType(renderer.root, 'ChoiceRow');
      expect(rows[0]?.props).toMatchObject({ label: 'Automatic', description: 'Device language' });

      renderer.unmount();
    });

    it('keeps the same list data identity when the sheet re-renders without a query change', async () => {
      deviceState.current = {
        languages: ['de-DE', 'nl-NL'],
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();
      const data = listData(renderer);

      await act(async () => {
        renderer.update(createElement(VoiceLanguagePickerSheet));
        await Promise.resolve();
      });

      // The device option array and the filtered list are memoized, so an
      // unrelated re-render hands the list the same `data` identity and no
      // mounted row re-renders.
      expect(listData(renderer)).toBe(data);

      renderer.unmount();
    });
  });
});

describe('voice-language-picker-sheet.search', () => {
  const DEVICE_LOCALES = ['de-DE', 'es-ES', 'nl-NL'];

  // The mocked FlashList renders through its render props and does not forward
  // `data` to the host node, so the element carrying the render props is the one
  // whose `data` identity the list was handed.
  function listData(renderer: TestRenderer.ReactTestRenderer): unknown {
    const list = renderer.root.findAll(node => typeof node.props.renderItem === 'function')[0];
    if (!list) {
      throw new Error('FlashList not found');
    }
    return list.props.data;
  }

  describe('VoiceLanguagePickerSheet search', () => {
    beforeEach(resetVoiceLanguagePickerMocks);

    it('finds a device language by its English name', async () => {
      deviceState.current = {
        languages: DEVICE_LOCALES,
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      setQuery(renderer, 'german');

      expect(rowLabels(renderer)).toEqual(['Deutsch']);

      renderer.unmount();
    });

    it('finds a device language from a diacritic-free query', async () => {
      deviceState.current = {
        languages: DEVICE_LOCALES,
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();

      setQuery(renderer, 'espanol');

      expect(rowLabels(renderer)).toEqual(['Español']);

      renderer.unmount();
    });

    it('finds a gateway language from a diacritic-free query on its endonym', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      setQuery(renderer, 'turkce');

      expect(rowLabels(renderer)).toContain('Türkçe');

      renderer.unmount();
    });

    it('finds a gateway language by its tag, like the canonical app language picker', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      setQuery(renderer, 'zh-Hant');

      expect(rowLabels(renderer)).toEqual(['繁體中文']);

      renderer.unmount();
    });

    it('finds a gateway language by its name in the UI language', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      setQuery(renderer, 'Arabisch');

      expect(rowLabels(renderer)).toEqual(['العربية']);

      renderer.unmount();
    });

    it('finds a device language by its name in the UI language', async () => {
      deviceState.current = {
        languages: ['de-DE', 'ar-SA'],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
      const renderer = await mountSheet();

      setQuery(renderer, 'Arabisch');

      expect(rowLabels(renderer)).toEqual(['العربية']);

      renderer.unmount();
    });

    it('collates the gateway language list by endonym', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();

      const labels = rowLabels(renderer).slice(1);
      expect(labels).toEqual(labels.toSorted((a, b) => a.localeCompare(b)));

      renderer.unmount();
    });

    it('keeps the same list data identity when the gateway sheet re-renders without a query change', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();
      const data = listData(renderer);

      await act(async () => {
        renderer.update(createElement(VoiceLanguagePickerSheet));
        await Promise.resolve();
      });

      // The gateway option array is built once per translation function, so an
      // unrelated re-render hands the list the same `data` identity and no mounted
      // row re-renders.
      expect(listData(renderer)).toBe(data);

      renderer.unmount();
    });

    it('folds only the query and reuses the gateway selection across searches', async () => {
      preferenceState.gatewayEnabled = true;
      const renderer = await mountSheet();
      workCount.foldForSearch = 0;
      workCount.resolveSelection = 0;

      setQuery(renderer, 'turk');
      setQuery(renderer, 'arab');

      expect(workCount.foldForSearch).toBe(2);
      expect(workCount.resolveSelection).toBe(0);

      renderer.unmount();
    });

    it('folds only the query and reuses the device selection across searches', async () => {
      deviceState.current = {
        languages: DEVICE_LOCALES,
        isLoading: false,
        isError: false,
        refetch: vi.fn<() => void>(),
      };
      const renderer = await mountSheet();
      workCount.foldForSearch = 0;
      workCount.resolveSelection = 0;

      setQuery(renderer, 'ger');
      setQuery(renderer, 'es');

      expect(workCount.foldForSearch).toBe(2);
      expect(workCount.resolveSelection).toBe(0);

      renderer.unmount();
    });
  });
});
