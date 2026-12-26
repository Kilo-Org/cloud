import { Directory, File, Paths } from 'expo-file-system';

/** Decoded byte count of a base64 payload, from its length and padding. */
export function base64DecodedByteLength(payload: string): number {
  let padding = 0;
  if (payload.endsWith('==')) {
    padding = 2;
  } else if (payload.endsWith('=')) {
    padding = 1;
  }
  return Math.floor((payload.length * 3) / 4) - padding;
}

/**
 * Strip the `data:<mime>;base64,` prefix from a data URL. Returns undefined
 * when the payload is not a base64 data URL for the given mime.
 */
export function stripDataUrlBase64Prefix(dataUrl: string, mime: string): string | undefined {
  const prefix = `data:${mime};base64,`;
  if (!dataUrl.startsWith(prefix)) {
    // Tolerant fallback: any data URL with a base64 payload.
    const generic = /^data:[^;]+;base64,/;
    const match = generic.exec(dataUrl);
    if (!match) {
      return undefined;
    }
    return dataUrl.slice(match[0].length);
  }
  return dataUrl.slice(prefix.length);
}

export type Base64DataUrlCacheWrite = {
  file: File;
  bytes: number;
};

/**
 * Write a base64 `data:` payload into a file under `Paths.cache` with the
 * canonical base64 encoding. Returns undefined when the URL does not carry a
 * base64 payload for `mime`. `onFileCreated` runs before the write starts so a
 * caller that fences the operation can clean up a partially written file.
 */
export async function writeBase64DataUrlCacheFile(
  dataUrl: string,
  mime: string,
  target: {
    directoryName: string;
    filename: string;
    onFileCreated?: (file: File) => void;
  }
): Promise<Base64DataUrlCacheWrite | undefined> {
  const payload = stripDataUrlBase64Prefix(dataUrl, mime);
  if (payload === undefined) {
    return undefined;
  }
  const directory = new Directory(Paths.cache, target.directoryName);
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, target.filename);
  target.onFileCreated?.(file);
  await file.write(payload, { encoding: 'base64' });
  return { file, bytes: base64DecodedByteLength(payload) };
}
