import { kilo2AttachmentUriScheme } from './kilo2-source-messages';

describe('kilo2AttachmentUriScheme', () => {
  it.each([
    ['data:image/png;base64,AA==', 'inline'],
    ['data:text/plain,hello', 'inline'],
    ['http://example.com/file.png', 'remote'],
    ['https://example.com/file.png', 'remote'],
    ['media:abc123', 'media'],
    ['file.ts', 'workspace'],
    ['src/components/button.tsx', 'workspace'],
    ['', 'workspace'],
  ] as const)('classifies %p as %p', (uri, scheme) => {
    expect(kilo2AttachmentUriScheme(uri)).toBe(scheme);
  });
});
