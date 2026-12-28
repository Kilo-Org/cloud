import { describe, it, expect, jest } from '@jest/globals';
import {
  AUTO_ROUTING_PRODUCTION_ORIGIN,
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
} from '@kilocode/auto-routing-contracts';
import { GATEWAY_PRODUCTION_SECRET_NAMES } from './ai-gateway/production-secret-names';
import { resourceOriginOf, USER_DATA_EXPORT_AUDIENCE } from '@kilocode/uts-contracts';
import { BOUNCER_STS_ORIGIN } from './bouncer/sts-auth-contract';
import type * as ConfigServer from './config.server';
import {
  isAdminStepUpEnabled,
  setAdminStepUpEnabledForTest,
  resolveInstanceUrlTemplate,
  resolveLegacyWorkerUrl,
  resolveProductionDefaultedUrl,
} from './config.server';

const production = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const outsideProduction = [
  ['staging', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
  ['preview', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
  ['preview with a production target', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' }],
  ['production without a target', { VERCEL_ENV: 'production' }],
  ['local', {}],
] as const;

describe('resolveProductionDefaultedUrl', () => {
  const productionOrigin = 'https://hooks.kilosessions.ai';

  it('defaults to the production origin in the confirmed production deployment', () => {
    expect(resolveProductionDefaultedUrl(undefined, productionOrigin, production)).toBe(
      productionOrigin
    );
    expect(resolveProductionDefaultedUrl('', productionOrigin, production)).toBe(productionOrigin);
  });

  it('keeps an explicit production value in production', () => {
    expect(
      resolveProductionDefaultedUrl('https://hooks-2.kilosessions.ai', productionOrigin, production)
    ).toBe('https://hooks-2.kilosessions.ai');
  });

  describe.each(outsideProduction)('%s', (_name, env) => {
    it('is unconfigured when unset or empty', () => {
      expect(resolveProductionDefaultedUrl(undefined, productionOrigin, env)).toBe('');
      expect(resolveProductionDefaultedUrl('', productionOrigin, env)).toBe('');
    });

    it('uses an explicit nonproduction destination exactly', () => {
      expect(
        resolveProductionDefaultedUrl('https://hooks-staging.example.test', productionOrigin, env)
      ).toBe('https://hooks-staging.example.test');
      expect(resolveProductionDefaultedUrl('http://localhost:8793', productionOrigin, env)).toBe(
        'http://localhost:8793'
      );
    });

    it.each([
      'https://hooks.kilosessions.ai',
      'https://hooks.kilosessions.ai/',
      'https://HOOKS.kilosessions.ai/path',
      'https://hooks.kilosessions.ai.',
      'https://hooks.kilosessions.ai../',
      'https://user@hooks.kilosessions.ai',
      'https://hooks.kilosessions.ai:443',
      'http://hooks.kilosessions.ai',
    ])('refuses the explicit production host %s', value => {
      expect(resolveProductionDefaultedUrl(value, productionOrigin, env)).toBe('');
    });

    it.each([
      'https://cloudflare-webhook-agent-ingest.acct.workers.dev',
      'https://abc123-cloudflare-webhook-agent-ingest.acct.workers.dev/',
    ])('refuses the production Worker workers.dev host %s', value => {
      expect(
        resolveProductionDefaultedUrl(
          value,
          productionOrigin,
          env,
          'cloudflare-webhook-agent-ingest'
        )
      ).toBe('');
    });

    it('keeps a different Worker on workers.dev', () => {
      const dev = 'https://cloudflare-webhook-agent-ingest-dev.acct.workers.dev';
      expect(
        resolveProductionDefaultedUrl(dev, productionOrigin, env, 'cloudflare-webhook-agent-ingest')
      ).toBe(dev);
    });
  });

  it('keeps an explicit workers.dev value in production', () => {
    const value = 'https://cloudflare-webhook-agent-ingest.acct.workers.dev';
    expect(
      resolveProductionDefaultedUrl(
        value,
        productionOrigin,
        production,
        'cloudflare-webhook-agent-ingest'
      )
    ).toBe(value);
  });
});

describe('resolveInstanceUrlTemplate', () => {
  describe('kill switch (KILOCLAW_INSTANCE_URL_TEMPLATE=legacy)', () => {
    it('returns empty (legacy routing) when set to the kill-switch sentinel in production', () => {
      expect(resolveInstanceUrlTemplate('legacy', production)).toBe('');
    });

    it('matches the sentinel case-insensitively', () => {
      expect(resolveInstanceUrlTemplate('Legacy', production)).toBe('');
      expect(resolveInstanceUrlTemplate('LEGACY', production)).toBe('');
    });

    it('also disables per-instance URLs outside production', () => {
      expect(resolveInstanceUrlTemplate('legacy', {})).toBe('');
    });

    it('treats an explicit empty string as "unset", not as a kill switch', () => {
      // Platform env pipelines often coerce empty values to "unset", so
      // empty string must not be the rollback signal.
      expect(resolveInstanceUrlTemplate('', production)).toBe('https://{label}.kiloclaw.ai');
    });
  });

  describe('confirmed production deployment', () => {
    it('defaults to the canonical prod template when no override is set', () => {
      expect(resolveInstanceUrlTemplate(undefined, production)).toBe('https://{label}.kiloclaw.ai');
    });

    it('honors an explicit override in production', () => {
      expect(resolveInstanceUrlTemplate('https://{label}.preview.kiloclaw.ai', production)).toBe(
        'https://{label}.preview.kiloclaw.ai'
      );
    });
  });

  describe.each(outsideProduction)('%s', (_name, env) => {
    it('is unconfigured when unset or empty', () => {
      expect(resolveInstanceUrlTemplate(undefined, env)).toBe('');
      expect(resolveInstanceUrlTemplate('', env)).toBe('');
    });

    it('uses an explicit nonproduction template exactly', () => {
      expect(resolveInstanceUrlTemplate('http://{label}.kiloclaw.localhost:8795', env)).toBe(
        'http://{label}.kiloclaw.localhost:8795'
      );
      expect(resolveInstanceUrlTemplate('https://{label}.claw-staging.example.test', env)).toBe(
        'https://{label}.claw-staging.example.test'
      );
    });

    it.each([
      'https://{label}.kiloclaw.ai',
      'https://{label}.preview.kiloclaw.ai',
      'https://{label}.KILOCLAW.ai',
      'https://{label}.kiloclaw.ai.',
      'https://{label}.kiloclaw.ai..',
      'https://kiloclaw.ai/{label}',
      'https://claw.kilosessions.ai/{label}',
      'https://claw.kilo.ai/{label}',
    ])('refuses the production KiloClaw template %s', template => {
      expect(resolveInstanceUrlTemplate(template, env)).toBe('');
    });

    it.each(['{label}.example.test', '/claw/{label}', 'javascript:{label}'])(
      'refuses the non-http(s) template %s, which a browser could resolve against the app',
      template => {
        expect(resolveInstanceUrlTemplate(template, env)).toBe('');
      }
    );
  });
});

describe('resolveLegacyWorkerUrl', () => {
  it('keeps KILOCLAW_API_URL or the canonical host in production', () => {
    expect(resolveLegacyWorkerUrl(undefined, production)).toBe('https://claw.kilo.ai');
    expect(resolveLegacyWorkerUrl('', production)).toBe('https://claw.kilo.ai');
    expect(resolveLegacyWorkerUrl('https://claw.kilosessions.ai', production)).toBe(
      'https://claw.kilosessions.ai'
    );
  });

  describe.each(outsideProduction)('%s', (_name, env) => {
    it('has no legacy host when KILOCLAW_API_URL is unset', () => {
      expect(resolveLegacyWorkerUrl(undefined, env)).toBe('');
      expect(resolveLegacyWorkerUrl('', env)).toBe('');
    });

    it.each([
      'https://claw.kilo.ai',
      'https://claw.kilosessions.ai/',
      'https://CLAW.kilo.ai.',
      'https://x.kiloclaw.ai',
      '/claw',
    ])('refuses %s', value => {
      expect(resolveLegacyWorkerUrl(value, env)).toBe('');
    });

    it('uses an explicit non-production host exactly', () => {
      expect(resolveLegacyWorkerUrl('http://localhost:8795', env)).toBe('http://localhost:8795');
      expect(resolveLegacyWorkerUrl('https://claw-preview.example.test', env)).toBe(
        'https://claw-preview.example.test'
      );
    });
  });
});

describe('Gateway credentials at configuration import', () => {
  const gatewaySts = { KILO_STS_WORKLOAD: 'ai-gateway' };
  const legacyExports = ['AUTO_ROUTING_DECISION_SECRET'] as const;

  function configEnv(overrides: Partial<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...Object.fromEntries(legacyExports.map(name => [name, `test-${name}`])),
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      KILO_STS_WORKLOAD: undefined,
      ...overrides,
    };
  }

  function withConfig(env: NodeJS.ProcessEnv, use: (config: typeof ConfigServer) => void) {
    const replacement = jest.replaceProperty(process, 'env', env);
    try {
      jest.isolateModules(() => use(jest.requireActual('./config.server')));
    } finally {
      replacement.restore();
    }
  }

  it('does not read any enrolled env secret in Gateway production STS mode', () => {
    const secretNames = new Set<string>(GATEWAY_PRODUCTION_SECRET_NAMES);
    expect(secretNames.size).toBe(21);
    const secretReads: string[] = [];
    const env = new Proxy(configEnv({ ...production, ...gatewaySts }), {
      get(target, key, receiver) {
        if (typeof key === 'string' && secretNames.has(key)) secretReads.push(key);
        return Reflect.get(target, key, receiver);
      },
    });
    withConfig(env, config => {
      for (const name of legacyExports) expect(config[name]).toBe('');
    });
    expect(secretReads).toEqual([]);
  });

  const legacyEnvironments = [
    ['Web production', { ...production }],
    ...outsideProduction.map(
      ([name, env]) => [`Gateway ${name}`, { ...env, ...gatewaySts }] as const
    ),
  ] as const;

  it.each(legacyEnvironments)('keeps the env fallback in %s', (_name, overrides) => {
    withConfig(configEnv(overrides), config => {
      for (const name of legacyExports) expect(config[name]).toBe(`test-${name}`);
    });
  });
});

describe('USER_DATA_EXPORT_WORKER_URL', () => {
  function withConfigEnv(
    overrides: Partial<NodeJS.ProcessEnv>,
    use: (config: typeof ConfigServer) => void
  ): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      USER_DATA_EXPORT_WORKER_URL: undefined,
      NODE_ENV: 'test',
      ...overrides,
    });
    try {
      jest.isolateModules(() => use(jest.requireActual('./config.server')));
    } finally {
      replacement.restore();
    }
  }

  it('defaults to the canonical development origin in development', () => {
    withConfigEnv({ NODE_ENV: 'development' }, config => {
      const expected = resourceOriginOf('development', USER_DATA_EXPORT_AUDIENCE);
      expect(expected).not.toBeNull();
      expect(config.USER_DATA_EXPORT_WORKER_URL).toBe(expected);
    });
  });

  it('keeps an explicit value and has no default outside development', () => {
    withConfigEnv(
      { NODE_ENV: 'development', USER_DATA_EXPORT_WORKER_URL: 'https://explicit.example.test' },
      config => {
        expect(config.USER_DATA_EXPORT_WORKER_URL).toBe('https://explicit.example.test');
      }
    );
    withConfigEnv({ NODE_ENV: 'production' }, config => {
      expect(config.USER_DATA_EXPORT_WORKER_URL).toBe('');
    });
  });
});

describe('BOUNCER_URL', () => {
  const contractSpecifier = '@kilocode/web-shared/lib/bouncer/sts-auth-contract';

  function withConfigEnv(
    overrides: Partial<NodeJS.ProcessEnv>,
    use: (config: typeof ConfigServer) => void
  ): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      BOUNCER_URL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      NODE_ENV: 'test',
      ...overrides,
    });
    try {
      jest.isolateModules(() => use(jest.requireActual('./config.server')));
    } finally {
      replacement.restore();
    }
  }

  it('keeps an explicit BOUNCER_URL in every environment', () => {
    const explicit = 'https://bouncer-staging.example.test';
    for (const env of [production, { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, {}]) {
      withConfigEnv({ ...env, BOUNCER_URL: explicit, NODE_ENV: 'production' }, config => {
        expect(config.BOUNCER_URL).toBe(explicit);
      });
    }
  });

  it('defaults to the canonical production origin in production', () => {
    withConfigEnv({ ...production }, config => {
      expect(config.BOUNCER_URL).toBe(BOUNCER_STS_ORIGIN);
    });
    withConfigEnv({ VERCEL_ENV: 'production' }, config => {
      expect(config.BOUNCER_URL).toBe(BOUNCER_STS_ORIGIN);
    });
    withConfigEnv({ NODE_ENV: 'production' }, config => {
      expect(config.BOUNCER_URL).toBe(BOUNCER_STS_ORIGIN);
    });
  });

  it('has no default on a preview deployment or outside production', () => {
    withConfigEnv(
      { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production', NODE_ENV: 'production' },
      config => {
        expect(config.BOUNCER_URL).toBeNull();
      }
    );
    withConfigEnv({ NODE_ENV: 'development' }, config => {
      expect(config.BOUNCER_URL).toBeNull();
    });
  });

  it('derives the URL default and the STS origin guard from one canonical origin', async () => {
    const drifted = 'https://bouncer-drift.example.test';
    jest.resetModules();
    jest.doMock(contractSpecifier, () => ({
      ...jest.requireActual<object>(contractSpecifier),
      BOUNCER_STS_ORIGIN: drifted,
    }));
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      BOUNCER_URL: undefined,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      NODE_ENV: 'production',
    });
    try {
      const config = await import('./config.server');
      const stsAuth = await import('./bouncer/sts-auth');
      expect(stsAuth.BOUNCER_STS_ORIGIN).toBe(drifted);
      expect(config.BOUNCER_URL).toBe(stsAuth.BOUNCER_STS_ORIGIN);
    } finally {
      replacement.restore();
      jest.dontMock(contractSpecifier);
      jest.resetModules();
    }
  });
});

describe('AUTO_ROUTING_WORKER_URL', () => {
  function withConfigEnv(
    overrides: Partial<NodeJS.ProcessEnv>,
    use: (config: typeof ConfigServer) => void
  ): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      AUTO_ROUTING_WORKER_URL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      ...overrides,
    });
    try {
      jest.isolateModules(() => use(jest.requireActual('./config.server')));
    } finally {
      replacement.restore();
    }
  }

  it('re-exports the canonical production origin', () => {
    withConfigEnv({}, config => {
      expect(config.AUTO_ROUTING_PRODUCTION_ORIGIN).toBe(AUTO_ROUTING_PRODUCTION_ORIGIN);
      expect(config.AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN).toBe(
        AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN
      );
    });
  });

  it('defaults to the canonical production origin in confirmed production', () => {
    for (const value of [undefined, '']) {
      withConfigEnv({ ...production, AUTO_ROUTING_WORKER_URL: value }, config => {
        expect(config.AUTO_ROUTING_WORKER_URL).toBe(AUTO_ROUTING_PRODUCTION_ORIGIN);
      });
    }
  });

  it('keeps an explicit non-production URL in production', () => {
    const explicit = 'https://auto-routing-staging.example.test';
    withConfigEnv({ ...production, AUTO_ROUTING_WORKER_URL: explicit }, config => {
      expect(config.AUTO_ROUTING_WORKER_URL).toBe(explicit);
    });
  });

  describe.each(outsideProduction)('%s', (_name, env) => {
    it('is unconfigured when unset or empty', () => {
      for (const value of [undefined, '']) {
        withConfigEnv({ ...env, AUTO_ROUTING_WORKER_URL: value }, config => {
          expect(config.AUTO_ROUTING_WORKER_URL).toBe('');
        });
      }
    });

    it('refuses the production origin', () => {
      for (const value of [
        AUTO_ROUTING_PRODUCTION_ORIGIN,
        `${AUTO_ROUTING_PRODUCTION_ORIGIN}/`,
        'https://AUTO-ROUTING.kiloapps.io/path',
        'https://auto-routing.kiloapps.io.',
      ]) {
        withConfigEnv({ ...env, AUTO_ROUTING_WORKER_URL: value }, config => {
          expect(config.AUTO_ROUTING_WORKER_URL).toBe('');
        });
      }
    });

    it('keeps an explicit non-production URL exactly', () => {
      const explicit = 'https://auto-routing-staging.example.test';
      withConfigEnv({ ...env, AUTO_ROUTING_WORKER_URL: explicit }, config => {
        expect(config.AUTO_ROUTING_WORKER_URL).toBe(explicit);
      });
    });
  });
});

describe('isAdminStepUpEnabled', () => {
  function withEnv(overrides: Partial<NodeJS.ProcessEnv>, use: () => void): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      ...overrides,
    });
    try {
      use();
    } finally {
      replacement.restore();
    }
  }

  it('always enforces step-up in the confirmed production deployment', () => {
    withEnv(production, () => {
      expect(isAdminStepUpEnabled()).toBe(true);
    });
  });

  it('ignores the test override in the confirmed production deployment', () => {
    withEnv(production, () => {
      setAdminStepUpEnabledForTest(false);
      try {
        expect(isAdminStepUpEnabled()).toBe(true);
      } finally {
        setAdminStepUpEnabledForTest(undefined);
      }
    });
  });

  it('enforces step-up when USE_PRODUCTION_DB is true', () => {
    withEnv({ USE_PRODUCTION_DB: 'true' }, () => {
      expect(isAdminStepUpEnabled()).toBe(true);
    });
  });

  it('leaves step-up off outside the confirmed production deployment', () => {
    withEnv({}, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
    withEnv({ VERCEL_ENV: 'preview' }, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
    withEnv({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' }, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
  });
});
