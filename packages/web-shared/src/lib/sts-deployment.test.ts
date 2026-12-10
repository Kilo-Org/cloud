import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  isLocalStsIssuer,
  isLoopbackStsUrl,
  matchesUtsEnvironment,
  senderStsEnvironmentOf,
  stsEnvironmentOfRuntime,
  stsIssuerForEnvironment,
  stsIssuerOfDeployment,
} from './sts-deployment';

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' } as const;
const LOCAL = {} as const;

describe('stsEnvironmentOfRuntime', () => {
  it.each([
    ['confirmed production', PRODUCTION, 'production'],
    ['outside Vercel', LOCAL, 'staging'],
  ])('%s', (_label, runtime, expected) => {
    expect(stsEnvironmentOfRuntime(runtime)).toBe(expected);
  });

  it('refuses previews, retired staging, and mismatched production labels instead of defaulting', () => {
    expect(stsEnvironmentOfRuntime({ VERCEL_ENV: 'production' })).toBeNull();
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
    expect(stsIssuerOfDeployment(PRODUCTION, STS_ISSUERS.staging)).toBeNull();
  });

  it('admits only the loopback issuer outside Vercel', () => {
    expect(stsIssuerOfDeployment(LOCAL, LOCAL_STS_ISSUER)).toBe(LOCAL_STS_ISSUER);
    expect(stsIssuerOfDeployment(LOCAL, STS_ISSUERS.staging)).toBe(STS_ISSUERS.staging);
    expect(stsIssuerOfDeployment(LOCAL, 'http://localhost:9999')).toBeNull();
    expect(stsIssuerOfDeployment(STAGING, LOCAL_STS_ISSUER)).toBeNull();
  });
});

describe('sender helpers', () => {
  it('classifies production and local senders and refuses previews', () => {
    expect(senderStsEnvironmentOf(PRODUCTION)).toBe('production');
    expect(senderStsEnvironmentOf(LOCAL)).toBe('development');
    expect(senderStsEnvironmentOf(STAGING)).toBeNull();
    expect(stsIssuerForEnvironment('development')).toBe(LOCAL_STS_ISSUER);
    expect(stsIssuerForEnvironment('production')).toBe(STS_ISSUERS.production);
  });

  it('recognizes only the exact local issuer', () => {
    expect(isLocalStsIssuer(LOCAL_STS_ISSUER)).toBe(true);
    expect(isLocalStsIssuer('http://localhost:9999')).toBe(false);
    expect(isLoopbackStsUrl('http://localhost:8825')).toBe(true);
    expect(isLoopbackStsUrl('https://localhost:8825')).toBe(false);
  });
});

describe('matchesUtsEnvironment', () => {
  it('requires the loopback issuer for development and the same environment otherwise', () => {
    const local = { environment: 'staging' as const, issuer: LOCAL_STS_ISSUER };
    const staging = { environment: 'staging' as const, issuer: STS_ISSUERS.staging };
    const production = { environment: 'production' as const, issuer: STS_ISSUERS.production };
    expect(matchesUtsEnvironment(local, 'development')).toBe(true);
    expect(matchesUtsEnvironment(local, 'staging')).toBe(false);
    expect(matchesUtsEnvironment(local, 'production')).toBe(false);
    expect(matchesUtsEnvironment(staging, 'development')).toBe(false);
    expect(matchesUtsEnvironment(staging, 'staging')).toBe(true);
    expect(matchesUtsEnvironment(production, 'production')).toBe(true);
    expect(matchesUtsEnvironment(production, 'staging')).toBe(false);
  });
});
