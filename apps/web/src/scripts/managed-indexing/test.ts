import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';
import { createHash } from 'crypto';
import { homedir } from 'os';
import pLimit from 'p-limit';
import { decodeJwt } from 'jose';
import { KILO_API_INDEXING_SCOPES, UtsAccessTokenClaimsSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

type ManifestResponse = {
  organizationId: string | null;
  projectId: string;
  gitBranch: string;
  files: Record<string, string>; // Map of fileHash to filePath
  totalFiles: number;
  lastUpdated: string;
};

type SearchResult = {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  score: number;
  gitBranch: string;
  fromPreferredBranch: boolean;
};

type UploadResult = {
  success: boolean;
  chunksProcessed?: number;
  error?: string;
};

type AuthConfig = {
  tokens: { enabled: string; manifest: string; search: string; upsert: string; delete: string };
  baseUrl: string;
  organizationId: string | null;
};

const DEFAULT_GIT_BRANCH = 'main';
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
  const fileContent = readFileSync(filePath);
  const fileHash = computeFileHash(filePath);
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
    return { success: true, chunksProcessed: data.chunksProcessed };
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
  console.log(`✅ Delete accepted: ${typeof deletedFiles === 'number' ? deletedFiles : 0} files`);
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
    // If manifest doesn't exist yet (404), return empty manifest
    if (response.status === 404 || response.status === 400) {
      return {
        organizationId,
        projectId,
        gitBranch,
        files: {},
        totalFiles: 0,
        lastUpdated: new Date().toISOString(),
      };
    }
    const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(errorData.error || errorData.message || `HTTP ${response.status}`);
  }

  return response.json() as Promise<ManifestResponse>;
}

async function performSearch(
  query: string,
  organizationId: string | null,
  projectId: string,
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
    body: JSON.stringify({
      ...(organizationId && { organizationId }),
      projectId,
      query,
      fallbackBranch: DEFAULT_GIT_BRANCH,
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

  return response.json() as Promise<SearchResult[]>;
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
): Promise<string[]> {
  const { organizationId, baseUrl, tokens } = auth;
  console.log('🚀 Starting code indexing...');
  console.log(`   Organization ID: ${organizationId}`);
  console.log(`   Project ID: ${projectId}`);
  console.log(`   Git Branch: ${gitBranch}`);
  console.log(`   Base URL: ${baseUrl}`);
  console.log('');

  console.log('📋 Fetching existing manifest...');
  let existingManifest: ManifestResponse;
  try {
    existingManifest = await fetchManifest(
      organizationId,
      projectId,
      gitBranch,
      baseUrl,
      tokens.manifest
    );
    console.log(
      `   Found ${Object.keys(existingManifest.files).length} files in existing manifest`
    );
  } catch (error) {
    console.error(
      '   ⚠️  Could not fetch manifest:',
      error instanceof Error ? error.message : error
    );
    console.log('   Proceeding to index all files...');
    existingManifest = {
      organizationId,
      projectId,
      gitBranch,
      files: {},
      totalFiles: 0,
      lastUpdated: new Date().toISOString(),
    };
  }
  console.log('');

  // Create a map of file paths to their file hash signatures
  // Note: manifest is fileHash -> filePath, but we need filePath -> fileHash
  // If a file appears multiple times with different hashes, we keep the most recent (last one)
  const manifestMap = new Map<string, string>();
  for (const [fileHash, filePath] of Object.entries(existingManifest.files)) {
    manifestMap.set(filePath, fileHash);
  }

  let srcDir: string;
  if (folderPath.startsWith('~/')) {
    srcDir = join(homedir(), folderPath.slice(2));
  } else if (folderPath.startsWith('/')) {
    srcDir = folderPath;
  } else {
    srcDir = resolve(process.cwd(), folderPath);
  }
  console.log(`📂 Scanning for TypeScript files in: ${srcDir}`);

  const allFiles = findTypeScriptFiles(srcDir);
  console.log(`   Found ${allFiles.length} TypeScript files`);
  console.log('');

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

  const indexedPaths = allFiles.map(file => relative(process.cwd(), file));
  if (filesToUpload.length === 0) {
    console.log('✅ All files are already indexed!');
    console.log('');
    return indexedPaths;
  }

  console.log('📤 Indexing files (up to 10 concurrent requests)...');
  let successCount = 0;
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
        successCount++;
        totalChunks += result.chunksProcessed || 0;
        console.log(`✅ ${result.chunksProcessed} chunks`);
      } else {
        console.log(`❌ ${result.error}`);
        console.error('');
        console.error(`❌ Failed to index file: ${relPath}`);
        console.error(`   Error: ${result.error}`);
        console.error('');
        console.error('Exiting early due to upload failure.');
        process.exit(1);
      }

      return result;
    });
  });

  await Promise.all(uploadPromises);

  console.log('');
  console.log(`📊 Indexing complete:`);
  console.log(`   ✅ Success: ${successCount} files`);
  console.log(`   ⏭️  Skipped: ${skippedCount} files`);
  console.log(`   📦 Total chunks: ${totalChunks}`);
  console.log('');

  console.log('📋 Fetching final manifest...');
  try {
    const startTime = Date.now();
    const manifest = await fetchManifest(
      organizationId,
      projectId,
      gitBranch,
      baseUrl,
      tokens.manifest
    );
    const elapsedTime = Date.now() - startTime;

    const distinctFilesCount = Object.keys(manifest.files).length;
    console.log('');
    console.log(`📊 Final Manifest:`);
    console.log(`   Distinct files: ${distinctFilesCount}`);
    console.log(`   Fetch time: ${elapsedTime}ms`);
    console.log('');
  } catch (error) {
    console.error('');
    console.error('❌ Error fetching manifest:', error instanceof Error ? error.message : error);
  }
  return indexedPaths;
}

async function runSearches(
  organizationId: string | null,
  projectId: string,
  baseUrl: string,
  authToken: string
): Promise<void> {
  console.log('\n🔍 Starting code search...');
  console.log(`   Organization ID: ${organizationId}`);
  console.log(`   Project ID: ${projectId}`);
  console.log(`   Base URL: ${baseUrl}`);

  const searchTimings: Array<{ query: string; name: string; timeMs: number }> = [];

  for (const search of DEFAULT_SEARCHES) {
    try {
      const startTime = Date.now();
      const results = await performSearch(
        search.query,
        organizationId,
        projectId,
        baseUrl,
        authToken
      );
      const elapsedTime = Date.now() - startTime;

      searchTimings.push({ query: search.query, name: search.name, timeMs: elapsedTime });

      displaySearchResults(search.name, search.query, results);
    } catch (error) {
      console.log(`\n❌ ${search.name}`);
      console.log(`   Error: ${error instanceof Error ? error.message : String(error)}`);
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

  console.log('\n✨ Search complete!');
}

export async function run(
  orgId: string,
  projectId: string = 'test-project',
  folderPath: string = './src'
): Promise<void> {
  const auth = getAuthConfig(orgId);

  const gitBranch = DEFAULT_GIT_BRANCH;

  // Every operation, with its own exact scope: enabled, then the index work, then delete.
  await fetchEnabled(auth);

  const indexedPaths = await indexFiles(auth, projectId, gitBranch, folderPath);

  await runSearches(auth.organizationId, projectId, auth.baseUrl, auth.tokens.search);

  await deleteFiles(auth, projectId, gitBranch, indexedPaths);

  console.log('\n✨ Test complete!');
}
