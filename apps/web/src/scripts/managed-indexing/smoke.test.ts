import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { streamIndexedChunks } from '../../lib/managed-index-chunking';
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
  jest.spyOn(console, 'error').mockImplementation(() => {});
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

type MockIndex = {
  branch: string;
  manifestFiles: Record<string, string>;
  uploadedPaths: string[];
  searchBodies: Array<{ query?: string; preferBranch?: string; fallbackBranch?: string }>;
  deleteFilePaths: string[][];
};

/** A loopback stand-in for the five operations, its manifest keyed by content hash. */
function mockIndexServer(
  search: (index: MockIndex) => Response,
  onUpload?: () => void,
  manifestResponse?: (url: URL) => Response
): MockIndex {
  const index: MockIndex = {
    branch: '',
    manifestFiles: {},
    uploadedPaths: [],
    searchBodies: [],
    deleteFilePaths: [],
  };
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requestedUrls.push(url.toString());
    if (url.pathname.endsWith('/enabled')) return jsonResponse(200, { enabled: true });
    if (url.pathname.endsWith('/manifest')) {
      if (manifestResponse) return manifestResponse(url);
      return jsonResponse(200, {
        organizationId,
        projectId: url.searchParams.get('projectId'),
        gitBranch: url.searchParams.get('gitBranch'),
        files: { ...index.manifestFiles },
        totalFiles: Object.keys(index.manifestFiles).length,
        lastUpdated: new Date(0).toISOString(),
        totalLines: 0,
        totalAILines: 0,
        percentageOfAILines: 0,
      });
    }
    if (url.pathname.endsWith('/upsert-by-file')) {
      if (!(init?.body instanceof FormData)) return jsonResponse(400, { error: 'form data' });
      const fileHash = init.body.get('fileHash');
      const filePath = init.body.get('filePath');
      const gitBranch = init.body.get('gitBranch');
      if (
        typeof fileHash !== 'string' ||
        typeof filePath !== 'string' ||
        typeof gitBranch !== 'string'
      ) {
        return jsonResponse(400, { error: 'missing fields' });
      }
      index.branch = gitBranch;
      // Hash-keyed like the real manifest: byte-identical files collapse to one entry.
      index.manifestFiles[fileHash] = filePath;
      index.uploadedPaths.push(filePath);
      onUpload?.();
      // Counted through the server's shared indexed-chunk path, so a file it would skip
      // reports zero.
      const uploadedFile = init.body.get('file');
      let chunksProcessed = 0;
      if (uploadedFile instanceof File) {
        for await (const indexedChunk of streamIndexedChunks(uploadedFile.stream(), {
          filePath,
          organizationId,
          projectId: 'fixture',
          gitBranch,
          isBaseBranch: true,
        })) {
          void indexedChunk;
          chunksProcessed++;
        }
      }
      return jsonResponse(200, { success: true, chunksProcessed });
    }
    if (url.pathname.endsWith('/search')) {
      index.searchBodies.push(
        z
          .object({
            query: z.string().optional(),
            preferBranch: z.string().optional(),
            fallbackBranch: z.string().optional(),
          })
          .parse(JSON.parse(String(init?.body)))
      );
      return search(index);
    }
    if (url.pathname.endsWith('/delete')) {
      const body = z
        .object({ filePaths: z.array(z.string()).optional() })
        .parse(JSON.parse(String(init?.body)));
      index.deleteFilePaths.push(body.filePaths ?? []);
      return jsonResponse(200, { success: true, deletedFiles: body.filePaths?.length ?? 0 });
    }
    return jsonResponse(404, { error: 'unexpected route' });
  });
  return index;
}

/** A search answer matching every indexed fixture file on the branch it was uploaded to. */
function knownMatch(index: MockIndex): Response {
  return jsonResponse(
    200,
    index.uploadedPaths.map(filePath => ({
      filePath,
      startLine: 1,
      endLine: 1,
      score: 0.9,
      gitBranch: index.branch,
    }))
  );
}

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

  test('a manifest with a null organizationId is rejected before upload or deletion', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(knownMatch, undefined, url =>
      jsonResponse(200, {
        organizationId: null,
        projectId: url.searchParams.get('projectId'),
        gitBranch: url.searchParams.get('gitBranch'),
        files: {},
        totalFiles: 0,
        lastUpdated: new Date(0).toISOString(),
        totalLines: 0,
        totalAILines: 0,
        percentageOfAILines: 0,
      })
    );

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'Manifest returned an unexpected body'
    );

    expect(index.uploadedPaths).toHaveLength(0);
    expect(index.deleteFilePaths).toHaveLength(0);
  });

  test('a manifest with a non-UUID organizationId is rejected before upload or deletion', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(knownMatch, undefined, url =>
      jsonResponse(200, {
        organizationId: 'not-a-uuid',
        projectId: url.searchParams.get('projectId'),
        gitBranch: url.searchParams.get('gitBranch'),
        files: {},
        totalFiles: 0,
        lastUpdated: new Date(0).toISOString(),
        totalLines: 0,
        totalAILines: 0,
        percentageOfAILines: 0,
      })
    );

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'Manifest returned an unexpected body'
    );
    expect(index.uploadedPaths).toHaveLength(0);
    expect(index.deleteFilePaths).toHaveLength(0);
  });

  test('a manifest missing line-count fields is rejected before upload or deletion', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(knownMatch, undefined, url =>
      jsonResponse(200, {
        organizationId,
        projectId: url.searchParams.get('projectId'),
        gitBranch: url.searchParams.get('gitBranch'),
        files: {},
        totalFiles: 0,
        lastUpdated: new Date(0).toISOString(),
      })
    );

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'Manifest returned an unexpected body'
    );
    expect(index.uploadedPaths).toHaveLength(0);
    expect(index.deleteFilePaths).toHaveLength(0);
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
  test('identical files pass the manifest, search the run branch, and are all cleaned up', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    writeFileSync(join(fixtureDir, 'b.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(knownMatch);

    await run(organizationId, 'fixture-project', fixtureDir);

    expect(Object.keys(index.manifestFiles)).toHaveLength(1);
    expect(index.branch).toMatch(/^smoke\//);
    expect(index.searchBodies.length).toBeGreaterThan(0);
    // The first search is the required probe, built from an uploaded chunk's own words.
    expect(index.searchBodies[0]?.query).toContain('computeFixtureValue');
    for (const body of index.searchBodies) {
      expect(body.preferBranch).toBe(index.branch);
      expect(body.fallbackBranch).toBe(index.branch);
    }
    expect(index.deleteFilePaths).toHaveLength(1);
    const deleted = index.deleteFilePaths[0] ?? [];
    expect(deleted).toHaveLength(2);
    expect(deleted.some(filePath => filePath.endsWith('a.ts'))).toBe(true);
    expect(deleted.some(filePath => filePath.endsWith('b.ts'))).toBe(true);
  });

  test('a search refusal still cleans up the uploads and fails the run', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(() => jsonResponse(500, { error: 'search down' }));

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow('search down');

    expect(index.deleteFilePaths).toHaveLength(1);
    expect((index.deleteFilePaths[0] ?? []).some(filePath => filePath.endsWith('a.ts'))).toBe(true);
  });

  test('a probe that never matches its uploaded file fails the run after cleanup', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(() => jsonResponse(200, []));

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'fixture probe search found no match'
    );

    expect(index.deleteFilePaths).toHaveLength(1);
  });
  test('a fixture with no searchable words fails the run after cleanup', async () => {
    writeFileSync(join(fixtureDir, 'a.ts'), 'x = 1;\n');
    const index = mockIndexServer(knownMatch);

    await expect(run(organizationId, 'fixture-project', fixtureDir)).rejects.toThrow(
      'could supply a search probe'
    );

    expect(index.deleteFilePaths).toHaveLength(1);
  });

  test('the manifest is checked against the bytes sent, not a later read of the file', async () => {
    const fixtureFile = join(fixtureDir, 'a.ts');
    writeFileSync(fixtureFile, 'export const fixtureValue = computeFixtureValue();\n');
    const index = mockIndexServer(knownMatch, () => {
      writeFileSync(fixtureFile, 'export const changedValue = somethingElseEntirely();\n');
    });

    await run(organizationId, 'fixture-project', fixtureDir);

    expect(index.deleteFilePaths).toHaveLength(1);
  });
  test('a file the server skips for an over-long line never supplies the probe', async () => {
    writeFileSync(
      join(fixtureDir, 'generated.ts'),
      `export const generatedWords = '${'generatedWord '.repeat(800)}';\n`
    );
    writeFileSync(
      join(fixtureDir, 'real.ts'),
      'export const fixtureValue = computeFixtureValue();\n'
    );
    const index = mockIndexServer(knownMatch);

    await run(organizationId, 'fixture-project', fixtureDir);

    expect(index.searchBodies[0]?.query).toContain('computeFixtureValue');
    expect(index.searchBodies[0]?.query).not.toContain('generatedWord');
    expect(index.deleteFilePaths).toHaveLength(1);
    expect(index.deleteFilePaths[0]).toHaveLength(2);
  });
  test('a BOM-prefixed line at the server size limit supplies the probe', async () => {
    const line = 'export const bomFixtureValue = computeBomValue();'.padEnd(8191, ' ');
    writeFileSync(join(fixtureDir, 'bom.ts'), `\uFEFF${line}\n`);
    const index = mockIndexServer(knownMatch);

    await run(organizationId, 'fixture-project', fixtureDir);

    expect(index.searchBodies[0]?.query).toContain('computeBomValue');
    expect(index.deleteFilePaths).toHaveLength(1);
  });
});
