import { describe, expect, it } from 'vitest';
import { readConfig } from '../../src/env';
import { env } from './test-env';

/**
 * The deploy metadata shape this Worker actually sees: `--tag` carries a sha256- bundle
 * fingerprint in CI, Miniflare/Wrangler 4.170.0 reports `tag: ''`, and the deployed commit comes
 * from the explicit deployment var rather than from the tag.
 */
describe('build attribution', () => {
  it('keeps the version id when the deploy tag is empty', () => {
    const config = readConfig({ ...env, CF_VERSION_METADATA: { id: 'version-1', tag: '' } });
    expect(config.buildAttribution).toEqual({
      attributionSource: 'worker-version-metadata',
      scriptVersionId: 'version-1',
    });
  });

  it('reports the CI bundle fingerprint as a build tag, never as a git SHA', () => {
    const config = readConfig({
      ...env,
      CF_VERSION_METADATA: { id: 'version-2', tag: 'sha256-0f1e2d3c4b5a69788796a5b4c3d2e1f0' },
    });
    expect(config.buildAttribution).toEqual({
      attributionSource: 'worker-version-metadata',
      scriptVersionId: 'version-2',
      buildTag: 'sha256-0f1e2d3c4b5a69788796a5b4c3d2e1f0',
    });
    expect(config.buildAttribution).not.toHaveProperty('gitSha');
  });

  it('takes the git SHA from the explicit deployment var', () => {
    const config = readConfig({
      ...env,
      CF_VERSION_METADATA: { id: 'version-3', tag: 'deploy-2026-12-07' },
      STS_BUILD_GIT_SHA: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(config.buildAttribution).toEqual({
      attributionSource: 'worker-version-metadata',
      scriptVersionId: 'version-3',
      buildTag: 'deploy-2026-12-07',
      gitSha: '0123456789abcdef0123456789abcdef01234567',
    });
  });

  it('drops an explicit SHA that is not a commit id, and says when nothing is attributable', () => {
    const config = readConfig({
      ...env,
      CF_VERSION_METADATA: undefined,
      STS_BUILD_GIT_SHA: 'not-a-commit',
    });
    expect(config.buildAttribution).toEqual({ attributionSource: 'unspecified' });
  });
});
