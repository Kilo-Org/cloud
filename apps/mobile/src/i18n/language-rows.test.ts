import { describe, expect, it, vi } from 'vitest';

import { type foldForSearch } from './fold-for-search';
import { languagePickerItems, languageRows } from './language-rows';
import { SUPPORTED_LANGUAGES } from './languages';
import { type collator } from '@/lib/intl-cache';

const workCount = vi.hoisted(() => ({ foldForSearch: 0, collatorCompare: 0 }));

vi.mock('./fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: typeof foldForSearch }>();
  return {
    ...actual,
    foldForSearch: (value: string) => {
      workCount.foldForSearch += 1;
      return actual.foldForSearch(value);
    },
  };
});

vi.mock('@/lib/intl-cache', async importOriginal => {
  const actual = await importOriginal<{ collator: typeof collator }>();
  return {
    ...actual,
    collator: (locale: string, options?: Intl.CollatorOptions) => {
      const inner = actual.collator(locale, options);
      return {
        compare: (a: string, b: string) => {
          workCount.collatorCompare += 1;
          return inner.compare(a, b);
        },
      } as unknown as Intl.Collator;
    },
  };
});

describe('languageRows', () => {
  it('lists every supported language when the query is empty', () => {
    expect(languageRows('')).toHaveLength(SUPPORTED_LANGUAGES.length);
  });

  it('sorts by endonym', () => {
    const endonyms = languageRows('').map(row => row.endonym);
    expect(endonyms.toSorted((a, b) => a.localeCompare(b))).toEqual(endonyms);
  });

  it('matches the endonym without diacritics', () => {
    expect(languageRows('espanol').map(row => row.tag)).toContain('es');
    expect(languageRows('turkce').map(row => row.tag)).toContain('tr');
  });

  it('matches the English name and the tag', () => {
    expect(languageRows('german').map(row => row.tag)).toContain('de');
    expect(languageRows('zh-Hant').map(row => row.tag)).toContain('zh-Hant');
  });

  it('returns nothing when the query matches no language', () => {
    expect(languageRows('klingon')).toHaveLength(0);
  });

  it('matches the generated German names', () => {
    expect(languageRows('Arabisch', 'de').map(row => row.tag)).toContain('ar');
    expect(languageRows('Japanisch', 'de').map(row => row.tag)).toContain('ja');
    expect(languageRows('Brasilien', 'de').map(row => row.tag)).toContain('pt-BR');
  });

  it('matches the folded needle the user typed', () => {
    expect(languageRows('arabisch', 'de').map(row => row.tag)).toContain('ar');
  });

  it('matches a query whose letters are a compatibility form', () => {
    // A CJK input method or a paste produces full-width Latin; the row the
    // reader sees must still be the one that stays in the list.
    expect(languageRows('ＥＳＰＡＮＯＬ').map(row => row.tag)).toContain('es');
    expect(languageRows('ｔｕｒｋｃｅ').map(row => row.tag)).toContain('tr');
  });

  it('answers by endonym and English name under a UI language ICU cannot fully name', () => {
    expect(languageRows('espanol', 'mg').map(row => row.tag)).toContain('es');
  });

  it('keeps every row in the same order the localized names add search terms', () => {
    expect(languageRows('', 'de').map(row => row.tag)).toEqual(
      languageRows('').map(row => row.tag)
    );
    expect(languageRows('', 'de')).toHaveLength(SUPPORTED_LANGUAGES.length);
  });

  it('keeps the English answers and the no-match state with a UI language', () => {
    expect(languageRows('german', 'en').map(row => row.tag)).toContain('de');
    expect(languageRows('klingon', 'de')).toHaveLength(0);
  });

  it('keeps endonym order while filtering', () => {
    const order = new Map(languageRows('', 'de').map((row, index) => [row.tag, index]));
    const positions = languageRows('a', 'de').map(row => order.get(row.tag) ?? -1);
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
  });

  it('folds only the query and reuses cached sorted rows across searches', () => {
    // Warm the per-UI cache for a language the other tests do not exercise.
    languageRows('', 'it');
    workCount.foldForSearch = 0;
    workCount.collatorCompare = 0;
    const queries = ['espanol', 'turkce', 'deutsch', 'zh-Hant', 'francais', 'japanese'];

    for (const query of queries) {
      expect(languageRows(query, 'it').length).toBeGreaterThan(0);
    }

    // One fold for each query needle; no row fields are refolded and the
    // cached order is never re-collated per query.
    expect(workCount.foldForSearch).toBe(queries.length);
    expect(workCount.collatorCompare).toBe(0);
  });
});

describe('languagePickerItems', () => {
  it('opens on the current group, then every language', () => {
    const items = languagePickerItems('', 'zu', false);
    expect(items.slice(0, 4).map(item => item.key)).toEqual([
      'section:current',
      'device',
      'zu',
      'section:all',
    ]);
  });

  it('does not repeat the pinned language in the full list', () => {
    const items = languagePickerItems('', 'zu', false);
    expect(items.filter(item => item.key === 'zu')).toHaveLength(1);
    expect(items.filter(item => item.kind === 'language')).toHaveLength(SUPPORTED_LANGUAGES.length);
  });

  it('pins nothing extra when the preference is the device language', () => {
    const items = languagePickerItems('', 'zu', true);
    expect(items.slice(0, 3).map(item => item.key)).toEqual([
      'section:current',
      'device',
      'section:all',
    ]);
    expect(items.filter(item => item.kind === 'language')).toHaveLength(SUPPORTED_LANGUAGES.length);
  });

  it('drops the groups while a query is active', () => {
    const items = languagePickerItems('german', 'zu', false);
    expect(items.every(item => item.kind === 'language')).toBe(true);
    expect(items.map(item => item.key)).toContain('de');
  });
});
