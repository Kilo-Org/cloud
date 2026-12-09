import { encodeGitHubPath } from './safe-paths';

describe('encodeGitHubPath', () => {
  it.each([
    ['heads/main', 'heads/main'],
    ['heads/feature/x', 'heads/feature/x'],
    ['heads/release/1.2.3', 'heads/release/1.2.3'],
  ])('keeps the literal separators in a ref path: %s', (path, expected) => {
    expect(encodeGitHubPath(path, 'ref')).toBe(expected);
  });

  it.each([
    ['REVIEW.md', 'REVIEW.md'],
    ['docs/a.md', 'docs/a.md'],
    ['docs/my file.md', 'docs/my%20file.md'],
  ])('encodes each content component on its own: %s', (path, expected) => {
    expect(encodeGitHubPath(path, 'content')).toBe(expected);
  });

  it.each(['', 'docs//a.md', 'docs/../a.md', 'heads/.'])(
    'rejects an empty or traversal component: %s',
    path => {
      expect(() => encodeGitHubPath(path, 'content')).toThrow('Invalid GitHub content path');
    }
  );

  it('rejects a ref with a traversal component', () => {
    expect(() => encodeGitHubPath('heads/../main', 'ref')).toThrow(
      'Invalid GitHub ref path component'
    );
  });
});
