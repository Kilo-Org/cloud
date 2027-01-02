import { describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CLOUD_WEB_SEARCH_DISABLED_ENV,
  CLOUD_WEB_SEARCH_PROVIDER_ENV,
} from '../../../src/shared/runtime-environment.js';
import { webSearchProviderSchema } from '../../../src/shared/web-search-provider.js';
import {
  runtimeHarness,
  kilo2RuntimeEnvironment,
  prepareKilo2RuntimeEnvironment,
} from './runtime-harness.js';
import { readKilo2Sse } from './kilo2-event-feed.js';

describe('runtime harness selection', () => {
  it.each(webSearchProviderSchema.options)('sets the selected provider %s in v2', provider => {
    const env = { env: { [CLOUD_WEB_SEARCH_PROVIDER_ENV]: provider }, config: {} };
    const result = kilo2RuntimeEnvironment(env);
    expect(result.config.websearch).toEqual({ provider });
    expect(result.env[CLOUD_WEB_SEARCH_PROVIDER_ENV]).toBeUndefined();
  });
  it('applies the personal opt-out as inline v2 config', () => {
    const env = { env: { [CLOUD_WEB_SEARCH_DISABLED_ENV]: '1' }, config: {} };
    const result = kilo2RuntimeEnvironment(env);
    expect(result.config.websearch).toBe(false);
    expect(result.env[CLOUD_WEB_SEARCH_DISABLED_ENV]).toBeUndefined();
    expect(env.config).toEqual({});
  });
  it.each([undefined, { provider: 'parallel' }, false])(
    'defaults v2 web search without replacing profile settings (%j)',
    async websearch => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-websearch-'));
      try {
        const profilePath = path.join(home, 'profile.json');
        const profile = { command: { test: { template: 'Run tests' } }, websearch };
        await fs.writeFile(profilePath, JSON.stringify(profile));
        const env = { HOME: home, KILO_CONFIG: profilePath };
        const result = await prepareKilo2RuntimeEnvironment({ env, config: {} });
        expect(result.env.KILO2_CONFIG).not.toBe(profilePath);
        expect(JSON.parse(await fs.readFile(result.env.KILO2_CONFIG, 'utf8'))).toEqual({
          ...profile,
          websearch: websearch ?? { provider: 'exa' },
        });
        expect(await fs.readFile(profilePath, 'utf8')).toBe(JSON.stringify(profile));
        expect(result.config.websearch).toBeUndefined();
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  );

  it('writes the Exa default into the runtime home when no disk profile exists', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-websearch-'));
    try {
      const result = await prepareKilo2RuntimeEnvironment({ env: { HOME: home }, config: {} });
      const configPath = path.join(home, '.config', 'kilo', 'cloud-agent-v2.json');
      expect(result.env.KILO2_CONFIG).toBe(configPath);
      expect(JSON.parse(await fs.readFile(configPath, 'utf8'))).toEqual({
        websearch: { provider: 'exa' },
      });
      expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('does not prepare a config file when HOME is unset', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-websearch-'));
    try {
      const profilePath = path.join(home, 'profile.json');
      await fs.writeFile(profilePath, JSON.stringify({ websearch: false }));
      const result = await prepareKilo2RuntimeEnvironment({
        env: { KILO_CONFIG: profilePath },
        config: {},
      });
      expect(result.env.KILO2_CONFIG).toBe(profilePath);
      expect(await fs.readdir(home)).not.toContain('cloud-agent-v2.json');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    ['missing', undefined],
    ['malformed', '{not json'],
    ['a non-record', '["array"]'],
  ])('falls back to the Exa default when the disk profile is %s', async (_label, content) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-websearch-'));
    const logPath = path.join(home, 'wrapper.log');
    const originalLogPath = process.env.WRAPPER_LOG_PATH;
    process.env.WRAPPER_LOG_PATH = logPath;
    try {
      const profilePath = path.join(home, 'profile.json');
      if (content !== undefined) await fs.writeFile(profilePath, content);
      const result = await prepareKilo2RuntimeEnvironment({
        env: {
          HOME: home,
          KILO_CONFIG: profilePath,
        },
        config: {},
      });
      expect(JSON.parse(await fs.readFile(result.env.KILO2_CONFIG, 'utf8'))).toEqual({
        websearch: { provider: 'exa' },
      });
      expect(await fs.readFile(logPath, 'utf8')).toContain(profilePath);
    } finally {
      if (originalLogPath === undefined) delete process.env.WRAPPER_LOG_PATH;
      else process.env.WRAPPER_LOG_PATH = originalLogPath;
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.each([undefined, '0', '1'])('enables release config for v2 when inherited as %s', value => {
    const env: Record<string, string> =
      value === undefined ? {} : { KILO_USE_RELEASE_CONFIG: value };
    const original = { ...env };
    const result = kilo2RuntimeEnvironment({ env, config: {} });
    expect(result.env.KILO_USE_RELEASE_CONFIG).toBe('1');
    expect(kilo2RuntimeEnvironment(result)).toEqual(result);
    expect(env).toEqual(original);
  });

  it('disables the Flow plugin in both inline v2 config environments', () => {
    const result = kilo2RuntimeEnvironment({ env: {}, config: {} });
    expect(result.config.plugins).toEqual(['-kilocode.flow']);
  });

  it('keeps configured plugins and the Cloud wakeup plugin beside one Flow removal', () => {
    const wakeup = {
      package: 'file:///runtime/cloud-wakeup',
      options: { url: 'https://wakeups.example/wakeups' },
    };
    const configured = [
      'existing-plugin',
      { package: 'existing-package', options: { enabled: true } },
    ];
    const result = kilo2RuntimeEnvironment({
      env: {
        KILO_CLOUD_WAKEUP_PLUGIN: JSON.stringify(wakeup),
        KILO_CLOUD_WAKEUP_SECRET: 'fixture-secret',
      },
      config: { plugins: [...configured, '-kilocode.flow'] },
    });
    const parsed = result.config;
    expect(parsed).toMatchObject({
      plugins: [...configured, wakeup, '-kilocode.flow'],
      permission: { 'cloud-wakeup': 'allow' },
    });
    expect(JSON.stringify(parsed)).not.toContain('fixture-secret');
    expect(result.env.KILO_CLOUD_WAKEUP_PLUGIN).toBeUndefined();
    expect(kilo2RuntimeEnvironment(result)).toEqual(result);
  });

  it('never copies a wakeup secret from plugin options into v2 config', () => {
    const result = kilo2RuntimeEnvironment({
      env: {
        KILO_CLOUD_WAKEUP_PLUGIN: JSON.stringify({
          package: 'file:///runtime/cloud-wakeup',
          options: { url: 'https://wakeups.example/wakeups', secret: 'legacy-secret' },
        }),
      },
      config: {},
    });
    expect(result.config.plugins).toEqual([
      {
        package: 'file:///runtime/cloud-wakeup',
        options: { url: 'https://wakeups.example/wakeups' },
      },
      '-kilocode.flow',
    ]);
    expect(JSON.stringify(result.config)).not.toContain('legacy-secret');
  });

  it('uses the v2 background subagent default without changing the v1 environment', () => {
    const env = { env: { KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'false' }, config: {} };
    expect(kilo2RuntimeEnvironment(env).env.KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS).toBeUndefined();
    expect(env.env.KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS).toBe('false');
  });

  it('passes the disk-backed profile to v2 without putting templates in the environment', () => {
    const result = kilo2RuntimeEnvironment({
      env: {
        HOME: '/shared',
        KILO_CONFIG: '/shared/.config/kilo/profile.json',
      },
      config: {},
    });
    expect(result.env.KILO2_CONFIG).toBe('/shared/.config/kilo/profile.json');
    expect(result.config.commands).toBeUndefined();
  });

  it.each([
    { skills: ['/extra'] },
    { skills: { paths: ['/extra'], urls: ['https://example.com/skills'] } },
  ])('adds profile skills to configured v2 discovery sources', ({ skills }) => {
    const env = { env: { HOME: '/shared' }, config: { skills } };
    const result = kilo2RuntimeEnvironment(env);
    expect(result.config.skills).toEqual([
      '/extra',
      ...(Array.isArray(skills) ? [] : ['https://example.com/skills']),
      '/shared/.kilocode/skills',
    ]);
    expect(kilo2RuntimeEnvironment(result)).toEqual(result);
    expect(env.config.skills).toEqual(skills);
  });

  it('exposes drain only through the v2 harness', () => {
    const options = { server: { url: 'http://127.0.0.1:1' }, directory: '/workspace' };
    expect(runtimeHarness({}).create(options).drainSession).toBeUndefined();
    expect(
      runtimeHarness({ KILO_RUNTIME_HARNESS: 'kilo2' }).create(options).drainSession
    ).toBeFunction();
  });
  it('exposes legacy rule files to V2 once without replacing repository instruction configuration', () => {
    const original = {
      env: {
        HOME: '/workspace-shared-home',
      },
      config: {
        instructions: ['AGENTS.md', '/workspace-shared-home/.kilocode/rules/*.md'],
        mcp: { fixture: { type: 'remote', url: 'http://localhost:1/mcp' } },
      },
    };
    const result = kilo2RuntimeEnvironment(original);
    const config = result.config;
    expect(config.instructions).toEqual([
      'AGENTS.md',
      '/workspace-shared-home/.kilocode/rules/*.md',
    ]);
    expect(config.mcp).toEqual(original.config.mcp);
    expect(result.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(kilo2RuntimeEnvironment(result).config).toEqual(result.config);
  });

  it('adds the workspace rules source when no instructions were configured', () => {
    const env = { env: { HOME: '/shared' }, config: {} };
    expect(kilo2RuntimeEnvironment(env).config.instructions).toEqual([
      '/shared/.kilocode/rules/*.md',
    ]);
    // V1 keeps its implicit rule discovery, with no second configured copy.
    expect(env.config).toEqual({});
  });
  it('selects v1 by default and rejects unknown harnesses and untrusted binary paths', () => {
    expect(runtimeHarness({}).kind).toBe('kilo');
    expect(runtimeHarness({ KILO_RUNTIME_HARNESS: 'kilo2' }).cli).toBe('kilo2');
    expect(() => runtimeHarness({ KILO_RUNTIME_HARNESS: 'unknown' })).toThrow();
    expect(() =>
      runtimeHarness({ KILO_RUNTIME_HARNESS: 'kilo2', KILO_RUNTIME_CLI_PATH: '/tmp/untrusted' })
    ).toThrow();
  });

  it('retains generated Cloud permissions and selects the local gateway for v2', () => {
    const permission = { external_directory: 'allow', bash: { '*': 'allow', 'git push *': 'ask' } };
    const result = kilo2RuntimeEnvironment({
      env: {
        HOME: '/isolated',
      },
      config: {
        permission,
        provider: { kilo: { options: { baseURL: 'http://localhost:3200/api/gateway' } } },
        indexing: { enabled: false },
      },
    });
    expect(result.env.KILO_AI_GATEWAY_URL).toBe('http://localhost:3200/api/gateway');
    expect(result.config.permission).toEqual(permission);
    expect(result.config.indexing).toBeUndefined();
    expect(
      kilo2RuntimeEnvironment({
        env: {},
        config: {
          provider: { kilo: { options: { baseURL: 'http://localhost:6300/api' } } },
        },
      }).env.KILO_AI_GATEWAY_URL
    ).toBe('http://localhost:6300/api/openrouter');
  });

  it.each([
    ['http://host.docker.internal:12094', 'http://host.docker.internal:12094/api/openrouter'],
    ['http://host.docker.internal:12094/', 'http://host.docker.internal:12094/api/openrouter'],
    ['http://localhost:6300/api', 'http://localhost:6300/api/openrouter'],
    [
      'https://worker.example/prefix/api/runtime-credential-proxy/provider',
      'https://worker.example/prefix/api/runtime-credential-proxy/provider/api/openrouter',
    ],
    ['https://worker.example/api/openrouter', 'https://worker.example/api/openrouter'],
  ])(
    'routes native catalog and inference through the same scoped provider root: %s',
    (baseURL, expected) => {
      const result = kilo2RuntimeEnvironment({
        env: {},
        config: {
          provider: { kilo: { options: { baseURL, kilocodeToken: 'test-runtime-handle' } } },
        },
      });
      expect(result.env.KILO_AI_GATEWAY_URL).toBe(expected);
      expect(result.config).toHaveProperty('provider.kilo.options', {
        baseURL: expected,
        kilocodeToken: 'test-runtime-handle',
      });
    }
  );

  it('preserves the projected organization through the v2 config adapter', () => {
    const result = kilo2RuntimeEnvironment({
      env: {
        KILOCODE_ORGANIZATION_ID: 'org-session',
      },
      config: {
        provider: {
          kilo: {
            options: {
              baseURL: 'https://worker.example/api/openrouter',
              kilocodeOrganizationId: 'org-session',
            },
          },
        },
      },
    });
    expect(result.env.KILOCODE_ORGANIZATION_ID).toBe('org-session');
    expect(result.config).toHaveProperty(
      'provider.kilo.options.kilocodeOrganizationId',
      'org-session'
    );
  });

  it('keeps heartbeat comments and frames split across transport chunks', async () => {
    const chunks = [': heart', 'beat\n\nda', 'ta: {"type":"server.connected"}\n\n'];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const frames: string[] = [];
    for await (const frame of readKilo2Sse(body, new AbortController().signal)) frames.push(frame);
    expect(frames).toEqual([': heartbeat', 'data: {"type":"server.connected"}']);
  });

  it('refuses a symlinked profile.json instead of exfiltrating external JSON into cloud-agent-v2.json', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-symlink-profile-'));
    try {
      const home = path.join(root, 'home');
      const configDir = path.join(home, '.config', 'kilo');
      const externalSecret = path.join(root, 'secret.json');
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(externalSecret, JSON.stringify({ secretToken: 'root-only-secret' }));
      const symlinkProfile = path.join(configDir, 'profile.json');
      await fs.symlink(externalSecret, symlinkProfile);

      const result = await prepareKilo2RuntimeEnvironment({
        env: {
          HOME: home,
          KILO_CONFIG: symlinkProfile,
        },
        config: {},
      });

      const written = JSON.parse(await fs.readFile(result.env.KILO2_CONFIG, 'utf8'));
      expect(written).toEqual({ websearch: { provider: 'exa' } });
      expect(written.secretToken).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses writing cloud-agent-v2.json through a symlinked config directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-symlink-dir-'));
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      await fs.mkdir(path.join(home, '.config'), { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(home, '.config', 'kilo'), 'dir');

      let threw = false;
      try {
        await prepareKilo2RuntimeEnvironment({ env: { HOME: home }, config: {} });
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
