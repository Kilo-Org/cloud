import { COMBINING_MARKS } from './organization-group-member-search-combining-marks';

describe('COMBINING_MARKS', () => {
  const marks = Array.from(COMBINING_MARKS);

  it('lists unique, sorted Unicode scalar values', () => {
    const codePoints = marks.map(mark => mark.codePointAt(0) ?? 0);
    expect(codePoints.every(code => code < 0xd800 || code > 0xdfff)).toBe(true);
    expect(new Set(codePoints).size).toBe(codePoints.length);
    expect(codePoints).toEqual([...codePoints].sort((left, right) => left - right));
  });

  it('pins the checked-in set so a partial deletion cannot shrink the fold', () => {
    expect(marks).toHaveLength(1247);
    expect(marks[0]).toBe('\u005e');
    expect(marks.at(-1)).toBe('\u{1e94a}');
  });

  it('keeps the marks the fold relies on as diacritics and preserves non-diacritic marks', () => {
    // Sample long-standing marks rather than every entry: the checked-in set is
    // pinned to a Unicode version and may include code points the runtime does
    // not classify as `Diacritic` yet.
    // NFKD leaves these in place after decomposing Latin, Arabic and kana text.
    for (const mark of ['\u0301', '\u0300', '\u064e', '\u3099', '\u05b4', '\ua8e0', '\u{1e94a}']) {
      expect(marks).toContain(mark);
      expect(/\p{Diacritic}/u.test(mark)).toBe(true);
    }
    // U+0358 is a combining mark without the Diacritic property, so the fold must keep it.
    expect(marks).not.toContain('\u0358');
  });
});

describe('foldForSearch', () => {
  afterEach(() => {
    jest.dontMock('./organization-group-member-search-combining-marks');
    jest.resetModules();
  });

  it('folds diacritics, compatibility forms and Greek final sigma', async () => {
    jest.resetModules();
    const { foldForSearch } = await import('./organization-group-member-search');

    expect(foldForSearch('Núñez')).toBe('nunez');
    expect(foldForSearch('ガス')).toBe('カス');
    expect(foldForSearch('ΓΙΩΡΓΟΣ')).toBe('\u03b3\u03b9\u03c9\u03c1\u03b3\u03bf\u03c3');
    expect(foldForSearch('γιωργος')).toBe('\u03b3\u03b9\u03c9\u03c1\u03b3\u03bf\u03c3');
    expect(foldForSearch('Q\u0358X')).toBe('q\u0358x');
  });

  it('strips only the checked-in marks instead of querying the runtime property', async () => {
    jest.resetModules();
    jest.doMock('./organization-group-member-search-combining-marks', () => ({
      COMBINING_MARKS: '\u0300',
    }));
    const { foldForSearch } = await import('./organization-group-member-search');

    // U+0301 matches `\p{Diacritic}` at runtime, but it is not in the checked-in set.
    expect(foldForSearch('E\u0301')).toBe('e\u0301');
    expect(foldForSearch('E\u0300')).toBe('e');
  });
});
