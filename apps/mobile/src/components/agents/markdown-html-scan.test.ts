import { type TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';

import { convertHtmlToMarkdown, convertHtmlToMarkdownWithTail } from './markdown-html-convert';
import { scanMarkdownCode } from './markdown-html-scan';
import { findMarkdownImagesIncremental, gateMarkdownImages } from './markdown-image-gate';
import { countMarkdownWork } from './markdown-work-counter.test-helpers';

// The trusted-image-host store reaches SecureStore, Sentry and the toast
// bridge on import; these cases only convert and rewrite markdown.
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const t = ((key: string) => key) as unknown as TFunction;

const HEAD = '<b>head</b> x< ';
const TAIL = '<b>tail</b>';

describe('convertHtmlToMarkdown generated fixtures', () => {
  // This case also bounds deterministic work rather than wall clock; it is
  // omitted from the four-case measurements below. Both fixtures stay below
  // `MAX_CODE_SPANS` (4096) so the whole input is scanned rather than capped.
  it('converts the large fixture in work linear in the input', () => {
    const spans = 4_000;
    const small = `${HEAD}${'`a`b'.repeat(spans / 4)}${TAIL}`;
    const value = `${HEAD}${'`a`b'.repeat(spans)}${TAIL}`;
    expect(scanMarkdownCode(value).some(range => range.unclosed)).toBe(false);
    convertHtmlToMarkdown(`${HEAD}\`a\`b${TAIL}`);
    const smallWork = countMarkdownWork(() => void convertHtmlToMarkdown(small));
    let converted = '';
    const largeWork = countMarkdownWork(() => {
      converted = convertHtmlToMarkdown(value);
    });
    expect(largeWork.copiedUnits).toBeLessThan(smallWork.copiedUnits * 6 + value.length * 4);
    expect(largeWork.readUnits).toBeLessThan(smallWork.readUnits * 6 + value.length * 4);
    expect(converted).toBe(`**head** x< ${'`a`b'.repeat(spans)}**tail**`);
  });

  it('converts the short fixture exactly', () => {
    expect(convertHtmlToMarkdown(`${HEAD}${'`a`b'.repeat(20)}${TAIL}`)).toBe(
      `**head** x< ${'`a`b'.repeat(20)}**tail**`
    );
  });

  it('preserves closing emphasis in the generated fixture', () => {
    const value = `<b>${'`x` '.repeat(4097)}</b>`;
    expect(convertHtmlToMarkdown(value)).toBe(`**${'`x` '.repeat(4097).trimEnd()}** `);
  });

  // The four cases below bound deterministic work, not wall clock: a shared
  // runner cannot separate the old shape from a busy machine. The large fixture
  // case above uses the same approach but was not part of these measurements.
  // Measured on one VM, the earlier implementation ran the emphasis, root-break,
  // root-sibling and image fixtures in 1259 ms, 3217 ms, 1537 ms and 1088 ms
  // against 138 ms, 42 ms, 255 ms and 176 ms here. This branch's slowest case
  // was therefore only 4.3x under the earlier implementation's fastest, and a
  // suite-wide run on a loaded machine already pushed two of these fixtures
  // past the clock twice, so no clock value both failed the old shape and passed
  // this one.
  //
  // Each case measures the same pass on a quarter of the value and on all of
  // it. A per-construct tail walk grows about 16x at 4x input, while one pass
  // over each construct grows about 4x, so a bound of six times the quarter-size
  // work separates them with room for either shape's constant factor. The
  // `4 * value.length` allowance is there so an implementation that stops
  // copying entirely still passes; it cannot mask a quadratic shape, which
  // spends thousands of units per character. Every case warms its path with one
  // small call first, so the first call's compilation sits outside the
  // measurement.
  //
  // For the three convert cases the counter proves the conversion pass, not the
  // tokenizer: these cases compare copied work rather than characters read.
  it('joins many sibling emphasis tags in work linear in the input', () => {
    const siblings = 24_000;
    const small = `<p>${'<b>t</b>'.repeat(siblings / 4)}</p>`;
    const value = `<p>${'<b>t</b>'.repeat(siblings)}</p>`;
    convertHtmlToMarkdown('<p><b>t</b></p>');
    const smallWork = countMarkdownWork(() => void convertHtmlToMarkdown(small)).copiedUnits;
    let converted = '';
    const largeWork = countMarkdownWork(() => {
      converted = convertHtmlToMarkdown(value);
    }).copiedUnits;
    expect(largeWork).toBeLessThan(smallWork * 6 + value.length * 4);
    expect(converted).toBe('**t**'.repeat(siblings));
  });

  it('decides many root breaks in work linear in the input', () => {
    const breaks = 32_000;
    const small = `${'x<br>'.repeat(breaks / 4)}tail`;
    const value = `${'x<br>'.repeat(breaks)}tail`;
    convertHtmlToMarkdown('x<br>tail');
    const smallWork = countMarkdownWork(() => void convertHtmlToMarkdown(small)).copiedUnits;
    let converted = '';
    const largeWork = countMarkdownWork(() => {
      converted = convertHtmlToMarkdown(value);
    }).copiedUnits;
    expect(largeWork).toBeLessThan(smallWork * 6 + value.length * 4);
    expect(converted).toBe(`${'x\\\n'.repeat(breaks)}tail`);
  });

  it('converts many root-level siblings in work linear in the input', () => {
    const siblings = 40_000;
    const small = '<b>t</b>'.repeat(siblings / 4);
    const value = '<b>t</b>'.repeat(siblings);
    convertHtmlToMarkdown('<b>t</b>');
    const smallWork = countMarkdownWork(() => void convertHtmlToMarkdown(small)).copiedUnits;
    let converted = '';
    const largeWork = countMarkdownWork(() => {
      converted = convertHtmlToMarkdown(value);
    }).copiedUnits;
    expect(largeWork).toBeLessThan(smallWork * 6 + value.length * 4);
    expect(converted).toBe('**t**'.repeat(siblings));
  });

  it('keeps no-angle code-only markdown unchanged', () => {
    const block = '```ts\nconst x = 1;\n```';
    const inline = 'run `pnpm test`';
    expect(convertHtmlToMarkdown(block)).toBe(block);
    expect(convertHtmlToMarkdown(inline)).toBe(inline);
  });

  it('keeps streaming tail boundaries for no-angle code-only markdown', () => {
    const block = 'intro\n```ts\nconst x = 1';
    expect(convertHtmlToMarkdownWithTail(block)).toEqual({ markdown: block, tailStart: 6 });
    const inline = 'use `x`\nnext';
    expect(convertHtmlToMarkdownWithTail(inline)).toEqual({ markdown: inline, tailStart: 8 });
  });

  it('skips the HTML parse for no-angle code-only markdown', () => {
    const value = `\`\`\`ts\n${'const x = 1;\n'.repeat(2_000)}\`\`\``;
    const nativeLastIndexOf = Reflect.get(String.prototype, 'lastIndexOf') as (
      this: string,
      search: string,
      from?: number
    ) => number;
    let tagSearches = 0;
    let result: ReturnType<typeof convertHtmlToMarkdownWithTail> = {
      markdown: '',
      tailStart: 0,
    };
    const lastIndexOfSpy = vi
      .spyOn(String.prototype, 'lastIndexOf')
      .mockImplementation(function countLastIndexOf(
        this: string,
        search: string,
        from?: number
      ): number {
        if (search === '<') {
          tagSearches += 1;
        }
        return nativeLastIndexOf.call(this, search, from);
      } as never);
    try {
      result = convertHtmlToMarkdownWithTail(value);
    } finally {
      lastIndexOfSpy.mockRestore();
    }
    expect(result).toEqual({ markdown: value, tailStart: 0 });
    expect(tagSearches).toBe(0);
  });

  it('gates many distinct images in work linear in the input', () => {
    const count = 12_000;
    const imageMarkdown = (images: number): string =>
      Array.from(
        { length: images },
        (_, index) => `![i${index}](https://evil.example/${index}.png)`
      ).join('\n\n');
    const smallValue = imageMarkdown(count / 4);
    const smallImages = findMarkdownImagesIncremental(smallValue).images;
    expect(smallImages).toHaveLength(count / 4);
    const value = imageMarkdown(count);
    const images = findMarkdownImagesIncremental(value).images;
    expect(images).toHaveLength(count);
    const warm = '![i](https://evil.example/i.png)';
    gateMarkdownImages(warm, findMarkdownImagesIncremental(warm).images, t);
    // The lex and the lookup above are the caller's work; the gate's own pass is
    // what the counter covers, so each lex runs outside its measurement.
    const smallWork = countMarkdownWork(() => {
      gateMarkdownImages(smallValue, smallImages, t);
    }).readUnits;
    let gated = '';
    const largeWork = countMarkdownWork(() => {
      gated = gateMarkdownImages(value, images, t);
    }).readUnits;
    expect(largeWork).toBeLessThan(smallWork * 6 + value.length * 4);
    expect(gated).not.toContain('![');
    expect(gated.match(/kilo-image-load:/g)).toHaveLength(count);
  });
});

describe('scanMarkdownCode', () => {
  it('scans each inline-run backtick run at most once', () => {
    const build = (runs: number): string => {
      const gap = 'g'.repeat(runs);
      let value = '';
      for (let length = 1; length <= runs; length += 1) {
        value += `${'`'.repeat(length)}${gap}`;
      }
      return `${value}\n\n<b>tail</b>`;
    };
    const small = build(120);
    const value = build(240);
    scanMarkdownCode('`x``y');
    const smallWork = countMarkdownWork(() => void scanMarkdownCode(small)).readUnits;
    let ranges: ReturnType<typeof scanMarkdownCode> = [];
    const largeWork = countMarkdownWork(() => {
      ranges = scanMarkdownCode(value);
    }).readUnits;
    expect(largeWork).toBeLessThan(smallWork * 6 + value.length * 4);
    expect(ranges).toEqual([]);
  });

  it('preserves mid-run escapes and comment-skipped backticks', () => {
    expect(scanMarkdownCode('\\``x`<b>')).toEqual([{ start: 2, end: 5 }]);
    expect(scanMarkdownCode('<!-- `x` -->`a`')).toEqual([
      { start: 0, end: 12 },
      { start: 12, end: 15 },
    ]);
    expect(scanMarkdownCode('`a\\`<b>`')).toEqual([
      { start: 0, end: 4 },
      { start: 7, end: 8, unclosed: true },
    ]);
  });

  it('does not index paragraph breaks when there are no code spans', () => {
    const value = 'plain text without any code spans\n\n'.repeat(2_000);
    scanMarkdownCode('plain');
    const work = countMarkdownWork(() => void scanMarkdownCode(value)).readUnits;
    expect(work).toBeLessThan(value.length * 1.5);
  });

  it('keeps inline-run limits for spans after separators and blocks', () => {
    const fence = '```\ncode\n```';
    const value = `${fence}\n\n\`a\`b\n\n\`\`x`;
    expect(scanMarkdownCode(value)).toEqual([
      { start: 0, end: fence.length, block: true },
      { start: fence.length + 2, end: fence.length + 5 },
      { start: value.length - 3, end: value.length, unclosed: true },
    ]);
  });
});
