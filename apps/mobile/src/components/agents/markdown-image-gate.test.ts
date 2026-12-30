/* oxlint-disable max-lines -- image discovery, cache bounds, and incremental streaming share one suite */
import { type TFunction } from 'i18next';
import { marked } from 'marked';
import { describe, expect, it, vi } from 'vitest';

import {
  clearMarkdownImageDiscoveryCache,
  findMarkdownImages,
  findMarkdownImagesIncremental,
  gateMarkdownImages,
  htmlImagesToMarkdown,
  MARKDOWN_IMAGE_CACHE_MAX_CHARACTERS,
  MARKDOWN_IMAGE_CACHE_MAX_ENTRIES,
  MARKDOWN_IMAGE_CACHE_TTL_MS,
  type MarkdownImageGateVerification,
  type MarkdownImagesSnapshot,
  parseImageLoadUrl,
} from './markdown-image-gate';
import { clearMarkdownParseCachesForTests } from './markdown-parse-cache';
import { countMarkdownWork } from './markdown-work-counter.test-helpers';

// The trusted-image-host store reaches SecureStore, Sentry and the toast
// bridge on import; this suite only rewrites markdown.
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const t = ((key: string) => key) as unknown as TFunction;
const IMAGE = '![a](https://evil.example/x.png)';

function gate(value: string): string {
  return gateMarkdownImages(value, findMarkdownImages(value), t);
}

describe('parseImageLoadUrl', () => {
  const encoded = encodeURIComponent('https://example.com/a b.png');

  it('decodes the payload of a gated image Load link', () => {
    expect(parseImageLoadUrl(`kilo-image-load:${encoded}`)).toBe('https://example.com/a b.png');
  });

  it('returns null for a link without the scheme', () => {
    expect(parseImageLoadUrl('https://example.com/x.png')).toBeNull();
  });

  it.each(['kilo-image-load:%', 'kilo-image-load:%E0%A4%A'])(
    'returns null for a malformed percent escape %s',
    url => {
      expect(() => decodeURIComponent(url.slice('kilo-image-load:'.length))).toThrow();
      expect(parseImageLoadUrl(url)).toBeNull();
    }
  );
});

describe('htmlImagesToMarkdown', () => {
  const TAG = '<img src="https://evil.example/x.png" width="1" alt="a|b">';

  it.each([
    ['a table cell', `| a |\n| - |\n| ${TAG} |`],
    ['a list item', `- item ${TAG}`],
    ['a quoted line', `> ${TAG}`],
  ])('hands an image in %s to the gate', (_place, value) => {
    const markdown = htmlImagesToMarkdown(value);
    expect(markdown).not.toContain('<img');
    expect(findMarkdownImages(markdown).map(image => image.href)).toEqual([
      'https://evil.example/x.png',
    ]);
    expect(findMarkdownImages(gate(markdown))).toEqual([]);
  });

  it('keeps only the alt text of an image that is not HTTPS', () => {
    expect(htmlImagesToMarkdown('- <img src="http://evil.example/x.png" alt="shot">')).toBe(
      '- shot'
    );
  });

  it('escapes a tag that the source spells across quoted lines', () => {
    const markdown = htmlImagesToMarkdown('> <img width="1"\n> src="https://evil.example/x.png">');
    expect(markdown).not.toContain('<img');
  });

  it('leaves a tag in code alone', () => {
    const value = `- \`${TAG}\``;
    expect(htmlImagesToMarkdown(value)).toBe(value);
  });

  it('keeps a tag with an escaped pipe in the code of a table cell', () => {
    const tag = TAG.replace('|', String.raw`\|`);
    const row = (cell: string) => `| a |\n| - |\n| ${cell} |`;

    expect(htmlImagesToMarkdown(row(`\`${tag}\``))).toBe(row(`\`${tag}\``));
    expect(htmlImagesToMarkdown(row(`\`${tag}\` ${tag}`))).toBe(
      row(`\`${tag}\` ![a b](https://evil.example/x.png)`)
    );
  });

  it('rewrites the image and keeps the copies of the same tag in code', () => {
    const code = `\`\`\`html\n${TAG}\n\`\`\``;
    const markdown = htmlImagesToMarkdown(`${code}\n\n- \`${TAG}\` ${TAG}`);

    expect(markdown).toContain(code);
    expect(markdown).toContain(`- \`${TAG}\` ![a b](https://evil.example/x.png)`);
  });

  it('skips the verification lex when no HTML image candidate remains', () => {
    clearMarkdownParseCachesForTests();
    const lexer = vi.spyOn(marked, 'lexer');
    try {
      const markdown = htmlImagesToMarkdown('- <img src="https://evil.example/x.png" alt="shot">');
      expect(markdown).toBe('- ![shot](https://evil.example/x.png)');
      expect(lexer).toHaveBeenCalledTimes(1);
    } finally {
      lexer.mockRestore();
      clearMarkdownParseCachesForTests();
    }
  });
});

describe('gateMarkdownImages', () => {
  it('leaves no image when the parser spells its URL differently from the source', () => {
    const value = ['> ![a', String.raw`> b](https://evil.example/x\_y.png)`].join('\n');
    const images = findMarkdownImages(value);
    expect(images.map(image => value.includes(image.href))).toEqual([false]);

    expect(findMarkdownImages(gate(value))).toEqual([]);
  });

  it('rewrites an image and leaves no fetchable copy', () => {
    const gated = gate(`before ${IMAGE} after`);
    expect(gated).not.toContain(IMAGE);
    expect(gated).toContain('kilo-image-load:');
  });

  it('leaves a copy inside a fenced code block alone', () => {
    const gated = gate(`${IMAGE}\n\n\`\`\`\n${IMAGE}\n\`\`\``);
    expect(gated.startsWith('[')).toBe(true);
    expect(gated).toContain(`\`\`\`\n${IMAGE}\n\`\`\``);
  });

  it('rewrites the real image when a fake fence hides it and a literal copy stands outside', () => {
    // `marked` rejects a backtick fence whose info string holds a backtick, so
    // the middle line is a real image and the closing ``` opens a code block.
    const value = `\`\`\`foo\`bar\n${IMAGE}\n\`\`\`\n\\${IMAGE}`;
    expect(findMarkdownImages(value)).toHaveLength(1);
    expect(findMarkdownImages(gate(value))).toEqual([]);
  });

  it('leaves an escaped copy alone and rewrites the real one', () => {
    const gated = gate(`\\${IMAGE} and ${IMAGE}`);
    expect(gated.startsWith(`\\${IMAGE} and [`)).toBe(true);
  });

  it('rewrites an image whose URL cannot be percent-encoded without a load link', () => {
    const value = '![a](https://evil.example/\uD800.png)';
    const [image] = findMarkdownImages(value);
    expect(image).toBeDefined();
    if (image) {
      expect(() => encodeURIComponent(image.href)).toThrow();
    }
    const gated = gate(value);
    expect(gated).not.toContain('kilo-image-load:');
    expect(gated).not.toContain('![');
    expect(gated).not.toContain('](');
  });

  it('rewrites every copy without lexing per copy once the probe budget is spent', () => {
    const lexer = vi.spyOn(marked, 'lexer');
    const value = `${Array.from({ length: 50 }, () => IMAGE).join('\n\n')}\n\n\\${IMAGE}`;
    const images = findMarkdownImages(value);
    lexer.mockClear();
    const gated = gateMarkdownImages(value, images, t);
    expect(lexer).not.toHaveBeenCalled();
    expect(gated).not.toContain(IMAGE);
    lexer.mockRestore();
  });

  it.each([
    ['a plain URL', 'https://evil.example/x.png'],
    ['an escaped URL', String.raw`https://evil.example/x\_y.png`],
    ['an entity URL', 'https://evil.example/x&amp;y.png'],
    ['an HTTP URL', 'http://evil.example/x.png'],
  ])('rewrites a multiline quoted image when a literal copy matches %s', (_label, href) => {
    const image = `![a\nb](${href})`;
    const value = `> ![a\n> b](${href})\n\n\`${image}\``;

    expect(findMarkdownImages(value).map(found => found.raw)).toEqual([image]);
    expect(findMarkdownImages(gate(value))).toEqual([]);
  });

  it('rewrites a multiline quoted image when literal copies exhaust probing', () => {
    const href = 'https://evil.example/x.png';
    const image = `![a\nb](${href})`;
    const copies = Array.from({ length: 9 }, () => `\`${image}\``).join('\n\n');
    const value = `> ![a\n> b](${href})\n\n${copies}`;

    expect(findMarkdownImages(value).map(found => found.raw)).toEqual([image]);
    expect(findMarkdownImages(gate(value))).toEqual([]);
  });

  it('writes remaining images out as text when an unfound href reshapes another URL', () => {
    const short = 'https://evil.example/x';
    const long = `https://other.example/?u=${short}`;
    const value = `> ![a\n> b](${short})\n\n> ![c\n> d](${long})`;

    expect(findMarkdownImages(value).map(found => found.href)).toEqual([short, long]);
    expect(findMarkdownImages(gate(value))).toEqual([]);
  });

  it('keeps an allowed image when another image is rewritten', () => {
    const allowed = '![ok](https://good.example/ok.png)';
    const value = `${allowed}\n\n${IMAGE}`;
    const blocked = findMarkdownImages(value).filter(
      image => image.href === 'https://evil.example/x.png'
    );

    const gated = gateMarkdownImages(value, blocked, t);
    expect(gated).toContain(allowed);
    expect(findMarkdownImages(gated).map(image => image.href)).toEqual([
      'https://good.example/ok.png',
    ]);
  });

  it('uses discovery offsets to separate a real image from literal copies without probing', () => {
    clearMarkdownParseCachesForTests();
    const value = `\\${IMAGE} and ${IMAGE}`;
    const images = findMarkdownImages(value);
    expect(images).toHaveLength(1);
    const lexer = vi.spyOn(marked, 'lexer');
    let gated = '';
    try {
      gated = gateMarkdownImages(value, images, t);
      // One verification lex remains for the escaped copy, but no
      // per-occurrence probe lexes the whole value.
      expect(lexer).toHaveBeenCalledTimes(1);
    } finally {
      lexer.mockRestore();
      clearMarkdownParseCachesForTests();
    }
    expect(gated.startsWith(`\\${IMAGE} and [`)).toBe(true);
    expect(findMarkdownImages(gated)).toEqual([]);
  });

  it('does not spend the probe budget on images located by discovery offsets', () => {
    clearMarkdownParseCachesForTests();
    const images = Array.from(
      { length: 5 },
      (_, index) => `![img${index}](https://evil.example/${index}.png)`
    );
    const value = images.map(image => `\\${image} and ${image}`).join('\n\n');
    const discovered = findMarkdownImages(value);
    expect(discovered).toHaveLength(images.length);
    const lexer = vi.spyOn(marked, 'lexer');
    let gated = '';
    try {
      gated = gateMarkdownImages(value, discovered, t);
      expect(lexer).toHaveBeenCalledTimes(1);
    } finally {
      lexer.mockRestore();
      clearMarkdownParseCachesForTests();
    }
    for (const image of images) {
      expect(gated).toContain(`\\${image} and [`);
    }
    expect(findMarkdownImages(gated)).toEqual([]);
  });

  it('verifies streamed appends from the tail and reuses the original discovery', () => {
    clearMarkdownParseCachesForTests();
    const allowed = '![ok](https://good.example/ok.png)';
    const blockedImage = '![bad](https://evil.example/x.png)';
    let value = `${allowed}\n\n${'Filler paragraph with words.\n\n'.repeat(20)}${blockedImage}\n\n`;
    let discovery = findMarkdownImagesIncremental(value);
    const blocked = () => discovery.filter(image => image.href === 'https://evil.example/x.png');
    const verification: MarkdownImageGateVerification = {};
    const lexer = vi.spyOn(marked, 'lexer');
    const lexedCharacters: number[] = [];
    try {
      const first = gateMarkdownImages(value, blocked(), t, {
        discovery: discovery.snapshot,
        verification,
      });
      expect(first).toContain(allowed);
      expect(verification.previous).toBeDefined();
      for (let index = 0; index < 30; index += 1) {
        value += `Paragraph ${index} with more words.\n\n`;
        discovery = findMarkdownImagesIncremental(value, discovery.snapshot);
        lexer.mockClear();
        const gated = gateMarkdownImages(value, blocked(), t, {
          discovery: discovery.snapshot,
          verification,
        });
        for (const call of lexer.mock.calls) {
          lexedCharacters.push(call[0].length);
        }
        expect(gated).toContain(allowed);
        expect(gated).not.toContain('https://evil.example/x.png');
      }
    } finally {
      lexer.mockRestore();
      clearMarkdownParseCachesForTests();
    }
    expect(Math.max(...lexedCharacters)).toBeLessThan(value.length / 2);
  });
});

describe('findMarkdownImagesIncremental', () => {
  const CORPUS = [
    'Before ![a](https://example.com/a.png) after\n\n',
    '- item ![b](https://example.com/b.png)\n  continuation ![c](https://example.com/c.png)\n\n',
    '> quoted ![d](https://example.com/d.png)\n\n',
    '```\n![not](https://example.com/code.png)\n```\n\n',
    '| h |\n| - |\n| ![e](https://example.com/e.png) |\n\n',
    '[shared]: https://example.com/r.png\n\n',
    '![ref][shared]\n\n',
    '[![badge](https://example.com/badge.png)](https://ci.example)\n\n',
    '![multi\nline](https://example.com/m.png)\n',
  ].join('');

  it('matches full-document discovery for every prefix of the streamed corpus', () => {
    let previous: MarkdownImagesSnapshot | undefined = undefined;
    for (let index = 1; index <= CORPUS.length; index += 1) {
      const value = CORPUS.slice(0, index);
      const incremental = findMarkdownImagesIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.images, `prefix ${index}`).toEqual(findMarkdownImages(value));
    }
  });

  it('matches full-document discovery when a definition precedes committed blocks', () => {
    const head = '[ref]: https://example.com/r.png\n\n![a](https://example.com/a.png)\n\nAfter';
    const first = findMarkdownImagesIncremental(head);
    expect(first.images).toEqual(findMarkdownImages(head));
    const extended = `${head}\n\nTail`;
    const second = findMarkdownImagesIncremental(extended, first.snapshot);
    expect(second.images).toEqual(findMarkdownImages(extended));
    expect(second.images.filter(image => image.href === 'https://example.com/a.png')).toHaveLength(
      1
    );

    const prefix = '[ref]: https://example.com/r.png\n\nPara 1\n\nPara 2';
    const before = findMarkdownImagesIncremental(prefix);
    expect(before.images).toEqual(findMarkdownImages(prefix));
    const resolved = `${prefix}\n\n![r][ref]`;
    const after = findMarkdownImagesIncremental(resolved, before.snapshot);
    expect(after.images).toEqual(findMarkdownImages(resolved));
    expect(after.images.map(image => image.href)).toEqual(['https://example.com/r.png']);
  });

  it('resolves a reference image when its definition arrives after committed blocks', () => {
    const chunks = ['![r][ref]\n\n', 'First paragraph\n\n', 'Second paragraph'];
    let value = '';
    let previous: MarkdownImagesSnapshot | undefined = undefined;
    for (const chunk of chunks) {
      value += chunk;
      const incremental = findMarkdownImagesIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.images).toEqual(findMarkdownImages(value));
    }
    expect(previous).toBeDefined();
    const resolved = `${value}\n\n[ref]: https://example.com/r.png`;
    const incremental = findMarkdownImagesIncremental(resolved, previous);
    expect(incremental.images).toEqual(findMarkdownImages(resolved));
    expect(incremental.images.map(image => image.href)).toEqual(['https://example.com/r.png']);
  });

  it('re-lexes only the tail and keeps cumulative lexer work linear across appends', () => {
    const stream = (steps: number) => {
      clearMarkdownParseCachesForTests();
      const lexer = vi.spyOn(marked, 'lexer');
      try {
        let value = 'Intro paragraph\n\n';
        let previous: MarkdownImagesSnapshot | undefined = undefined;
        let lexedCharacters = 0;
        let maxLexed = 0;
        const measured = countMarkdownWork(() => {
          for (let index = 0; index < steps; index += 1) {
            value += `Paragraph ${index} ![img](https://example.com/${index}.png)\n\n`;
            previous = findMarkdownImagesIncremental(value, previous).snapshot;
          }
        });
        expect(previous).toBeDefined();
        for (const call of lexer.mock.calls) {
          const source = call[0];
          lexedCharacters += source.length;
          maxLexed = Math.max(maxLexed, source.length);
        }
        return {
          work: measured.readUnits + measured.copiedUnits,
          characters: value.length,
          lexedCharacters,
          maxLexed,
        };
      } finally {
        lexer.mockRestore();
        clearMarkdownParseCachesForTests();
      }
    };

    const small = stream(100);
    const large = stream(400);
    expect(large.maxLexed).toBeLessThan(500);
    expect(large.lexedCharacters).toBeLessThan(small.lexedCharacters * 6);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });

  it('matches full-document discovery for CRLF input and non-append replacements', () => {
    const crlf =
      'Par\r\n![a](https://example.com/a.png)\r\n\r\nTail ![b](https://example.com/b.png)';
    let value = '';
    let previous: MarkdownImagesSnapshot | undefined = undefined;
    for (const chunk of crlf) {
      value += chunk;
      const incremental = findMarkdownImagesIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.images).toEqual(findMarkdownImages(value));
    }
    const replaced = findMarkdownImagesIncremental(
      'Plain ![c](https://example.com/c.png)',
      previous
    );
    expect(replaced.images).toEqual(findMarkdownImages('Plain ![c](https://example.com/c.png)'));
  });
});

describe('markdown image discovery cache', () => {
  it('bounds entries and character weight and clears through the parse-cache clearer', () => {
    const lexer = vi.spyOn(marked, 'lexer');
    clearMarkdownParseCachesForTests();
    try {
      const entries = Array.from(
        { length: MARKDOWN_IMAGE_CACHE_MAX_ENTRIES + 2 },
        (_, index) => `![a](https://example.com/${index}.png)`
      );
      for (const value of entries) {
        findMarkdownImages(value);
      }
      expect(lexer).toHaveBeenCalledTimes(entries.length);
      lexer.mockClear();

      findMarkdownImages(entries[0] ?? '');
      expect(lexer).toHaveBeenCalledTimes(1);
      lexer.mockClear();

      findMarkdownImages(entries.at(-1) ?? '');
      expect(lexer).not.toHaveBeenCalled();
      lexer.mockClear();

      clearMarkdownParseCachesForTests();
      findMarkdownImages(entries.at(-1) ?? '');
      expect(lexer).toHaveBeenCalledTimes(1);
      lexer.mockClear();

      clearMarkdownParseCachesForTests();
      const half = Math.floor(MARKDOWN_IMAGE_CACHE_MAX_CHARACTERS / 2) + 1000;
      const first = `${'a'.repeat(half)}![a](https://example.com/a.png)`;
      const second = `${'b'.repeat(half)}![b](https://example.com/b.png)`;
      findMarkdownImages(first);
      findMarkdownImages(second);
      expect(lexer).toHaveBeenCalledTimes(2);
      lexer.mockClear();

      findMarkdownImages(second);
      expect(lexer).not.toHaveBeenCalled();
      lexer.mockClear();

      findMarkdownImages(first);
      expect(lexer).toHaveBeenCalledTimes(1);
    } finally {
      lexer.mockRestore();
      clearMarkdownParseCachesForTests();
    }
  });

  it('expires entries after the TTL and can be cleared explicitly', () => {
    const lexer = vi.spyOn(marked, 'lexer');
    clearMarkdownImageDiscoveryCache();
    vi.useFakeTimers();
    try {
      const value = '![a](https://example.com/a.png)';
      findMarkdownImages(value);
      expect(lexer).toHaveBeenCalledTimes(1);
      lexer.mockClear();

      findMarkdownImages(value);
      expect(lexer).not.toHaveBeenCalled();

      vi.advanceTimersByTime(MARKDOWN_IMAGE_CACHE_TTL_MS + 1);
      findMarkdownImages(value);
      expect(lexer).toHaveBeenCalledTimes(1);
      lexer.mockClear();

      findMarkdownImages(value);
      expect(lexer).not.toHaveBeenCalled();

      clearMarkdownImageDiscoveryCache();
      findMarkdownImages(value);
      expect(lexer).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      lexer.mockRestore();
      clearMarkdownImageDiscoveryCache();
    }
  });
});
