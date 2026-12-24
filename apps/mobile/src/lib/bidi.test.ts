import { describe, expect, it } from 'vitest';

import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';

const LRI = '\u2066';
const RLI = '\u2067';
const FSI = '\u2068';
const PDI = '\u2069';
const RLO = '\u202E';

describe.each([
  ['isolateBidiText', isolateBidiText, FSI],
  ['isolateLtrBidiText', isolateLtrBidiText, LRI],
])('%s', (_name, isolate, open) => {
  it('does not let a close and an override inside the text escape the isolate', () => {
    expect(isolate(`safe${PDI}${RLO}gnp.exe`)).toBe(`${open}safegnp.exe${PDI}`);
  });

  it('closes an isolate the text leaves open', () => {
    expect(isolate(`name${RLI}tail`)).toBe(`${open}name${RLI}tail${PDI}${PDI}`);
  });

  it('keeps a balanced isolate a caller placed inside', () => {
    expect(isolate(`by ${FSI}Ada${PDI} now`)).toBe(`${open}by ${FSI}Ada${PDI} now${PDI}`);
  });
});
