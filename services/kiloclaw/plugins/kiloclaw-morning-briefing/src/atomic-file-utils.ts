import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Replace `filePath` with `contents` via a uniquely named temp file in the
 * same directory and an atomic `rename`. Readers see the old file or the new
 * file, never a truncated or partial one; overlapping writers each use their
 * own temp file.
 */
export async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    await fs.writeFile(tempPath, contents, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError(`Cannot serialise value for ${filePath}`);
  }
  await writeFileAtomic(filePath, serialized);
}
