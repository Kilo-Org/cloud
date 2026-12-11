import { describe, it, expect, jest } from '@jest/globals';
import { GATEWAY_PRODUCTION_SECRET_NAMES } from './ai-gateway/production-secret-names';
import type * as ConfigServer from './config.server';
import {
  isAdminStepUpEnabled,
  resolveGitHubPersonalCommitSigningOrganizationIds,
  resolveInstanceUrlTemplate,
  resolveLegacyWorkerUrl,
  resolveProductionDefaultedUrl,
} from './config.server';
import { KILO_ORGANIZATION_ID } from './organizations/constants';

const production = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const outsideProduction = [
  ['staging', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
  ['preview', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
  ['preview with a production target', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' }],
  ['production without a target', { VERCEL_ENV: 'production' }],
  ['local', {}],
] as const;

describe('resolveGitHubPersonalCommitSigningOrganizationIds', () => {
  it('always enrolls the Kilo organization in the confirmed production deployment', () => {
    for (const configured of [undefined, '', '   ', ' , ']) {
      expect(resolveGitHubPersonalCommitSigningOrganizationIds(configured, production)).toBe(
        KILO_ORGANIZATION_ID
      );
    }
  });

  it('adds the Kilo organization beside the configured organizations', () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    expect(
      resolveGitHubPersonalCommitSigningOrganizationIds(` ${organizationId} `, production)
    ).toBe(`${organizationId},${KILO_ORGANIZATION_ID}`);
  });

  it('does not duplicate the Kilo organization in either case', () => {
    for (const configured of [KILO_ORGANIZATION_ID, KILO_ORGANIZATION_ID.toUpperCase()]) {
      expect(resolveGitHubPersonalCommitSigningOrganizationIds(configured, production)).toBe(
        configured
      );
    }
  });

  describe.each(outsideProduction)('%s', (_name, env) => {
    it('keeps the configured value exactly', () => {
      expect(resolveGitHubPersonalCommitSigningOrganizationIds(undefined, env)).toBe('');
      expect(
        resolveGitHubPersonalCommitSigningOrganizationIds(
          '11111111-1111-4111-8111-111111111111',
          env
        )
      ).toBe('11111111-1111-4111-8111-111111111111');
    });
  });
});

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
    expect(secretNames.size).toBe(22);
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

describe('production-pinned sender switches that bypass resolveServiceSenderAuth', () => {
  // These senders read the switch directly, so the production pin must live in the export itself.
  const pinned = ['AUTO_ROUTING_BENCHMARK_CASE_INFERENCE_SENDER_AUTH'] as const;

  function withPinnedConfig(
    overrides: Partial<NodeJS.ProcessEnv>,
    use: (config: typeof ConfigServer) => void
  ): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      ...overrides,
    });
    try {
      jest.isolateModules(() => use(jest.requireActual<typeof ConfigServer>('./config.server')));
    } finally {
      replacement.restore();
    }
  }

  it.each([undefined, '', 'legacy', 'sts', 'dual', 'STS'])(
    'pins the switch value %j to sts in Vercel production',
    value => {
      withPinnedConfig(
        { ...production, ...Object.fromEntries(pinned.map(name => [name, value])) },
        config => {
          for (const name of pinned) expect(config[name]).toBe('sts');
        }
      );
    }
  );

  it.each(outsideProduction)('keeps the configured value in %s', (_name, env) => {
    withPinnedConfig(
      { ...env, ...Object.fromEntries(pinned.map(name => [name, 'legacy'])) },
      config => {
        for (const name of pinned) expect(config[name]).toBe('legacy');
      }
    );
  });
});

describe('isAdminStepUpEnabled', () => {
  function withEnv(overrides: Partial<NodeJS.ProcessEnv>, use: () => void): void {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      ADMIN_STEP_UP_ENABLED: undefined,
      ...overrides,
    });
    try {
      use();
    } finally {
      replacement.restore();
    }
  }

  it('always enforces step-up in the confirmed production deployment', () => {
    for (const value of [undefined, '', 'false', 'TRUE', 'nonsense']) {
      withEnv({ ...production, ADMIN_STEP_UP_ENABLED: value }, () => {
        expect(isAdminStepUpEnabled()).toBe(true);
      });
    }
  });

  it('keeps the opt-in switch outside the confirmed production deployment', () => {
    withEnv({}, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
    withEnv({ VERCEL_ENV: 'preview' }, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
    withEnv({ ADMIN_STEP_UP_ENABLED: 'true' }, () => {
      expect(isAdminStepUpEnabled()).toBe(true);
    });
    withEnv({ ADMIN_STEP_UP_ENABLED: 'TRUE' }, () => {
      expect(isAdminStepUpEnabled()).toBe(false);
    });
  });
});
