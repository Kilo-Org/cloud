import {
  THREAD_RESOLUTION_MARKER_PREFIX,
  parseThreadResolutionManifest,
} from './thread-resolution-contract';

function marker(value: unknown): string {
  return `${THREAD_RESOLUTION_MARKER_PREFIX}\n${JSON.stringify(value)}\n-->`;
}

const evidence = {
  commentId: 123,
  rootCause: 'The old lookup ignored the tenant id.',
  change: 'The lookup now scopes the query by tenant id.',
};

describe('parseThreadResolutionManifest', () => {
  it('parses a complete marker', () => {
    const result = parseThreadResolutionManifest(
      `Review complete.\n\n${marker({ resolved: [evidence] })}`
    );
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('parses an empty list', () => {
    const result = parseThreadResolutionManifest(marker({ resolved: [] }));
    expect(result).toEqual({ status: 'parsed', manifest: { resolved: [] } });
  });

  it('reports an absent marker', () => {
    expect(parseThreadResolutionManifest('Review complete.').status).toBe('absent');
    expect(parseThreadResolutionManifest(undefined).status).toBe('absent');
  });

  it.each([
    ['malformed json', `${THREAD_RESOLUTION_MARKER_PREFIX}{bad-json-->`],
    ['missing suffix', `${THREAD_RESOLUTION_MARKER_PREFIX}{"resolved":[]}`],
    ['missing change evidence', marker({ resolved: [{ commentId: 1, rootCause: 'cause' }] })],
    ['empty evidence', marker({ resolved: [{ commentId: 1, rootCause: '', change: 'change' }] })],
    ['unknown key', marker({ resolved: [evidence], extra: true })],
    ['too many entries', marker({ resolved: Array(11).fill(evidence) })],
  ])('rejects %s', (_label, text) => {
    expect(parseThreadResolutionManifest(text).status).toBe('invalid');
  });

  it('parses when a Council or analytics marker follows it', () => {
    const resolution = marker({ resolved: [evidence] });
    const result = parseThreadResolutionManifest(
      `${resolution}\n<!-- kilo-review-council:v1 {"verdict":"approve"} -->\n<!-- kilo-review-analytics:v1 {"schemaVersion":3} -->`
    );
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([evidence]);
  });

  it('uses the last complete marker when the response repeats it', () => {
    const result = parseThreadResolutionManifest(
      `${marker({ resolved: [evidence] })}\n${marker({ resolved: [] })}`
    );
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.manifest.resolved).toEqual([]);
  });
});
