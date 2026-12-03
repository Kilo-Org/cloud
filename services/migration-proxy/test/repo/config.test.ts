import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { claimsMismatch } from '../../src/attest';
import { GITHUB_RELAY_URL, expectedRun, readConfig } from '../../src/config';

/**
 * The three-barrier production refusal's first barrier (contract §3), against the real top-level
 * services/migration-proxy/wrangler.jsonc, read with Wrangler's own parser.
 */

const CONFIG_PATH = join(import.meta.dirname, '../../wrangler.jsonc');
const SOURCE = readFileSync(CONFIG_PATH, 'utf8');

type RawBlock = { vars?: Record<string, unknown> };
type RawConfig = RawBlock & { env?: Record<string, RawBlock> };

function readRaw(source: string): RawConfig {
  const dir = mkdtempSync(join(tmpdir(), 'mp-config-'));
  try {
    const path = join(dir, 'wrangler.jsonc');
    writeFileSync(path, source);
    return experimental_readRawConfig({ config: path }).rawConfig as RawConfig;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const topLevelVars = (source = SOURCE) => readRaw(source).vars ?? {};
const stagingVars = (source = SOURCE) => readRaw(source).env?.staging?.vars ?? {};

/** The values slice E sets (production's target, the App ids, the review baseline). */
const SET_BY_E = {
  MIGRATION_DB_TARGET: 'db.abcdefghijklmnopqrst.supabase.co:5432/postgres',
  MIGRATION_PROXY_GITHUB_APP_ID: '1234567',
  MIGRATION_PROXY_GITHUB_INSTALLATION_ID: '89012345',
  MIGRATION_REVIEW_BASELINE_SHA: 'c4e5c74b9e0000000000000000000000000000aa',
};

/** Replaces one var's value in the top-level block of the file's text. */
function withTopLevelVar(name: string, value: string | null): string {
  const pattern = new RegExp(`\\n    "${name}": "[^"]*",`);
  const [topLevel, rest] = SOURCE.split('"env": {');
  expect(pattern.test(topLevel)).toBe(true);
  const changed = topLevel.replace(pattern, value === null ? '' : `\n    "${name}": "${value}",`);
  return `${changed}"env": {${rest}`;
}

describe('the real wrangler.jsonc', () => {
  it('loads its top level as production, member, kilo_migration_proxy once E sets its values', () => {
    const vars = topLevelVars();
    const unset = readConfig(vars);
    expect(unset).toEqual({
      ok: false,
      problems: [
        'MIGRATION_DB_TARGET: not <host>:5432/<database>',
        'MIGRATION_PROXY_GITHUB_APP_ID: not set',
        'MIGRATION_PROXY_GITHUB_INSTALLATION_ID: not set',
        'MIGRATION_REVIEW_BASELINE_SHA: not set',
      ],
    });
    const loaded = readConfig({ ...vars, ...SET_BY_E });
    expect(loaded.ok && loaded.config).toMatchObject({
      environment: 'production',
      loginMode: 'member',
      user: 'kilo_migration_proxy',
      sessionKey: 'label',
      sampleMinutes: 60,
      runDeadlineSeconds: 21_600,
    });
  });

  it('loads env.staging alone as staging, direct, postgres, pid, sample 0', () => {
    const loaded = readConfig(stagingVars());
    expect(loaded.ok && loaded.config).toMatchObject({
      environment: 'staging',
      loginMode: 'direct',
      user: 'postgres',
      sessionKey: 'pid',
      sampleMinutes: 0,
      target: { host: 'db.xrcpuwfztrhiazsslhuu.supabase.co', port: 5432, database: 'postgres' },
      github: { appId: '5952011', installationId: '186479258' },
      reviewBaselineSha: 'dd05d644626ca17bacb80a8b43384622f87a0605',
    });
  });

  it.each([
    ['direct mode', 'MIGRATION_DB_LOGIN_MODE', 'direct'],
    ['the postgres login', 'MIGRATION_DB_USER', 'postgres'],
    ['postgres through the pooler', 'MIGRATION_DB_USER', 'postgres.abcdefghijklmnopqrst'],
    ['an unknown login', 'MIGRATION_DB_USER', 'migration_admin'],
    ['a member login with a malformed ref', 'MIGRATION_DB_USER', 'kilo_migration_proxy.ABC'],
    ['no environment', 'MIGRATION_PROXY_ENVIRONMENT', null],
    ['an unknown environment', 'MIGRATION_PROXY_ENVIRONMENT', 'prod'],
    ['the removed development environment', 'MIGRATION_PROXY_ENVIRONMENT', 'development'],
  ])('refuses a copy whose top level has %s', (_label, name, value) => {
    const vars = { ...topLevelVars(withTopLevelVar(name, value)), ...SET_BY_E };
    expect(readConfig(vars).ok).toBe(false);
  });

  it('accepts the pooler form of the member login in production', () => {
    const vars = {
      ...topLevelVars(
        withTopLevelVar('MIGRATION_DB_USER', 'kilo_migration_proxy.abcdefghijklmnopqrst')
      ),
      ...SET_BY_E,
    };
    expect(readConfig(vars).ok).toBe(true);
  });

  it('requires the production relay and a dedicated App for a scoped production login', () => {
    const scoped = withTopLevelVar('MIGRATION_DB_LOGIN_MODE', 'scoped-member');
    const vars = { ...topLevelVars(scoped), ...SET_BY_E };
    expect(readConfig(vars)).toEqual({
      ok: false,
      problems: ['MIGRATION_PROXY_GITHUB_RELAY_MINT: production scoped-member requires relay mint'],
    });
    const relayed = {
      ...vars,
      MIGRATION_PROXY_GITHUB_RELAY_MINT: 'production',
      MIGRATION_PROXY_GITHUB_RELAY_URL: GITHUB_RELAY_URL,
    };
    const loaded = readConfig(relayed);
    expect(loaded.ok && loaded.config.loginMode).toBe('scoped-member');
    const staging = stagingVars();
    expect(
      readConfig({
        ...relayed,
        MIGRATION_PROXY_GITHUB_APP_ID: staging.MIGRATION_PROXY_GITHUB_APP_ID,
      })
    ).toEqual({
      ok: false,
      problems: ['MIGRATION_PROXY_GITHUB_RELAY_MINT: requires a separate production installation'],
    });
    expect(readConfig({ ...relayed, MIGRATION_DB_USER: 'postgres' }).ok).toBe(false);
  });

  it.each([
    ['label', { MIGRATION_SESSION_KEY: 'label' }],
    ['a sample', { MIGRATION_SESSION_SAMPLE_MINUTES: '60' }],
  ])('refuses staging direct mode with %s', (_label, change) => {
    expect(readConfig({ ...stagingVars(), ...change })).toMatchObject({ ok: false });
  });

  it('accepts a loopback fake GitHub only on the local stack', () => {
    const fake = { MIGRATION_PROXY_GITHUB_API_URL: 'http://127.0.0.1:8787' };
    const production = readConfig({ ...topLevelVars(), ...SET_BY_E, ...fake });
    expect(production).toEqual({
      ok: false,
      problems: ['MIGRATION_PROXY_GITHUB_API_URL: only the local stack may set a loopback fake'],
    });
    expect(readConfig({ ...stagingVars(), ...fake }).ok).toBe(false);
    const local = readConfig({ ...stagingVars(), ...fake, MIGRATION_PROXY_LOCAL: '1' });
    expect(local.ok && local.config.github.apiUrl).toBe('http://127.0.0.1:8787');
    expect(local.ok && local.config.local).toBe(true);
    const deployed = readConfig({ ...topLevelVars(), ...SET_BY_E });
    expect(deployed.ok && deployed.config.github.apiUrl).toBe('https://api.github.com');
    expect(deployed.ok && deployed.config.local).toBe(false);
  });

  it('refuses the local marker in production', () => {
    expect(readConfig({ ...topLevelVars(), ...SET_BY_E, MIGRATION_PROXY_LOCAL: '1' })).toEqual({
      ok: false,
      problems: ['MIGRATION_PROXY_LOCAL: only a non-production environment may set it'],
    });
  });

  it('ships the relay off in production and on in staging, and accepts only the real relay or the local stack fake', () => {
    expect(topLevelVars().MIGRATION_PROXY_GITHUB_RELAY_URL).toBe('');
    expect(stagingVars().MIGRATION_PROXY_GITHUB_RELAY_URL).toBe(
      'https://github-relay.kiloapps.io/migration-proxy'
    );
    const production = readConfig({ ...topLevelVars(), ...SET_BY_E });
    expect(production.ok && production.config.github.relayUrl).toBeNull();
    const staging = readConfig(stagingVars());
    expect(staging.ok && staging.config.github).toMatchObject({
      apiUrl: 'https://api.github.com',
      relayUrl: 'https://github-relay.kiloapps.io/migration-proxy',
    });
    for (const vars of [{ ...topLevelVars(), ...SET_BY_E }, stagingVars()]) {
      const direct = readConfig({ ...vars, MIGRATION_PROXY_GITHUB_RELAY_URL: '' });
      expect(direct.ok && direct.config.github.relayUrl).toBeNull();
      const relayed = readConfig({ ...vars, MIGRATION_PROXY_GITHUB_RELAY_URL: GITHUB_RELAY_URL });
      expect(relayed.ok && relayed.config.github).toMatchObject({
        apiUrl: 'https://api.github.com',
        relayUrl: 'https://github-relay.kiloapps.io/migration-proxy',
      });
      for (const other of [
        'https://github-relay.kiloapps.io',
        'https://github-relay.kiloapps.io/migration-proxy/',
        'http://github-relay.kiloapps.io/migration-proxy',
        'https://relay.example.com/migration-proxy',
        'http://127.0.0.1:8790/migration-proxy',
      ]) {
        expect(readConfig({ ...vars, MIGRATION_PROXY_GITHUB_RELAY_URL: other })).toEqual({
          ok: false,
          problems: [
            `MIGRATION_PROXY_GITHUB_RELAY_URL: only empty, ${GITHUB_RELAY_URL} or a loopback fake on the local stack`,
          ],
        });
      }
    }
    const local = readConfig({
      ...stagingVars(),
      MIGRATION_PROXY_LOCAL: '1',
      MIGRATION_PROXY_GITHUB_RELAY_URL: 'http://127.0.0.1:8790/migration-proxy',
    });
    expect(local.ok && local.config.github.relayUrl).toBe('http://127.0.0.1:8790/migration-proxy');
  });

  it('keeps staging mint distinct from production mint', () => {
    const flag = { MIGRATION_PROXY_GITHUB_RELAY_MINT: 'staging' };
    const vars = stagingVars();
    const off = readConfig(vars);
    const on = readConfig({ ...vars, ...flag });
    expect(off.ok && off.config.github.relayMint).toBe(false);
    expect(on.ok && on.config.github.relayMint).toBe(true);
    expect(
      readConfig({
        ...topLevelVars(),
        ...SET_BY_E,
        ...flag,
        MIGRATION_PROXY_GITHUB_APP_ID: vars.MIGRATION_PROXY_GITHUB_APP_ID,
        MIGRATION_PROXY_GITHUB_INSTALLATION_ID: vars.MIGRATION_PROXY_GITHUB_INSTALLATION_ID,
        MIGRATION_PROXY_GITHUB_RELAY_URL: GITHUB_RELAY_URL,
      })
    ).toEqual({
      ok: false,
      problems: ['MIGRATION_PROXY_GITHUB_RELAY_MINT: requires the pinned staging installation'],
    });
    expect(readConfig({ ...vars, ...flag, MIGRATION_PROXY_GITHUB_INSTALLATION_ID: '2' }).ok).toBe(
      false
    );
    expect(readConfig({ ...vars, ...flag, MIGRATION_PROXY_GITHUB_RELAY_URL: '' }).ok).toBe(false);
  });

  it('refuses port 6543 and a target without a port', () => {
    for (const target of [
      'db.abcdefghijklmnopqrst.supabase.co:6543/postgres',
      'db.abcdefghijklmnopqrst.supabase.co/postgres',
      '',
    ]) {
      expect(readConfig({ ...topLevelVars(), ...SET_BY_E, MIGRATION_DB_TARGET: target }).ok).toBe(
        false
      );
    }
  });

  it('derives the login rule and the attestation re-check from the one environment constant', () => {
    const staging = readConfig(stagingVars());
    if (!staging.ok) throw new Error('staging must load');
    const stagingRun = {
      workload: 'ci-db-migrate-staging',
      github: {
        repositoryId: '1145038391',
        repositoryOwnerId: '201822503',
        environment: 'staging',
        ref: 'refs/heads/main',
        sha: 'a'.repeat(40),
        eventName: 'workflow_dispatch',
        jobWorkflowRef: expectedRun('staging').jobWorkflowRef,
        runId: '1',
        runAttempt: '1',
      },
    };
    expect(claimsMismatch(stagingRun, staging.config)).toBe(false);

    // The same vars with only the constant flipped to production: the login rule now refuses
    // direct mode, and the re-check now expects production's workflow and workload.
    expect(readConfig({ ...stagingVars(), MIGRATION_PROXY_ENVIRONMENT: 'production' }).ok).toBe(
      false
    );
    const production = { ...staging.config, environment: 'production' as const };
    expect(claimsMismatch(stagingRun, production)).toBe(true);
    expect(expectedRun('production')).toEqual({
      environment: 'production',
      jobWorkflowRef: 'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
      workload: 'ci-db-migrate',
    });
    expect(
      claimsMismatch(
        {
          workload: 'ci-db-migrate',
          github: {
            ...stagingRun.github,
            environment: 'production',
            jobWorkflowRef: expectedRun('production').jobWorkflowRef,
          },
        },
        production
      )
    ).toBe(false);
  });
});
