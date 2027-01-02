import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import * as admission from './runtime-admission-policy.mjs';
import { RUNTIME_TARGET_CATALOG_PATH } from './runtime-input-paths.mjs';

export function catalogNeedsPublication(catalog) {
  if (
    !catalog?.default ||
    !catalog.targets ||
    typeof catalog.targets !== 'object' ||
    Array.isArray(catalog.targets)
  )
    throw new Error('Invalid runtime target catalog');
  if (
    [catalog.default, ...Object.values(catalog.targets)].some(
      target =>
        target?.mode !== 'downloaded' ||
        target?.image !== 'runtime-free' ||
        target.interactiveOrgIds !== undefined
    )
  )
    throw new Error('Invalid runtime target: only downloaded runtime-free startup is supported');
  return true;
}

/**
 * Publication is needed unless the exact published-runtime cache marker exists
 * for the resolved runtime-source SHA. Any cache miss fails closed to an
 * idempotent publication (which re-saves the marker), with no Actions API scan.
 */
export function publicationNeeded({ resolvedSha, cacheHit = false } = {}) {
  if (!admission.isExactSha(resolvedSha ?? ''))
    throw new Error('Publication check requires an exact resolved runtime SHA');
  return !(cacheHit === true || cacheHit === 'true');
}

/** Read the runtime target catalog exactly as committed at the source SHA. */
export async function readSourceCatalog(sourceSha, token, request = fetch) {
  if (!admission.isExactSha(sourceSha)) throw new Error('Publication check requires an exact SHA');
  const response = await request(
    admission.GITHUB_REPO_API_BASE +
      '/contents/' +
      RUNTIME_TARGET_CATALOG_PATH +
      '?ref=' +
      sourceSha,
    {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': admission.GITHUB_API_VERSION,
      },
      signal: AbortSignal.timeout(admission.GITHUB_API_TIMEOUT_MS),
    }
  );
  if (!response.ok) throw new Error('Runtime target catalog could not be read');
  return JSON.parse(await response.text());
}

async function main() {
  const sourceSha = process.env.SOURCE_SHA ?? '';
  const token = process.env.GITHUB_TOKEN;
  const catalog = await readSourceCatalog(sourceSha, token);
  catalogNeedsPublication(catalog);
  // Only the resolved cache marker decides automatic publication; any invalid input or missed
  // marker fails closed to a full publication.
  let needed = true;
  try {
    needed = publicationNeeded({
      resolvedSha: process.env.RESOLVED_SHA ?? '',
      cacheHit: process.env.PUBLISHED_CACHE_HIT === 'true',
    });
  } catch {
    needed = true;
  }
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'needed=' + String(needed) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
