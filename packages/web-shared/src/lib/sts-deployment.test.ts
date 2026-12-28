import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  isConfirmedVercelProduction,
  isConfirmedVercelProductionSts,
  isLocalStsIssuer,
  isLoopbackStsUrl,
  matchesUtsEnvironment,
  stsEnvironmentOfRuntime,
  stsIssuerOfDeployment,
} from './sts-deployment';

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' } as const;
const LOCAL = {} as const;
const FOREIGN_ISSUER = 'https://sts.example.test';

describe('isConfirmedVercelProduction', () => {
  it.each([
    ['both production labels', PRODUCTION, true],
    ['production environment without target', { VERCEL_ENV: 'production' }, false],
    ['production target without environment', { VERCEL_TARGET_ENV: 'production' }, false],
    [
      'production environment with another target',
      { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' },
      false,
    ],
    [
      'preview environment with production target',
      { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' },
      false,
    ],
    ['staging labels', STAGING, false],
    ['empty runtime', LOCAL, false],
  ])('%s', (_label, runtime, expected) => {
    expect(isConfirmedVercelProduction(runtime)).toBe(expected);
    expect(isConfirmedVercelProductionSts(runtime)).toBe(expected);
  });

  it('reads process.env by default and honors both labels', () => {
    const original = process.env;
    try {
      process.env = { ...original, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
      expect(isConfirmedVercelProduction()).toBe(true);
      process.env = { ...original, VERCEL_ENV: 'production' };
      expect(isConfirmedVercelProduction()).toBe(false);
    } finally {
      process.env = original;
    }
  });
});

describe('stsEnvironmentOfRuntime', () => {
  it.each([
    ['confirmed production', PRODUCTION, 'production'],
    ['outside Vercel', LOCAL, 'development'],
  ])('%s', (_label, runtime, expected) => {
    expect(stsEnvironmentOfRuntime(runtime)).toBe(expected);
  });

  it('refuses previews, retired staging, and mismatched production labels instead of defaulting', () => {
    expect(stsEnvironmentOfRuntime({ VERCEL_ENV: 'production' })).toBeNull();
    expect(stsEnvironmentOfRuntime({ VERCEL: '1' })).toBeNull();
    expect(
      stsEnvironmentOfRuntime({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' })
    ).toBeNull();
    expect(stsEnvironmentOfRuntime(STAGING)).toBeNull();
    expect(
      stsEnvironmentOfRuntime({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' })
    ).toBeNull();
  });
});

describe('stsIssuerOfDeployment', () => {
  it('pins production to the production issuer and never resolves loopback there', () => {
    expect(stsIssuerOfDeployment(PRODUCTION, STS_ISSUERS.production)).toBe(STS_ISSUERS.production);
    expect(stsIssuerOfDeployment(PRODUCTION, LOCAL_STS_ISSUER)).toBeNull();
    expect(stsIssuerOfDeployment(PRODUCTION, FOREIGN_ISSUER)).toBeNull();
  });

  it('refuses every issuer other than the production primary in confirmed production', () => {
    expect(STS_ISSUERS.production).toBe('https://sts.kilo-sts.dev');
    expect(stsIssuerOfDeployment(PRODUCTION, FOREIGN_ISSUER)).toBeNull();
    expect(stsIssuerOfDeployment(LOCAL, FOREIGN_ISSUER)).toBeNull();
    expect(stsIssuerOfDeployment(STAGING, FOREIGN_ISSUER)).toBeNull();
  });

  it('admits only the loopback issuer outside Vercel', () => {
    expect(stsIssuerOfDeployment(LOCAL, LOCAL_STS_ISSUER)).toBe(LOCAL_STS_ISSUER);
    expect(stsIssuerOfDeployment(LOCAL, FOREIGN_ISSUER)).toBeNull();
    expect(stsIssuerOfDeployment(LOCAL, 'http://localhost:9999')).toBeNull();
    expect(stsIssuerOfDeployment(STAGING, LOCAL_STS_ISSUER)).toBeNull();
  });
});

describe('local issuer helpers', () => {
  it('recognizes only the exact local issuer', () => {
    expect(isLocalStsIssuer(LOCAL_STS_ISSUER)).toBe(true);
    expect(isLocalStsIssuer('http://localhost:9999')).toBe(false);
    expect(isLoopbackStsUrl('http://localhost:8825')).toBe(true);
    expect(isLoopbackStsUrl('http://[::1]:8825')).toBe(true);
    expect(isLoopbackStsUrl('http://127.0.0.1:80')).toBe(true);
    expect(isLoopbackStsUrl('http://[::1]:80')).toBe(true);
    expect(isLoopbackStsUrl('http://user@127.0.0.1:8825')).toBe(false);
    expect(isLoopbackStsUrl('http:\\\\127.0.0.1:8825')).toBe(false);
    expect(isLoopbackStsUrl('http:/\\127.0.0.1:8825')).toBe(false);
    expect(isLoopbackStsUrl('HTTP://127.0.0.1:8825')).toBe(false);
    expect(isLoopbackStsUrl('https://localhost:8825')).toBe(false);
    expect(isLoopbackStsUrl('http://receiver.example.test:8825')).toBe(false);
  });
});

describe('matchesUtsEnvironment', () => {
  it('requires the matching environment and canonical issuer', () => {
    const local = { environment: 'development' as const, issuer: LOCAL_STS_ISSUER };
    const production = { environment: 'production' as const, issuer: STS_ISSUERS.production };
    expect(matchesUtsEnvironment(local, 'development')).toBe(true);
    expect(matchesUtsEnvironment({ ...local, issuer: FOREIGN_ISSUER }, 'development')).toBe(false);
    expect(matchesUtsEnvironment(local, 'production')).toBe(false);
    expect(matchesUtsEnvironment(production, 'development')).toBe(false);
    expect(matchesUtsEnvironment(production, 'production')).toBe(true);
    expect(matchesUtsEnvironment({ ...production, issuer: FOREIGN_ISSUER }, 'production')).toBe(
      false
    );
  });
});
