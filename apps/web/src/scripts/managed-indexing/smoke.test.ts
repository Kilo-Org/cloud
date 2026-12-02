import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import { fixtureTargets, requireTypeScriptFiles, run } from './test';

const organizationId = randomUUID();
const subject = randomUUID();

function fixtureToken(scope: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'EdDSA', typ: 'JWT' })}.${encode({
    iss: 'http://127.0.0.1:3000',
    aud: 'kilo-api',
    sub: subject,
    client_id: 'kilo-web',
    iat: now - 10,
    exp: now + 3600,
    jti: randomUUID(),
    scope,
    org: organizationId,
    sid: randomUUID(),
    env: 'development',
  })}.signature`;
}

const tokenVariables = {
  INDEXING_FIXTURE_ENABLED_TOKEN: KILO_API_INDEXING_SCOPES.enabled,
  INDEXING_FIXTURE_MANIFEST_TOKEN: KILO_API_INDEXING_SCOPES.manifest,
  INDEXING_FIXTURE_SEARCH_TOKEN: KILO_API_INDEXING_SCOPES.search,
  INDEXING_FIXTURE_UPSERT_TOKEN: KILO_API_INDEXING_SCOPES.upsert,
  INDEXING_FIXTURE_DELETE_TOKEN: KILO_API_INDEXING_SCOPES.delete,
} as const;

let fixtureDir: string;
let requestedUrls: string[];
const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fixtureDir = mkdtempSync(join(tmpdir(), 'indexing-smoke-'));
  requestedUrls = [];
  for (const [variable, scope] of Object.entries(tokenVariables)) {
    savedEnv[variable] = process.env[variable];
    process.env[variable] = fixtureToken(scope);
  }
  savedEnv.NEXT_PUBLIC_BASE_URL = process.env.NEXT_PUBLIC_BASE_URL;
  process.env.NEXT_PUBLIC_BASE_URL = 'http://127.0.0.1:3000';
});

afterEach(() => {
  jest.restoreAllMocks();
  globalThis.fetch = originalFetch;
  rmSync(fixtureDir, { recursive: true, force: true });
  for (const [variable, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[variable];
    else process.env[variable] = value;
  }
});

describe('managed-indexing smoke fixture', () => {
  test('each run targets a fresh project and branch', () => {
    const first = fixtureTargets('fixture-project');
    const second = fixtureTargets('fixture-project');

    expect(first.projectId).toMatch(/^fixture-project-smoke-/);
    expect(second.projectId).not.toBe(first.projectId);
    expect(second.gitBranch).not.toBe(first.gitBranch);
  });

  test('an empty fixture is refused instead of indexing nothing', () => {
    expect(() => requireTypeScriptFiles(fixtureDir)).toThrow('No TypeScript files');
  });

  test('an empty fixture stops the run before any index read, write or delete', async () => {
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return jsonResponse(200, { enabled: true });
    });

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'No TypeScript files'
    );

    expect(requestedUrls.some(url => url.includes('/manifest'))).toBe(false);
    expect(requestedUrls.some(url => url.includes('/upsert-by-file'))).toBe(false);
    expect(requestedUrls.some(url => url.includes('/delete'))).toBe(false);
  });

  test('a refused manifest step fails the run and deletes nothing', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const a = 1;\n');
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/manifest')) return jsonResponse(403, { error: 'org_mismatch' });
      return jsonResponse(200, { enabled: true });
    });

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'org_mismatch'
    );

    expect(requestedUrls.some(url => url.includes('/upsert-by-file'))).toBe(false);
    expect(requestedUrls.some(url => url.includes('/delete'))).toBe(false);
  });
});
