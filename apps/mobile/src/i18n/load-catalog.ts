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

/**
 * Reads one non-English catalog shipped as a bundled `.txt` asset. The native
 * modules are imported lazily so pure Node tests never load them when a loader
 * returns parsed JSON directly.
 */
export async function readCatalogAssetAsync(assetId: number): Promise<ResourceKey> {
  const [{ Asset }, { File }] = await Promise.all([
    import('expo-asset'),
    import('expo-file-system'),
  ]);
  const asset = Asset.fromModule(assetId);
  await asset.downloadAsync();
  const text = await new File(asset.localUri ?? asset.uri).text();
  const parsed: unknown = JSON.parse(text);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.parse returns any, so the runtime shape must be validated before installing it as i18next resources.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('catalog asset must contain a JSON object');
  }
  return parsed as ResourceKey;
}
