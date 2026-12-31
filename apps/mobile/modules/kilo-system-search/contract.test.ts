/* eslint-disable import/no-nodejs-modules -- parity check reads generated sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSystemSearchContract,
  checkTypeScriptConsumerSource,
  generateKotlinSource,
  generateSwiftSource,
  generateTypeScriptSource,
  TYPESCRIPT_NOTIFICATION_PATH,
  TYPESCRIPT_PROVIDER_PR_REF_PATH,
  TYPESCRIPT_SECURITY_AGENT_PATH,
  TYPESCRIPT_SESSION_DETAIL_ROUTES_PATH,
  validateSystemSearchContract,
} from '../../scripts/generate-system-search-contract.mjs';
import {
  SYSTEM_SEARCH_APP_GROUP_PREFIX,
  SYSTEM_SEARCH_APP_SCHEME_PREFIX,
  SYSTEM_SEARCH_FINDING_HREF_PREFIX,
  SYSTEM_SEARCH_MOVED_HREF_PREFIXES,
  SYSTEM_SEARCH_PULL_REQUEST_HREF_PREFIX,
  SYSTEM_SEARCH_SESSION_HREF_PREFIX,
  SYSTEM_SEARCH_TIMEOUT_ERROR_CODE,
  SYSTEM_SEARCH_TIMEOUT_MESSAGE,
  SYSTEM_SEARCH_TIMEOUT_SECONDS,
  SYSTEM_SEARCH_UNRESOLVED_ERROR_CODE,
} from './src/system-search-contract';

type SystemSearchContractManifest = {
  appSchemePrefix: string;
  appGroupPrefix: string;
  errorCodes: { timeout: string; unresolved: string };
  timeout: { seconds: number; message: string };
  hrefPrefixes: { session: string; pullRequest: string; finding: string };
  movedHrefPrefixes: { from: string; to: string }[];
};

const manifest = JSON.parse(
  readFileSync(new URL('system-search-contract.json', import.meta.url), 'utf8')
) as SystemSearchContractManifest;
const kotlinSource = readFileSync(
  new URL(
    'android/src/main/java/expo/modules/kilosystemsearch/KiloSystemSearchModule.kt',
    import.meta.url
  ),
  'utf8'
);
const swiftSource = readFileSync(
  new URL('ios/KiloSystemSearchModule.swift', import.meta.url),
  'utf8'
);

describe('system search contract', () => {
  it('keeps generated TypeScript, Kotlin, and Swift outputs in sync with the manifest', () => {
    const contract = validateSystemSearchContract(manifest);
    expect(generateTypeScriptSource(contract)).toBe(
      readFileSync(new URL('src/system-search-contract.ts', import.meta.url), 'utf8')
    );
    expect(generateKotlinSource(contract)).toBe(
      readFileSync(
        new URL(
          'android/src/main/java/expo/modules/kilosystemsearch/SystemSearchContract.kt',
          import.meta.url
        ),
        'utf8'
      )
    );
    expect(generateSwiftSource(contract)).toBe(
      readFileSync(new URL('ios/SystemSearchContract.swift', import.meta.url), 'utf8')
    );
    expect(checkSystemSearchContract()).toEqual([]);
  });

  it('exports the manifest values from the generated TypeScript module', () => {
    expect(SYSTEM_SEARCH_APP_SCHEME_PREFIX).toBe(manifest.appSchemePrefix);
    expect(SYSTEM_SEARCH_APP_GROUP_PREFIX).toBe(manifest.appGroupPrefix);
    expect(SYSTEM_SEARCH_TIMEOUT_ERROR_CODE).toBe(manifest.errorCodes.timeout);
    expect(SYSTEM_SEARCH_UNRESOLVED_ERROR_CODE).toBe(manifest.errorCodes.unresolved);
    expect(SYSTEM_SEARCH_TIMEOUT_SECONDS).toBe(manifest.timeout.seconds);
    expect(SYSTEM_SEARCH_TIMEOUT_MESSAGE).toBe(manifest.timeout.message);
    expect(SYSTEM_SEARCH_SESSION_HREF_PREFIX).toBe(manifest.hrefPrefixes.session);
    expect(SYSTEM_SEARCH_PULL_REQUEST_HREF_PREFIX).toBe(manifest.hrefPrefixes.pullRequest);
    expect(SYSTEM_SEARCH_FINDING_HREF_PREFIX).toBe(manifest.hrefPrefixes.finding);
    expect(SYSTEM_SEARCH_MOVED_HREF_PREFIXES).toEqual(
      manifest.movedHrefPrefixes.map(entry => [entry.from, entry.to])
    );
  });

  it('rejects hardcoded route prefixes in centralized TypeScript consumers', () => {
    const contract = validateSystemSearchContract(manifest);
    const cases: [string, string, string][] = [
      [TYPESCRIPT_SESSION_DETAIL_ROUTES_PATH, 'SESSION_HREF_PREFIX', manifest.hrefPrefixes.session],
      [TYPESCRIPT_NOTIFICATION_PATH, 'SESSION_HREF_PREFIX', manifest.hrefPrefixes.session],
      [
        TYPESCRIPT_PROVIDER_PR_REF_PATH,
        'PULL_REQUEST_HREF_PREFIX',
        manifest.hrefPrefixes.pullRequest,
      ],
      [TYPESCRIPT_SECURITY_AGENT_PATH, 'FINDING_HREF_PREFIX', manifest.hrefPrefixes.finding],
    ];
    for (const [path, reference, literal] of cases) {
      const passing: string[] = [];
      expect(
        checkTypeScriptConsumerSource(contract, path, `const href = ${reference};`, passing)
      ).toEqual([]);
      expect(passing).toEqual([]);

      const errors: string[] = [];
      checkTypeScriptConsumerSource(contract, path, `const href = "${literal}";`, errors);
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`must reference ${reference}`),
          expect.stringContaining(`contains hardcoded ${JSON.stringify(literal)}`),
        ])
      );
    }
  });

  it('makes native modules read the generated contract instead of hardcoding literals', () => {
    expect(kotlinSource).toContain('SystemSearchContract.TIMEOUT_ERROR_CODE');
    expect(kotlinSource).toContain('SystemSearchContract.UNRESOLVED_ERROR_CODE');
    expect(kotlinSource).toContain('SystemSearchContract.MOVED_HREF_PREFIXES');
    expect(kotlinSource).toContain('SystemSearchContract.APP_SCHEME_PREFIX');
    expect(kotlinSource).toContain('SystemSearchContract.APP_GROUP_PREFIX');
    expect(kotlinSource).toContain('SystemSearchContract.TIMEOUT_SECONDS');
    expect(kotlinSource).toContain('SystemSearchContract.TIMEOUT_MESSAGE');
    expect(kotlinSource).not.toContain(`"${manifest.appSchemePrefix}"`);
    expect(kotlinSource).not.toContain(`"${manifest.appGroupPrefix}"`);
    expect(kotlinSource).not.toContain(manifest.errorCodes.timeout);
    expect(kotlinSource).not.toContain(manifest.errorCodes.unresolved);
    expect(kotlinSource).not.toContain(`${manifest.timeout.seconds}L`);
    expect(kotlinSource).not.toContain(manifest.timeout.message);
    expect(swiftSource).toContain('SystemSearchContract.timeoutErrorCode');
    expect(swiftSource).toContain('SystemSearchContract.timeoutSeconds');
    expect(swiftSource).toContain('SystemSearchContract.timeoutMessage');
    expect(swiftSource).not.toContain(manifest.errorCodes.timeout);
    expect(swiftSource).not.toContain(`.seconds(${manifest.timeout.seconds})`);
    expect(swiftSource).not.toContain(manifest.timeout.message);
  });

  it('rejects malformed timeout entries in the manifest', () => {
    expect(validateSystemSearchContract(manifest)).toMatchObject({ timeout: manifest.timeout });
    const cases: unknown[] = [
      undefined,
      null,
      [],
      { seconds: 30 },
      { seconds: 30, message: 'The system search index did not respond.', extra: true },
      { seconds: 0, message: 'The system search index did not respond.' },
      { seconds: -1, message: 'The system search index did not respond.' },
      { seconds: 1.5, message: 'The system search index did not respond.' },
      { seconds: Number.MAX_SAFE_INTEGER + 1, message: 'The system search index did not respond.' },
      { seconds: '30', message: 'The system search index did not respond.' },
      { seconds: 30, message: '' },
      { seconds: 30, message: 123 },
    ];
    for (const timeout of cases) {
      const invalid: unknown = { ...manifest, timeout };
      expect(() => validateSystemSearchContract(invalid)).toThrow();
    }
  });
});
