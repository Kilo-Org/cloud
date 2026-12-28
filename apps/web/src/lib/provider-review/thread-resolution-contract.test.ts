import { createHmac } from 'crypto';
import {
  THREAD_RESOLUTION_MARKER_PREFIX,
  deriveThreadResolutionManifestNonce,
  parseThreadResolutionManifest,
} from './thread-resolution-contract';

const SECRET = 'test-callback-token-secret';
const REVIEW_ID = 'review-1';
const nonce = deriveThreadResolutionManifestNonce(REVIEW_ID, SECRET);

const evidence = {
  commentId: 123,
  rootCause: 'The old lookup ignored the tenant id.',
  change: 'The lookup now scopes the query by tenant id.',
};

function marker(value: unknown, options: { nonce?: string | null; prefix?: string } = {}): string {
  const header = options.nonce === null ? '' : ` nonce=${options.nonce ?? nonce}`;
  return `${options.prefix ?? THREAD_RESOLUTION_MARKER_PREFIX}${header}\n${JSON.stringify(value)}\n-->`;
}

function parse(text: string, expectedNonce: string | null | undefined = nonce) {
  return parseThreadResolutionManifest(text, { expectedNonce });
}

describe('deriveThreadResolutionManifestNonce', () => {
  it('derives a deterministic 64-char hex HMAC with thread-resolution domain separation', () => {
    const expected = createHmac('sha256', SECRET)
      .update(`code-review-thread-resolution-manifest:v1:${REVIEW_ID}`)
      .digest('hex');
    expect(nonce).toBe(expected);
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveThreadResolutionManifestNonce(REVIEW_ID, SECRET)).toBe(nonce);
    expect(deriveThreadResolutionManifestNonce('review-2', SECRET)).not.toBe(nonce);
  });

  it('throws when the callback token secret is empty', () => {
    expect(() => deriveThreadResolutionManifestNonce(REVIEW_ID, '')).toThrow(
      'CALLBACK_TOKEN_SECRET is not configured'
    );
  });
});

describe('parseThreadResolutionManifest', () => {
  it('parses a complete nonced marker', () => {
    const result = parse(`Review complete.\n\n${marker({ resolved: [evidence] })}`);
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('parses an empty list', () => {
    const result = parse(marker({ resolved: [] }));
    expect(result).toEqual({ status: 'parsed', manifest: { resolved: [] } });
  });

  it('reports an absent marker', () => {
    expect(parse('Review complete.').status).toBe('absent');
    expect(parseThreadResolutionManifest(undefined).status).toBe('absent');
    expect(
      parseThreadResolutionManifest(
        '<!-- kilo-review-thread-resolution:v10 nonce=abc\n{"resolved":[]}\n-->'
      ).status
    ).toBe('absent');
  });

  it.each([
    ['malformed json', `${THREAD_RESOLUTION_MARKER_PREFIX} nonce=${nonce}\n{bad-json\n-->`],
    ['missing suffix', `${THREAD_RESOLUTION_MARKER_PREFIX} nonce=${nonce}\n{"resolved":[]}`],
    ['junk before suffix', `${marker({ resolved: [] }).replace('\n-->', '\nstray-->')}`],
    ['missing nonce header', marker({ resolved: [evidence] }, { nonce: null })],
    ['mismatched nonce', marker({ resolved: [evidence] }, { nonce: 'f'.repeat(64) })],
    ['missing change evidence', marker({ resolved: [{ commentId: 1, rootCause: 'cause' }] })],
    ['empty evidence', marker({ resolved: [{ commentId: 1, rootCause: '', change: 'change' }] })],
    ['unknown key', marker({ resolved: [evidence], extra: true })],
    ['too many entries', marker({ resolved: Array(11).fill(evidence) })],
  ])('rejects %s', (_label, text) => {
    expect(parse(text).status).toBe('invalid');
  });

  it('fails closed when the expected nonce is missing or empty', () => {
    const text = marker({ resolved: [evidence] });
    expect(parseThreadResolutionManifest(text).status).toBe('invalid');
    expect(parseThreadResolutionManifest(text, { expectedNonce: null }).status).toBe('invalid');
    expect(parseThreadResolutionManifest(text, { expectedNonce: '' }).status).toBe('invalid');
  });

  it('parses when a Council or analytics marker follows it', () => {
    const resolution = marker({ resolved: [evidence] });
    const result = parse(
      `${resolution}\n<!-- kilo-review-council:v1 {"verdict":"approve"} -->\n<!-- kilo-review-analytics:v1 {"schemaVersion":3} -->`
    );
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('rejects a response with multiple top-level markers', () => {
    const result = parse(`${marker({ resolved: [evidence] })}\n${marker({ resolved: [] })}`);
    expect(result.status).toBe('invalid');
  });

  it('ignores markers inside backtick and tilde fenced code blocks', () => {
    const fencedBacktick = `Example:\n\`\`\`md\n${marker({ resolved: [evidence] })}\n\`\`\`\n`;
    const fencedTilde = `Example:\n~~~\n${marker({ resolved: [evidence] })}\n~~~\n`;
    expect(parse(fencedBacktick).status).toBe('absent');
    expect(parse(fencedTilde).status).toBe('absent');

    const withRealMarker = `${fencedBacktick}\n${marker({ resolved: [evidence] })}`;
    const result = parse(withRealMarker);
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('ignores markers indented as code blocks', () => {
    const valid = marker({ resolved: [evidence] });
    const indentedSpaces = valid.replace(/^/gm, '    ');
    const indentedTab = valid.replace(/^/gm, '\t');
    expect(parse(indentedSpaces).status).toBe('absent');
    expect(parse(indentedTab).status).toBe('absent');
    expect(parse(`   ${valid}`).status).toBe('parsed');

    const withRealMarker = `${indentedSpaces}\n${valid}`;
    const result = parse(withRealMarker);
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('ignores markers inside fenced code blocks nested in list items', () => {
    const indentedFence = `- Example:\n\n    \`\`\`md\n${marker({ resolved: [evidence] }).replace(/^/gm, '  ')}\n    \`\`\`\n`;
    const inlineFence = `- \`\`\`md\n${marker({ resolved: [evidence] }).replace(/^/gm, '  ')}\n  \`\`\`\n`;
    expect(parse(indentedFence).status).toBe('absent');
    expect(parse(inlineFence).status).toBe('absent');

    const withRealMarker = `${indentedFence}\n${marker({ resolved: [evidence] })}`;
    const result = parse(withRealMarker);
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('ignores markers that do not start their own real line', () => {
    const embedded = `Diff mentions ${marker({ resolved: [evidence] })} inline.`;
    const afterUnicodeSeparator = `Summary\u2028${marker({ resolved: [evidence] })}`;
    expect(parse(embedded).status).toBe('absent');
    expect(parse(afterUnicodeSeparator).status).toBe('absent');
  });

  it('scans a balanced JSON object whose strings contain marker-like text', () => {
    const tricky = {
      commentId: 123,
      rootCause: 'Quoted --> and } stay inside the JSON string.',
      change: 'Balanced scan ignores "quotes" and <!-- markers --> in values.',
    };
    const result = parse(marker({ resolved: [tricky] }));
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([tricky]);
  });

  it('enforces the manifest byte cap in UTF-8 bytes', () => {
    const wide = '😀'.repeat(300);
    const oversized = {
      resolved: Array.from({ length: 10 }, (_, index) => ({
        commentId: index + 1,
        rootCause: wide,
        change: wide,
      })),
    };
    const text = marker(oversized);
    expect(text.length).toBeLessThan(16 * 1024);
    expect(parse(text).status).toBe('invalid');
  });
});
