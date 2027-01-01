import { kilo2FileUriScheme } from './kilo2-source-messages';

describe('kilo2FileUriScheme', () => {
  it('classifies native attachment URIs by scheme semantics', () => {
    expect(kilo2FileUriScheme('data:image/png;base64,AAAA')).toBe('inline');
    expect(kilo2FileUriScheme('http://example.com/a.png')).toBe('remote');
    expect(kilo2FileUriScheme('https://example.com/a.png')).toBe('remote');
    expect(kilo2FileUriScheme('media:abc123')).toBe('media');
    expect(kilo2FileUriScheme('src/assets/a.png')).toBe('workspace');
    expect(kilo2FileUriScheme('/workspace/a.png')).toBe('workspace');
    expect(kilo2FileUriScheme('file:///tmp/a.png')).toBe('workspace');
  });
});
