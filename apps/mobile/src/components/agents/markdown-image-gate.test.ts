import { type TFunction } from 'i18next';
import { marked } from 'marked';
import { describe, expect, it, vi } from 'vitest';

import { findMarkdownImages, gateMarkdownImages, parseImageLoadUrl } from './markdown-image-gate';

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

describe('gateMarkdownImages', () => {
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

  it('rewrites a multiline blockquote image with an entity-encoded destination', () => {
    const value = '> ![a](\n> https://evil.example/&#46;x.png)';
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it('rewrites a multiline list image with a backslash-escaped destination', () => {
    const value = '- ![a](\n  https://evil.example/\\.x.png)';
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it('rewrites a CRLF image with an entity-encoded destination', () => {
    const value = '![a](\r\nhttps://evil.example/&#46;x.png)';
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it('rewrites a table-cell image whose destination escapes a pipe', () => {
    const value = '| ![a](https://evil.example/x\\|y.png) |\n| --- |';
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it('rewrites a reference-style image split across blockquote lines', () => {
    const value = '> ![a\n> b][pic]\n\n[pic]: https://evil.example/&#46;x.png';
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it.each([1, 8, 9])('gates a table-cell image with %i literal code-fence copies', decoys => {
    const table = '| ![a](https://evil.example/x\\|y.png) |\n| --- |';
    const literal = '![a](https://evil.example/x|y.png)';
    const fence = ['```', ...Array.from({ length: decoys }, () => literal), '```'].join('\n');
    const gated = gate(`${table}\n\n${fence}`);
    expect(findMarkdownImages(gated)).toEqual([]);
    if (decoys === 1) {
      expect(gated).toContain(fence);
    }
  });

  it('preserves a code-span literal while gating a multiline blockquote image', () => {
    const decoy = '`![a](\nhttps://evil.example/&#46;x.png)`';
    const value = `> ![a](\n> https://evil.example/&#46;x.png)\n\n${decoy}`;
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain(decoy);
  });

  it('does not form an image when an unescaped exclamation precedes a gated image', () => {
    const gated = gate('!![a](https://evil.example/x.png)');
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain('kilo-image-load:');
  });

  it('keeps an allowed image intact while gating a blocked multiline image', () => {
    const allowed = '![ok](https://good.example/ok.png)';
    const value = `${allowed}\n\n> ![bad](\n> https://evil.example/&#46;x.png)`;
    const blocked = findMarkdownImages(value).filter(image =>
      image.href.startsWith('https://evil.example/')
    );
    const gated = gateMarkdownImages(value, blocked, t);
    expect(gated).toContain(allowed);
    const remaining = findMarkdownImages(gated);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.href).toBe('https://good.example/ok.png');
  });

  it('gates a table-cell image with a three-backslash pipe escape and keeps a code sample', () => {
    const code = ['```', IMAGE, '```'].join('\n');
    const row = String.raw`| ![a](https://evil.example/x\\\|y.png) |`;
    const value = `${row}\n| --- |\n\n${code}`;
    expect(findMarkdownImages(value)).toHaveLength(1);
    const gated = gate(value);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated).toContain(code);
    expect(gated).toContain('kilo-image-load:');
  });

  it('keeps an allowed shortcut image while gating a table image with an escaped pipe', () => {
    const allowed = '![a]';
    const definition = '[a]: https://good.example/ok.png';
    const row = String.raw`| ![a](https://evil.example/x\\\|y.png) |`;
    const value = `${definition}\n\n${allowed}\n\n${row}\n| --- |`;
    const images = findMarkdownImages(value);
    expect(images).toHaveLength(2);
    const blocked = images.filter(image => image.href.startsWith('https://evil.example/'));
    expect(blocked).toHaveLength(1);
    const gated = gateMarkdownImages(value, blocked, t);
    expect(gated).toContain(allowed);
    const remaining = findMarkdownImages(gated);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.href).toBe('https://good.example/ok.png');
  });

  it('uses each image link state when pipe spellings share a canonical form', () => {
    const linked = String.raw`[![a\|b](https://evil.example/x|y.png)](https://outer.example/)`;
    const plain = String.raw`![a|b](https://evil.example/x|y.png)`;
    const value = [linked, ...Array.from({ length: 9 }, () => plain)].join('\n\n');
    const blocked = findMarkdownImages(value).filter(image =>
      image.href.startsWith('https://evil.example/')
    );
    expect(blocked).toHaveLength(10);
    const gated = gateMarkdownImages(value, blocked, t);
    expect(gated.match(/kilo-image-load:/g)).toHaveLength(9);
    expect(gated).toContain('https://outer.example/');
  });

  it('uses each link state for identical raw spellings', () => {
    const linked = '[![a](https://evil.example/x.png)](https://outer.example/)';
    const plain = '![a](https://evil.example/x.png)';
    const value = [linked, plain].join('\n\n');
    const blocked = findMarkdownImages(value);
    expect(blocked).toHaveLength(2);
    const gated = gateMarkdownImages(value, blocked, t);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated.match(/kilo-image-load:/g)).toHaveLength(1);
    expect(gated).toContain('https://outer.example/');
  });

  it('gates a five-backslash table image while keeping allowed copies and inline code', () => {
    const pipe = `${'\\'.repeat(5)}|`;
    const allowed = `| ![ok](https://good.example/x${pipe}y.png) |\n| --- |`;
    const row = `| ![bad](https://evil.example/x${pipe}y.png) |\n| --- |`;
    const inlineCode = '`![bad](https://evil.example/x.png)`';
    const value = `${allowed}\n\n${row}\n\n${inlineCode}`;
    const images = findMarkdownImages(value);
    expect(images).toHaveLength(2);
    const blocked = images.filter(image => image.href.startsWith('https://evil.example/'));
    expect(blocked).toHaveLength(1);
    const gated = gateMarkdownImages(value, blocked, t);
    expect(gated).toContain(allowed);
    expect(gated).toContain(inlineCode);
    expect(gated.match(/kilo-image-load:/g)).toHaveLength(1);
    const remaining = findMarkdownImages(gated);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.href.startsWith('https://good.example/')).toBe(true);
  });

  it('gates many images whose pipe escapes share one canonical form', () => {
    const escapedPipe = String.raw`\|`;
    let alts = [''];
    for (let bit = 0; bit < 12; bit += 1) {
      const next: string[] = [];
      for (const alt of alts) {
        next.push(`${alt}a|`, `${alt}a${escapedPipe}`);
      }
      alts = next;
    }
    const rows = alts.map(alt => `![${alt}](https://evil.example/x.png)`);
    const value = rows.join('\n\n');
    const blocked = findMarkdownImages(value);
    expect(blocked).toHaveLength(alts.length);
    const gated = gateMarkdownImages(value, blocked, t);
    expect(findMarkdownImages(gated)).toEqual([]);
    expect(gated.match(/kilo-image-load:/g)).toHaveLength(alts.length);
  });
});
