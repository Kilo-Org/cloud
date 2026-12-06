import { describe, expect, it } from 'vitest';
import { buildOutputRoot } from './build-output-root';

describe('fixture build output root', () => {
  it('keeps a test build out of the store archive directory', () => {
    for (const argv of [
      ['node', 'wxt', 'zip', '-b', 'firefox', '--mv3', '--mode', 'e2e'],
      ['node', 'wxt', '-m', 'e2e', 'build'],
      ['node', 'wxt', 'zip', '-b', 'firefox', '--mv3', '--mode=e2e'],
      ['node', 'wxt', 'build', '-m=e2e'],
    ]) {
      expect(buildOutputRoot(argv)).toBe('.output-e2e');
    }
  });

  it('leaves the release and local builds where the store workflow reads them', () => {
    expect(buildOutputRoot(['node', 'wxt', 'zip'])).toBe('.output');
    expect(buildOutputRoot(['node', 'wxt', 'build', '--mode', 'production'])).toBe('.output');
    expect(buildOutputRoot(['node', 'wxt', 'serve'])).toBe('.output');
  });
});
