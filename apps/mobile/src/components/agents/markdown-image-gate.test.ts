import { type TFunction } from 'i18next';
import { marked } from 'marked';
import { describe, expect, it, vi } from 'vitest';

import {
  findMarkdownImages,
  gateMarkdownImages,
  htmlImagesToMarkdown,
  parseImageLoadUrl,
} from './markdown-image-gate';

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
});
