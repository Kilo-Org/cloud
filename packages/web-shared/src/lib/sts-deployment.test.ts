import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  isLocalStsIssuer,
  isLoopbackStsUrl,
  matchesUtsEnvironment,
  stsEnvironmentOfRuntime,
  stsIssuerOfDeployment,
} from './sts-deployment';
import { isConfirmedVercelProduction } from './vercel-deployment';

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' } as const;
const LOCAL = {} as const;
const FOREIGN_ISSUER = 'https://sts.example.test';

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

describe('isConfirmedVercelProduction', () => {
  it('requires both Vercel labels to be exactly production', () => {
    expect(isConfirmedVercelProduction(PRODUCTION)).toBe(true);
    expect(isConfirmedVercelProduction({ VERCEL_ENV: 'production' })).toBe(false);
    expect(isConfirmedVercelProduction({ VERCEL_TARGET_ENV: 'production' })).toBe(false);
    expect(
      isConfirmedVercelProduction({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' })
    ).toBe(false);
    expect(
      isConfirmedVercelProduction({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'preview' })
    ).toBe(false);
    expect(isConfirmedVercelProduction(STAGING)).toBe(false);
    expect(isConfirmedVercelProduction(LOCAL)).toBe(false);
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
    expect(isLoopbackStsUrl('https://localhost:8825')).toBe(false);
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
