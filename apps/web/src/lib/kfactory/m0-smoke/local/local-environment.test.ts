import { buildCloudMigrationEnv, LocalEnvironment } from './local-environment';

describe('local environment safety helpers', () => {
  it('forces Cloud migrations onto the local URL even when production mode is set in the shell', () => {
    const env = buildCloudMigrationEnv(
      {
        NODE_ENV: 'test',
        PATH: '/usr/bin',
        POSTGRES_URL: 'postgres://postgres@127.0.0.1:1/other',
        POSTGRES_URL_PRODUCTION: 'postgres://production.invalid/cloud',
        USE_PRODUCTION_DB: 'true',
      },
      'postgres://postgres@127.0.0.1:5432/cloud'
    );
    expect(env.POSTGRES_URL).toBe('postgres://postgres@127.0.0.1:5432/cloud');
    expect(env.USE_PRODUCTION_DB).toBe('false');
    expect(env.POSTGRES_URL_PRODUCTION).toBeUndefined();
    expect(env.NODE_ENV).toBe('development');
  });

  it('prefers an explicit CLI image over KFACTORY_M0_LOCAL_IMAGE', () => {
    const previous = process.env.KFACTORY_M0_LOCAL_IMAGE;
    process.env.KFACTORY_M0_LOCAL_IMAGE = 'env-image:latest';
    try {
      const cli = new LocalEnvironment({
        repoRoot: '/nonexistent-kfactory-repo',
        sha: 'abcdef1234',
        image: 'cli-image:tag',
      });
      expect(cli.state.image).toBe('cli-image:tag');

      const fromEnv = new LocalEnvironment({
        repoRoot: '/nonexistent-kfactory-repo',
        sha: 'abcdef1234',
      });
      expect(fromEnv.state.image).toBe('env-image:latest');

      delete process.env.KFACTORY_M0_LOCAL_IMAGE;
      const fallback = new LocalEnvironment({
        repoRoot: '/nonexistent-kfactory-repo',
        sha: 'abcdef1234',
      });
      expect(fallback.state.image).toBe('kfactory-local:abcdef1234');
    } finally {
      if (previous === undefined) delete process.env.KFACTORY_M0_LOCAL_IMAGE;
      else process.env.KFACTORY_M0_LOCAL_IMAGE = previous;
    }
  });
});
