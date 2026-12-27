import { describe, expect, it } from 'vitest';
import { parseJsonc } from './helpers';

describe('parseJsonc', () => {
  it('strips block and line comments without altering strings', () => {
    const source = `{
      // line comment
      "url": "https://example.test/*not-a-comment*/",
      /* block
         comment */
      "nested": { "value": "//still-a-string" }, /* trailing */
    }`;

    expect(parseJsonc(source)).toEqual({
      url: 'https://example.test/*not-a-comment*/',
      nested: { value: '//still-a-string' },
    });
  });

  it('allows a trailing comma followed by comments before the closing brace or bracket', () => {
    const source = `{
      "items": [1, 2, /* last item */],
      "object": { "key": "value", // last entry
      },
    }`;

    expect(parseJsonc(source)).toEqual({
      items: [1, 2],
      object: { key: 'value' },
    });
  });
});
