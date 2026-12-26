import { type ResourceKey } from 'i18next';

/**
 * Metro compiles a non-English catalog require in `catalogs.ts` to an asset
 * registry ID, while Node/Vitest resolves the same require to the parsed JSON
 * catalog. The loader shape cannot distinguish the two statically, so callers
 * narrow the result before reading a catalog from the filesystem.
 */
export function isCatalogAssetId(value: unknown): value is number {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Metro asset registry IDs are numbers, while Node/Vitest loaders return parsed JSON objects.
  return typeof value === 'number' && Number.isFinite(value);
}

const CATALOG_READ_ATTEMPTS = 3;
const CATALOG_READ_RETRY_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * Reads the asset bytes, retrying transient download or filesystem failures. A
 * single I/O blip must not be treated as a permanently missing language.
 */
async function readCatalogAssetTextAsync(assetId: number): Promise<string> {
  const [{ Asset }, { File }] = await Promise.all([
    import('expo-asset'),
    import('expo-file-system'),
  ]);
  let lastError: unknown = undefined;
  for (let attempt = 0; attempt < CATALOG_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      // Sequential backoff — each attempt waits for the previous failure.
      // eslint-disable-next-line no-await-in-loop -- retries must run in order with a growing delay
      await delay(CATALOG_READ_RETRY_MS * attempt);
    }
    try {
      const asset = Asset.fromModule(assetId);
      // eslint-disable-next-line no-await-in-loop -- download must finish before reading the file
      await asset.downloadAsync();
      // eslint-disable-next-line no-await-in-loop -- each attempt awaits its own read
      return await new File(asset.localUri ?? asset.uri).text();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Reads one non-English catalog shipped as a bundled `.txt` asset. The native
 * modules are imported lazily so pure Node tests never load them when a loader
 * returns parsed JSON directly.
 */
export async function readCatalogAssetAsync(assetId: number): Promise<ResourceKey> {
  const text = await readCatalogAssetTextAsync(assetId);
  const parsed: unknown = JSON.parse(text);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.parse returns any, so the runtime shape must be validated before installing it as i18next resources.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('catalog asset must contain a JSON object');
  }
  return parsed as ResourceKey;
}
