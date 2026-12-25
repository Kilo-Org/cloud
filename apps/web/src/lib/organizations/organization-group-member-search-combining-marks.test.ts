import { COMBINING_MARKS } from './organization-group-member-search-combining-marks';

describe('COMBINING_MARKS', () => {
  it('matches the Unicode Diacritic property for the running runtime', () => {
    const marks: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) {
        continue;
      }
      const character = String.fromCodePoint(code);
      if (/\p{Diacritic}/u.test(character)) {
        marks.push(character);
      }
    }

    expect(COMBINING_MARKS).toBe(marks.join(''));
  });
});
