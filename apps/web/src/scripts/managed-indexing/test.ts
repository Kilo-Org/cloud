import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';
import { createHash, randomBytes } from 'crypto';
import { homedir } from 'os';
import pLimit from 'p-limit';
import { decodeJwt } from 'jose';
import { KILO_API_INDEXING_SCOPES, UtsAccessTokenClaimsSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { streamChunks } from '../../lib/managed-index-chunking';

type ManifestResponse = {
  organizationId: string | null;
  projectId: string;
  gitBranch: string;
  files: Record<string, string>; // Map of fileHash to filePath
  totalFiles: number;
  lastUpdated: string;
};

const SearchResultSchema = z.object({
  filePath: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  score: z.number(),
  gitBranch: z.string(),
});

type SearchResult = z.infer<typeof SearchResultSchema>;

type UploadResult =
  | { success: true; chunksProcessed?: number; fileHash: string; probe: string | null }
  | { success: false; error: string };

/**
 * A search probe built from an actual chunk's own words, chunked with the server's own
 * `streamChunks`, so the required search hit proves the fixture's code is findable rather
 * than depending on sample queries. Null when no chunk the server would index — lines over
 * its size limit are skipped there, so they are skipped here too — carries enough text.
 */
export async function fixtureProbe(content: string): Promise<string | null> {
  const stream = new ReadableStream<string>({
    start(controller) {
      controller.enqueue(content);
      controller.close();
    },
  });
  for await (const chunk of streamChunks(stream, {
    filePath: 'probe',
    organizationId: 'probe',
    projectId: 'probe',
    gitBranch: 'probe',
    isBaseBranch: true,
  })) {
    if (chunk.codeChunk.length === 0) continue;
    const words = chunk.codeChunk.match(/[A-Za-z][A-Za-z0-9_]{2,}/g) ?? [];
    if (words.length >= 4) return words.slice(0, 12).join(' ');
  }
  return null;
}

type AuthConfig = {
  tokens: { enabled: string; manifest: string; search: string; upsert: string; delete: string };
  baseUrl: string;
  organizationId: string | null;
};

const DEFAULT_SEARCHES = [
  { name: 'Organization Role Changes', query: 'organization change role permissions member' },
  { name: 'Token Usage Tracking', query: 'tracking spend on token usage billing' },
  { name: 'Credit Transactions', query: 'credit transactions payment stripe' },
  { name: 'Code Indexing', query: 'code indexing embeddings vector search' },
  { name: 'Authentication', query: 'authentication login sign in token' },
  { name: 'Self-search', query: 'script to test qdrant' },
];

function isLocalOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username &&
    !url.password &&
    (value === url.origin || value === `${url.origin}/`)
  );
}

function fixtureToken(variable: string, scope: string, organizationId: string | null) {
  const token = process.env[variable];
  if (!token) throw new Error(`Missing fixture credential ${variable}`);
  const claims = (() => {
    try {
      return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
    } catch {
      return undefined;
    }
  })();
  if (
    !claims ||
    !isLocalOrigin(claims.iss) ||
    claims.aud !== 'kilo-api' ||
    claims.client_id !== 'kilo-web' ||
    claims.scope !== scope ||
    claims.act !== undefined ||
    !claims.sid ||
    claims.exp <= Math.floor(Date.now() / 1000) ||
    (claims.org ?? null) !== organizationId
  ) {
    throw new Error(`Wrong fixture credential ${variable}`);
  }
  return { token, subject: claims.sub };
}

function getAuthConfig(target: string): AuthConfig {
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://127.0.0.1:3000';
  if (!isLocalOrigin(baseUrl))
    throw new Error('Managed indexing smoke requires a local Web origin');
  const organizationId = target === 'personal' ? null : z.uuid().parse(target).toLowerCase();
  const enabled = fixtureToken(
    'INDEXING_FIXTURE_ENABLED_TOKEN',
    KILO_API_INDEXING_SCOPES.enabled,
    organizationId
  );
  const manifest = fixtureToken(
    'INDEXING_FIXTURE_MANIFEST_TOKEN',
    KILO_API_INDEXING_SCOPES.manifest,
    organizationId
  );
  const search = fixtureToken(
    'INDEXING_FIXTURE_SEARCH_TOKEN',
    KILO_API_INDEXING_SCOPES.search,
    organizationId
  );
  const upsert = fixtureToken(
    'INDEXING_FIXTURE_UPSERT_TOKEN',
    KILO_API_INDEXING_SCOPES.upsert,
    organizationId
  );
  const deletion = fixtureToken(
    'INDEXING_FIXTURE_DELETE_TOKEN',
    KILO_API_INDEXING_SCOPES.delete,
    organizationId
  );
  const subject = enabled.subject;
  if (
    manifest.subject !== subject ||
    search.subject !== subject ||
    upsert.subject !== subject ||
    deletion.subject !== subject
  ) {
    throw new Error('Managed indexing fixture credentials must name one account');
  }
  return {
    baseUrl: new URL(baseUrl).origin,
    organizationId,
    tokens: {
      enabled: enabled.token,
      manifest: manifest.token,
      search: search.token,
      upsert: upsert.token,
      delete: deletion.token,
    },
  };
}

/** A fresh project and branch per run, so one run never sees or deletes another run's index. */
export function fixtureTargets(projectId: string): { projectId: string; gitBranch: string } {
  const runId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  return { projectId: `${projectId}-smoke-${runId}`, gitBranch: `smoke/${runId}` };
}

/** The fixture's TypeScript files; refuses an empty fixture before any index write happens. */
export function requireTypeScriptFiles(dir: string): string[] {
  const files = findTypeScriptFiles(dir);
  if (files.length === 0) {
    throw new Error(`No TypeScript files under ${dir}; refusing to write to an empty fixture`);
  }
  return files;
}

/**
 * Uploaded paths the manifest does not cover, one per distinct content hash. The manifest is
 * keyed by hash, so byte-identical uploads share one entry — under either of their paths —
 * and a healthy index then covers every distinct hash exactly once.
 */
export function manifestMissingUploads(
  manifest: { files: Record<string, string> },
  uploads: ReadonlyArray<{ fileHash: string; filePath: string }>
): string[] {
  const pathsByHash = new Map<string, string[]>();
  for (const { fileHash, filePath } of uploads) {
    pathsByHash.set(fileHash, [...(pathsByHash.get(fileHash) ?? []), filePath]);
  }
  const missing: string[] = [];
  for (const [fileHash, filePaths] of pathsByHash) {
    const indexedPath = manifest.files[fileHash];
    if (indexedPath === undefined || !filePaths.includes(indexedPath)) {
      missing.push(...filePaths.slice(0, 1));
    }
  }
  return missing;
}

function findTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (!['node_modules', '.git', '.next', 'dist', 'build', '.turbo'].includes(entry.name)) {
        files.push(...findTypeScriptFiles(fullPath));
      }
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      files.push(fullPath);
    }
  }

  return files;
}

function computeFileHash(filePath: string): string {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

async function uploadFile(
  filePath: string,
  organizationId: string | null,
  projectId: string,
  gitBranch: string,
  baseUrl: string,
  authToken: string
): Promise<UploadResult> {
  // Hash the exact bytes being sent, once. The manifest check and the search probe below
  // carry only what this upload sent, so a file changing on disk mid-run cannot skew either.
  const fileContent = readFileSync(filePath);
  const fileHash = createHash('sha256').update(fileContent).digest('hex');
  const workspaceRoot = process.cwd();
  const relativeFilePath = relative(workspaceRoot, filePath);

  const formData = new FormData();
  const blob = new Blob([fileContent], { type: 'text/plain' });
  const file = new File([blob], relativeFilePath, { type: 'text/plain' });

  formData.append('file', file);
  if (organizationId) {
    formData.append('organizationId', organizationId);
  }
  formData.append('projectId', projectId);
  formData.append('filePath', relativeFilePath);
  formData.append('fileHash', fileHash);
  formData.append('gitBranch', gitBranch);
  formData.append('isBaseBranch', 'true');

  try {
    const url = new URL('/api/code-indexing/upsert-by-file', baseUrl);
    if (organizationId) url.searchParams.set('organizationId', organizationId);
    const response = await fetch(url, {
      redirect: 'error',
      method: 'PUT',
      body: formData,
      headers: {
        Authorization: `Bearer ${authToken}`,
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
      return {
        success: false,
        error: errorData.error || errorData.message || `HTTP ${response.status}`,
      };
    }

    const data = await response.json();
    return {
      success: true,
      chunksProcessed: data.chunksProcessed,
      fileHash,
      probe: await fixtureProbe(fileContent.toString('utf8')),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

async function fetchEnabled(auth: AuthConfig): Promise<void> {
  const url = new URL('/api/code-indexing/enabled', auth.baseUrl);
  if (auth.organizationId) url.searchParams.set('organizationId', auth.organizationId);
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${auth.tokens.enabled}` },
  });
  const body: unknown = await response.json().catch(() => null);
  const enabled =
    typeof body === 'object' && body !== null && 'enabled' in body ? body.enabled : undefined;
  if (!response.ok || enabled !== true) {
    throw new Error(`Managed indexing is not enabled for this index: HTTP ${response.status}`);
  }
  console.log('✅ Enabled probe accepted');
}

async function deleteFiles(
  auth: AuthConfig,
  projectId: string,
  gitBranch: string,
  filePaths: string[]
): Promise<void> {
  const response = await fetch(`${auth.baseUrl}/api/code-indexing/delete`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${auth.tokens.delete}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...(auth.organizationId && { organizationId: auth.organizationId }),
      projectId,
      gitBranch,
      filePaths,
    }),
  });
  const body: unknown = await response.json().catch(() => null);
  const succeeded =
    typeof body === 'object' && body !== null && 'success' in body ? body.success : undefined;
  if (!response.ok || succeeded !== true) {
    throw new Error(`Delete refused: HTTP ${response.status}`);
  }
  const deletedFiles =
    typeof body === 'object' && body !== null && 'deletedFiles' in body ? body.deletedFiles : 0;
  if (deletedFiles !== filePaths.length) {
    throw new Error(
      `Delete removed ${typeof deletedFiles === 'number' ? deletedFiles : 0} of ${filePaths.length} uploaded files`
    );
  }
  console.log(`✅ Delete accepted: ${deletedFiles} files`);
}

async function fetchManifest(
  organizationId: string | null,
  projectId: string,
  gitBranch: string,
  baseUrl: string,
  authToken: string
): Promise<ManifestResponse> {
  const url = new URL(`${baseUrl}/api/code-indexing/manifest`);
  if (organizationId) url.searchParams.set('organizationId', organizationId);
  url.searchParams.set('projectId', projectId);
  url.searchParams.set('gitBranch', gitBranch);

  const response = await fetch(url.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${authToken}`,
    },
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(errorData.error || errorData.message || `HTTP ${response.status}`);
  }

  const parsed = z
    .object({
      organizationId: z.string().nullable(),
      projectId: z.string(),
      gitBranch: z.string(),
      files: z.record(z.string(), z.string()),
      totalFiles: z.number(),
      lastUpdated: z.string(),
    })
    .safeParse(await response.json());
  if (!parsed.success) throw new Error('Manifest returned an unexpected body');
  return parsed.data;
}

async function performSearch(
  query: string,
  organizationId: string | null,
  projectId: string,
  gitBranch: string,
  baseUrl: string,
  authToken: string
): Promise<SearchResult[]> {
  const response = await fetch(`${baseUrl}/api/code-indexing/search`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    // This run's branch is both the preferred and the fallback branch, so the search can
    // only see files this run uploaded to it, never an older index on another branch.
    body: JSON.stringify({
      ...(organizationId && { organizationId }),
      projectId,
      query,
      preferBranch: gitBranch,
      fallbackBranch: gitBranch,
    }),
  });

  if (!response.ok) {
    let errorMessage = `HTTP ${response.status} ${response.statusText}`;
    try {
      const errorData = await response.json();
      errorMessage = errorData.error || errorData.message || JSON.stringify(errorData);
    } catch {
      // If response is not JSON, try to get text
      try {
        const errorText = await response.text();
        if (errorText) {
          errorMessage = errorText;
        }
      } catch {
        // Keep the HTTP status message
      }
    }
    throw new Error(errorMessage);
  }

  const parsed = z.array(SearchResultSchema).safeParse(await response.json());
  if (!parsed.success) throw new Error('Search returned an unexpected body');
  return parsed.data;
}

function displaySearchResults(searchName: string, query: string, results: SearchResult[]): void {
  console.log(`\n📝 ${searchName} (${results.length} results)`);
  console.log(`   Query: "${query}"`);

  if (results.length === 0) {
    console.log('   No results found');
    return;
  }

  results.forEach((result, index) => {
    console.log(
      `   ${index + 1}. ${result.filePath}:${result.startLine}-${result.endLine} | score: ${result.score.toFixed(3)} | ${result.gitBranch}`
    );
  });
}

async function indexFiles(
  auth: AuthConfig,
  projectId: string,
  gitBranch: string,
  folderPath: string
): Promise<{ uploadedPaths: string[]; probe: { query: string; filePaths: string[] } | null }> {
  const { organizationId, baseUrl, tokens } = auth;
  console.log('🚀 Starting code indexing...');
  console.log(`   Organization ID: ${organizationId}`);
  console.log(`   Project ID: ${projectId}`);
  console.log(`   Git Branch: ${gitBranch}`);
  console.log(`   Base URL: ${baseUrl}`);
  console.log('');

  let srcDir: string;
  if (folderPath.startsWith('~/')) {
    srcDir = join(homedir(), folderPath.slice(2));
  } else if (folderPath.startsWith('/')) {
    srcDir = folderPath;
  } else {
    srcDir = resolve(process.cwd(), folderPath);
  }
  console.log(`📂 Scanning for TypeScript files in: ${srcDir}`);

  // Refuse an empty fixture before any index read or write: its uploads would be zero and a
  // later delete with no paths erases the whole project branch.
  const allFiles = requireTypeScriptFiles(srcDir);
  console.log(`   Found ${allFiles.length} TypeScript files`);
  console.log('');

  console.log('📋 Fetching existing manifest...');
  const existingManifest = await fetchManifest(
    organizationId,
    projectId,
    gitBranch,
    baseUrl,
    tokens.manifest
  );
  console.log(`   Found ${Object.keys(existingManifest.files).length} files in existing manifest`);
  console.log('');

  // Create a map of file paths to their file hash signatures
  // Note: manifest is fileHash -> filePath, but we need filePath -> fileHash
  // If a file appears multiple times with different hashes, we keep the most recent (last one)
  const manifestMap = new Map<string, string>();
  for (const [fileHash, filePath] of Object.entries(existingManifest.files)) {
    manifestMap.set(filePath, fileHash);
  }

  console.log('🔍 Checking which files need indexing...');
  const filesToUpload = allFiles.filter(file => {
    const relPath = relative(process.cwd(), file);
    const manifestHash = manifestMap.get(relPath);

    // one in 100 files should randomly be re-uploaded to test the file deletion path
    if (Math.random() < 0.01) {
      console.log(`   ⚠️  Randomly re-uploading ${relPath} for testing`);
      return true;
    }

    if (!manifestHash) {
      return true;
    }

    const currentHash = computeFileHash(file);
    if (currentHash !== manifestHash) {
      return true;
    }

    return false;
  });

  const skippedCount = allFiles.length - filesToUpload.length;
  console.log(`   📦 ${filesToUpload.length} files need indexing`);
  console.log(`   ⏭️  ${skippedCount} files already indexed (skipped)`);
  console.log('');

  // Every uploaded path stays recorded for cleanup; the manifest is later checked per hash.
  const uploaded: Array<{ fileHash: string; filePath: string }> = [];
  if (filesToUpload.length === 0) {
    console.log('✅ All files are already indexed!');
    console.log('');
    return { uploadedPaths: [], probe: null };
  }

  console.log('📤 Indexing files (up to 10 concurrent requests)...');
  let totalChunks = 0;
  let completedCount = 0;

  const limit = pLimit(10);

  const uploadPromises = filesToUpload.map(file => {
    return limit(async () => {
      const relPath = relative(process.cwd(), file);
      const fileSize = statSync(file).size;

      process.stdout.write(
        `   [${completedCount + 1}/${filesToUpload.length}] ${relPath} (${fileSize} bytes)... `
      );

      const result = await uploadFile(
        file,
        organizationId,
        projectId,
        gitBranch,
        baseUrl,
        tokens.upsert
      );

      completedCount++;

      if (result.success) {
        totalChunks += result.chunksProcessed || 0;
        console.log(`✅ ${result.chunksProcessed} chunks`);
      } else {
        console.log(`❌ ${result.error}`);
      }

      return { relPath, result };
    });
  });

  const uploads = await Promise.all(uploadPromises);
  const failed = uploads.filter(upload => !upload.result.success);
  let probeSource: { query: string; fileHash: string } | null = null;
  for (const { relPath, result } of uploads) {
    if (!result.success) continue;
    // The hash of the bytes this upload sent; nothing here reads the file again.
    uploaded.push({ fileHash: result.fileHash, filePath: relPath });
    // Only an upload the server actually chunked can be found again by its probe.
    if (probeSource === null && result.probe !== null && (result.chunksProcessed ?? 0) > 0) {
      probeSource = { query: result.probe, fileHash: result.fileHash };
    }
  }
  // Any identical copy of the probe chunk is a hit for it, so the probe carries every
  // uploaded path sharing its hash.
  const probe =
    probeSource === null
      ? null
      : {
          query: probeSource.query,
          filePaths: uploaded
            .filter(({ fileHash }) => fileHash === probeSource.fileHash)
            .map(({ filePath }) => filePath),
        };

  console.log('');
  console.log(`📊 Indexing complete:`);
  console.log(`   ✅ Success: ${uploaded.length} files`);
  console.log(`   ⏭️  Skipped: ${skippedCount} files`);
  console.log(`   📦 Total chunks: ${totalChunks}`);
  console.log('');

  if (failed.length > 0) {
    throw new Error(
      `Indexing failed for ${failed.length} file(s): ${failed
        .map(({ relPath, result }) => `${relPath} (${result.success ? 'unknown' : result.error})`)
        .join(', ')}`
    );
  }

  console.log('📋 Fetching final manifest...');
  const startTime = Date.now();
  const manifest = await fetchManifest(
    organizationId,
    projectId,
    gitBranch,
    baseUrl,
    tokens.manifest
  );

  const missing = manifestMissingUploads(manifest, uploaded);
  if (missing.length > 0) {
    throw new Error(
      `Manifest is missing ${missing.length} uploaded file(s): ${missing.join(', ')}`
    );
  }

  console.log(`   Distinct files: ${Object.keys(manifest.files).length}`);
  console.log(`   Fetch time: ${Date.now() - startTime}ms`);
  console.log('');
  return { uploadedPaths: uploaded.map(({ filePath }) => filePath), probe };
}

async function runSearches(
  organizationId: string | null,
  projectId: string,
  gitBranch: string,
  probe: { query: string; filePaths: string[] } | null,
  baseUrl: string,
  authToken: string
): Promise<void> {
  console.log('\n🔍 Starting code search...');
  console.log(`   Organization ID: ${organizationId}`);
  console.log(`   Project ID: ${projectId}`);
  console.log(`   Git Branch: ${gitBranch}`);
  console.log(`   Base URL: ${baseUrl}`);

  const searchTimings: Array<{ query: string; name: string; timeMs: number }> = [];
  const failures: string[] = [];
  let matchedProbeFile = false;

  // The required hit: a probe built from an uploaded chunk must find that chunk's file on
  // this run's branch. The sample queries below stay on show but carry no hit requirement.
  if (probe === null) {
    failures.push('no uploaded fixture file could supply a search probe');
  } else {
    try {
      const results = await performSearch(
        probe.query,
        organizationId,
        projectId,
        gitBranch,
        baseUrl,
        authToken
      );
      displaySearchResults('Fixture probe', probe.query, results);
      matchedProbeFile = results.some(
        result => result.gitBranch === gitBranch && probe.filePaths.includes(result.filePath)
      );
    } catch (error) {
      failures.push(`Fixture probe: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const search of DEFAULT_SEARCHES) {
    try {
      const startTime = Date.now();
      const results = await performSearch(
        search.query,
        organizationId,
        projectId,
        gitBranch,
        baseUrl,
        authToken
      );
      const elapsedTime = Date.now() - startTime;

      searchTimings.push({ query: search.query, name: search.name, timeMs: elapsedTime });

      displaySearchResults(search.name, search.query, results);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${search.name}: ${message}`);
      console.log(`\n❌ ${search.name}`);
      console.log(`   Error: ${message}`);
    }
  }

  console.log('\n⏱️  Search Timing Summary:');
  console.log('   ─────────────────────────────────────────────────────────────────');
  for (const timing of searchTimings) {
    console.log(`   ${timing.name}`);
    console.log(`   Query: "${timing.query}"`);
    console.log(`   Time: ${timing.timeMs}ms`);
    console.log('   ─────────────────────────────────────────────────────────────────');
  }

  if (!matchedProbeFile) {
    failures.push('the fixture probe search found no match for its file on the run branch');
  }

  if (failures.length > 0) {
    throw new Error(`Search failed for ${failures.length} query(ies): ${failures.join('; ')}`);
  }

  console.log('\n✨ Search complete!');
}

export async function run(
  orgId: string,
  projectId: string = 'test-project',
  folderPath: string = './src'
): Promise<void> {
  const auth = getAuthConfig(orgId);

  // A fresh project and branch per run: the fixture never reads or deletes another run's index.
  const targets = fixtureTargets(projectId);
  console.log(`Fixture project: ${targets.projectId}`);
  console.log(`Fixture branch: ${targets.gitBranch}`);

  // Every operation, with its own exact scope: enabled, then the index work, then delete.
  await fetchEnabled(auth);

  // A manifest refusal inside indexFiles throws before this point, with no cleanup: a later
  // run's fresh project and branch never touch whatever that refused run left behind.
  const { uploadedPaths, probe } = await indexFiles(
    auth,
    targets.projectId,
    targets.gitBranch,
    folderPath
  );

  // Clean up only what this run uploaded; an empty list would delete the whole branch.
  if (uploadedPaths.length === 0) {
    throw new Error('No file was uploaded this run; refusing to delete anything');
  }

  // Once the final manifest has passed, the uploads are this run's to remove even when a
  // search fails; the search failure is rethrown after cleanup, so the run still fails.
  let searchFailure: unknown;
  try {
    await runSearches(
      auth.organizationId,
      targets.projectId,
      targets.gitBranch,
      probe,
      auth.baseUrl,
      auth.tokens.search
    );
  } catch (error) {
    searchFailure = error;
    console.error('❌ Search failed; cleaning up this run’s uploads before failing the run');
  }
  await deleteFiles(auth, targets.projectId, targets.gitBranch, uploadedPaths);
  if (searchFailure !== undefined) throw searchFailure;

  console.log('\n✨ Test complete!');
}
