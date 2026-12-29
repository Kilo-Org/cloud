import { v4, v5, v7, validate, version } from 'uuid';

describe('uuid named exports', () => {
  it('generates and inspects v4, v5, and v7 identifiers', () => {
    const v4Id = v4();
    expect(validate(v4Id)).toBe(true);
    expect(version(v4Id)).toBe(4);

    const v7Id = v7({ msecs: 1_700_000_000_000 });
    expect(validate(v7Id)).toBe(true);
    expect(version(v7Id)).toBe(7);

    const namespace = '00000000-0000-4000-8000-000000000001';
    const v5Id = v5('example', namespace);
    expect(validate(v5Id)).toBe(true);
    expect(version(v5Id)).toBe(5);
  });
});
