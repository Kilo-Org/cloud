import { extractSearchUrls } from './tool-search';

const parenthesizedUrls = [
  'https://en.wikipedia.org/wiki/Rust_(programming_language)',
  'https://example.com/docs/function(arg(nested))',
  'https://example.com/docs/(outer(inner))/next',
  'https://example.com/search?q=(outer(inner))',
  'https://example.com/search?q=(outer(inner))&lang=rust',
  'https://example.com/(one(two(three)))/find?q=(alpha(beta))#section',
];

describe('extractSearchUrls', () => {
  it.each(parenthesizedUrls)('preserves balanced and nested URL parentheses: %s', url => {
    expect(extractSearchUrls(url)).toEqual([url]);
  });

  it.each(parenthesizedUrls)(
    'separates URL parentheses from Markdown and prose wrappers: %s',
    url => {
      expect(extractSearchUrls(`[result](${url}), <${url}> \`${url}\` (${url}). ${url}!?`)).toEqual(
        [url]
      );
    }
  );

  it('extracts IPv6 host URLs', () => {
    expect(extractSearchUrls('See https://[2001:db8::1]/docs.')).toEqual([
      'https://[2001:db8::1]/docs',
    ]);
  });

  it('extracts native, Markdown, and plain-text links in output order', () => {
    const output = [
      'Title: A result',
      'URL: https://example.com/docs',
      '[Another result](https://example.org/api?q=tools&limit=2)',
      'See <http://localhost:3000/readme> and `https://example.net/code`.',
    ].join('\n');

    expect(extractSearchUrls(output)).toEqual([
      'https://example.com/docs',
      'https://example.org/api?q=tools&limit=2',
      'http://localhost:3000/readme',
      'https://example.net/code',
    ]);
  });

  it('removes trailing prose punctuation and deduplicates repeated links', () => {
    expect(
      extractSearchUrls(
        'https://example.com/docs, https://example.com/docs. [docs](https://example.com/docs) https://example.org/api!?'
      )
    ).toEqual(['https://example.com/docs', 'https://example.org/api']);
  });

  it('keeps query parameters and fragments intact', () => {
    expect(extractSearchUrls('https://example.com/search?q=a%20b&lang=ts#results')).toEqual([
      'https://example.com/search?q=a%20b&lang=ts#results',
    ]);
  });

  it('accepts case-insensitive HTTP schemes', () => {
    expect(extractSearchUrls('HTTPS://example.com/docs')).toEqual(['HTTPS://example.com/docs']);
  });

  it.each([
    undefined,
    '',
    ' \n ',
    'No results found',
    'javascript:alert(1) data:text/html,<script>alert(1)</script> file:///etc/passwd',
    'ftp://example.com/file //example.com/relative /local/path',
    'mailto:someone@example.com tel:1234567890 custom://example.com',
    'example.com www.example.org someone@example.com 127.0.0.1',
    'https:// https://? https://# https://%invalid',
  ])('returns no links for empty, unsafe, or invalid output: %s', output => {
    expect(extractSearchUrls(output)).toEqual([]);
  });

  it('extracts repeated parenthesized URL prefixes without rescanning remaining output', () => {
    const output = 'http://example.com/()<'.repeat(20_000);
    const originalExec = RegExp.prototype.exec;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source === '[()]' || this.source === '^\\S*' || this.source === '[.,;:!?]+$') {
        throw new Error(`Unexpected full-tail regex scan: ${this.source}`);
      }
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(output)).toEqual(['http://example.com/()']);
    } finally {
      exec.mockRestore();
    }
  });

  it('trims long non-trailing punctuation runs without regex backtracking', () => {
    const url = `https://example.com/${'.'.repeat(50_000)}x`;
    const originalExec = RegExp.prototype.exec;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source === '[()]' || this.source === '^\\S*' || this.source === '[.,;:!?]+$') {
        throw new Error(`Unexpected full-tail regex scan: ${this.source}`);
      }
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(url)).toEqual([url]);
    } finally {
      exec.mockRestore();
    }
  });

  it('keeps internal punctuation runs after parenthesized URL paths', () => {
    const urls = [
      `https://example.com/(a)${'.'.repeat(200)}x`,
      `https://${'u'.repeat(49)}@example.com/(a)${'.'.repeat(200)}x`,
    ];
    expect(extractSearchUrls(urls.join(' '))).toEqual(urls);
  });

  it('keeps quoted and bracketed URL path content after parentheses', () => {
    const urls = [
      `https://example.com/(a)"${'a'.repeat(10)}>${'b'.repeat(50)}"${'c'.repeat(50)}`,
      `https://example.com/(a)[${'a'.repeat(10)}>${'b'.repeat(50)}]${'c'.repeat(50)}`,
      `https://example.com/(a)[${'a'.repeat(10)}<${'b'.repeat(50)}]${'c'.repeat(50)}`,
      `https://example.com/(a){${'a'.repeat(10)})${'b'.repeat(50)}}${'c'.repeat(50)}`,
      `https://example.com/(a)"${'a'.repeat(10)})${'b'.repeat(50)}"${'c'.repeat(50)}`,
      `https://example.com/(a)'${'a'.repeat(10)}>${'b'.repeat(50)}'${'c'.repeat(50)}`,
    ];
    expect(extractSearchUrls(urls.join(' '))).toEqual(urls);
  });

  it('handles nested bracketed and braced path content after parentheses', () => {
    const urls = [
      'https://example.com/(a)[[x]tail]',
      'https://example.com/(a){{x}tail}',
      'https://example.com/(a)[[x]](c)',
      'https://example.com/(a){{x}}(c)',
      'https://example.com/(a)[[x<y]]tail',
      'https://example.com/(a){{x<y}}tail',
    ];
    expect(extractSearchUrls(urls.join(' '))).toEqual(urls);
  });

  it('stops at repeated unclosed brackets without rescanning remaining output', () => {
    const output = 'https://example.com/(a)[<'.repeat(20_000);
    const originalExec = RegExp.prototype.exec;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source.startsWith('^\\/\\/') && input.length > 1_000) {
        throw new Error('Unexpected full-tail schema scan');
      }
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(output)).toEqual(['https://example.com/(a)']);
    } finally {
      exec.mockRestore();
    }
  });

  it('stops path scanning when the authority prefix cannot match', () => {
    const output = `https://${'a'.repeat(80)}/(a)[<`.repeat(2_000) + ']'.repeat(2_000);
    const originalExec = RegExp.prototype.exec;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source.startsWith('^\\/\\/') && input.length > 1_000) {
        throw new Error('Unexpected full-tail schema scan');
      }
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(output)).toEqual([]);
    } finally {
      exec.mockRestore();
    }
  });

  it('preserves URLs longer than the default linkify length limit', () => {
    const url = `https://example.com/${'a'.repeat(20_000)}`;
    expect(extractSearchUrls(url)).toEqual([url]);
  });

  it('keeps long dot and exclamation runs without repeated scanning', () => {
    const urls = [
      `https://example.com/${'.'.repeat(200_000)}x`,
      `https://example.com/${'!'.repeat(200_000)}x`,
    ];
    expect(extractSearchUrls(urls.join(' '))).toEqual(urls);
  });

  it('treats unmatched outer brackets as unclosed alongside inner pairs', () => {
    expect(extractSearchUrls('https://example.com/(a)[[x]')).toEqual(['https://example.com/(a)']);
    expect(extractSearchUrls('https://example.com/(a){{x}')).toEqual(['https://example.com/(a)']);
  });

  it('keeps parenthesis depth scoped to the surrounding path segment', () => {
    expect(extractSearchUrls('https://example.com/(a)[(]b)')).toEqual([
      'https://example.com/(a)[(]b',
    ]);
    expect(extractSearchUrls('https://example.com/(a){(}b)')).toEqual([
      'https://example.com/(a){(}b',
    ]);
  });

  it('tracks path starts after a trailing-dot host', () => {
    expect(extractSearchUrls('https://example.com./path')).toEqual(['https://example.com']);
    expect(extractSearchUrls('https://user@example.com./path')).toEqual([
      'https://user@example.com',
    ]);
  });

  it('keeps the maximum userinfo length before the authority separator', () => {
    const url = `https://${'u'.repeat(50)}@example.com/path`;
    expect(extractSearchUrls(url)).toEqual([url]);
  });

  it('keeps query and fragment content containing at signs', () => {
    const value = 'u'.repeat(60);
    const queryUrl = `https://example.com?email=${value}@example.com&cc=other`;
    const fragmentUrl = `https://example.com#email=${value}@example.com&next`;
    expect(extractSearchUrls(queryUrl)).toEqual([queryUrl]);
    expect(extractSearchUrls(fragmentUrl)).toEqual([fragmentUrl]);
  });

  it('does not rescan suffixes after repeated trailing-dot hosts', () => {
    const output = 'https://example.com./'.repeat(20_000);
    const originalExec = RegExp.prototype.exec;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source.startsWith('^\\/\\/') && input.length > 1_000) {
        throw new Error('Unexpected full-tail schema scan');
      }
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(output)).toEqual(['https://example.com']);
    } finally {
      exec.mockRestore();
    }
  });

  it('validates a long parenthesized URL without repeated prefix matching', () => {
    const url = `https://example.com/(a)${','.repeat(20_000)}`;
    const originalExec = RegExp.prototype.exec;
    let schemaExecutions = 0;
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string
    ) {
      if (this.source.startsWith('^\\/\\/')) schemaExecutions++;
      return originalExec.call(this, input);
    });
    try {
      expect(extractSearchUrls(url)).toEqual(['https://example.com/(a)']);
    } finally {
      exec.mockRestore();
    }
    expect(schemaExecutions).toBeLessThanOrEqual(8);
  });
});
