import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const GOG_CONFIG_DIR = '/root/.config/gogcli';

/**
 * Sanitize an account email into a filename, matching gog's internal logic.
 * Lowercase, then replace any non-alphanumeric character with underscore.
 */
export function sanitizeAccountForPath(account: string): string {
  const trimmed = account.toLowerCase().trim();
  if (!trimmed) return 'unknown';
  return trimmed.replace(/[^a-z0-9]/g, '_');
}

export type PatchDeps = {
  readFileSync: (path: string, encoding: 'utf-8') => string;
  writeFileSync: (path: string, data: string) => void;
  existsSync: (path: string) => boolean;
};

/**
 * Patch the gog gmail-watch state file with a newer historyId from the DO.
 * Only writes if the new value is numerically greater than the file's value.
 * Best-effort: logs warnings on failure, never throws.
 */
export function patchGogHistoryId(opts: {
  account: string;
  historyId: string;
  configDir?: string;
  deps?: PatchDeps;
}): void {
  const { account, historyId, configDir = GOG_CONFIG_DIR } = opts;

  let deps: PatchDeps;
  if (opts.deps) {
    deps = opts.deps;
  } else {
    deps = {
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
      writeFileSync: (p, data) => fs.writeFileSync(p, data),
      existsSync: p => fs.existsSync(p),
    };
  }

  const sanitized = sanitizeAccountForPath(account);
  const stateFilePath = path.join(configDir, 'state', 'gmail-watch', `${sanitized}.json`);

  if (!deps.existsSync(stateFilePath)) {
    console.warn('[gog] Watch state file not found');
    return;
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = deps.readFileSync(stateFilePath, 'utf-8');
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    console.warn('[gog] Invalid watch state file');
    return;
  }

  const fileHistoryId = parsed.historyId;
  let fileValue: bigint;
  let envValue: bigint;
  try {
    fileValue = typeof fileHistoryId === 'string' ? BigInt(fileHistoryId) : BigInt(0);
    envValue = BigInt(historyId);
  } catch {
    console.warn(`[gog] Invalid historyId values, skipping patch`);
    return;
  }

  if (envValue <= fileValue) {
    return;
  }

  parsed.historyId = historyId;
  try {
    deps.writeFileSync(stateFilePath, JSON.stringify(parsed, null, 2));
    console.log('[gog] Updated watch history ID');
  } catch {
    console.warn('[gog] Failed to write watch state file');
  }
}

const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 256;

export function isGogArchivePath(entry: string): boolean {
  return (
    (entry === 'gogcli' || entry.startsWith('gogcli/')) &&
    !entry.includes('\\') &&
    !entry.split('/').includes('..')
  );
}

function validateStagedConfig(root: string) {
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Missing gogcli config directory');
  const pending = [root];
  let totalBytes = 0;
  let entries = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) break;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (++entries > MAX_ARCHIVE_ENTRIES) throw new Error('Too many gog config entries');
      if (stat.isDirectory()) {
        pending.push(file);
      } else if (stat.isFile() && stat.nlink === 1) {
        totalBytes += stat.size;
        if (totalBytes > MAX_ARCHIVE_BYTES) throw new Error('Gog config exceeds its size limit');
      } else {
        throw new Error('Unsupported gog config entry type');
      }
    }
  }
}

function installGogArchive(tarballBase64: string, configDir: string) {
  const parentDir = path.dirname(configDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parentDir, '.gog-config-'));
  let keepBackup = false;
  try {
    const archive = path.join(staging, 'config.tar');
    const unpacked = gunzipSync(Buffer.from(tarballBase64, 'base64'), {
      maxOutputLength: MAX_ARCHIVE_BYTES,
    });
    fs.writeFileSync(archive, unpacked, { mode: 0o600 });
    // Minimal env keeps container secrets out of the tar subprocess; services/kiloclaw globally
    // augments NodeJS.ProcessEnv with deployment-only keys that tar does not read.
    const tarEnv = { PATH: process.env.PATH, LC_ALL: 'C' } as unknown as NodeJS.ProcessEnv;
    const options = {
      encoding: 'utf8' as const,
      env: tarEnv,
      maxBuffer: MAX_ARCHIVE_BYTES,
      stdio: 'pipe' as const,
      timeout: 5_000,
    };
    const entries = execFileSync('tar', ['-tPf', archive, '--quoting-style=escape'], options)
      .trimEnd()
      .split('\n');
    if (entries.length > MAX_ARCHIVE_ENTRIES || entries.some(entry => !isGogArchivePath(entry))) {
      throw new Error('Invalid gog archive paths');
    }
    const metadata = execFileSync(
      'tar',
      ['-tvPf', archive, '--numeric-owner', '--quoting-style=escape'],
      options
    )
      .trimEnd()
      .split('\n');
    if (metadata.length !== entries.length || metadata.some(entry => !/^[d-]/.test(entry))) {
      throw new Error('Unsupported gog config entry type');
    }

    execFileSync(
      'tar',
      ['-xf', archive, '-C', staging, '--no-same-owner', '--no-same-permissions'],
      options
    );
    const extracted = path.join(staging, 'gogcli');
    validateStagedConfig(extracted);

    const backup = path.join(staging, 'previous');
    const hadConfig = fs.lstatSync(configDir, { throwIfNoEntry: false }) !== undefined;
    if (hadConfig) fs.renameSync(configDir, backup);
    try {
      fs.renameSync(extracted, configDir);
    } catch (error) {
      if (hadConfig) {
        keepBackup = true;
        fs.renameSync(backup, configDir);
        keepBackup = false;
      }
      throw error;
    }
  } finally {
    if (!keepBackup) fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Extract gog config tarball if the corresponding env var is set.
 * Returns true if credentials were extracted, false if skipped.
 *
 * Side effect: mutates the passed `env` record by setting
 * GOG_KEYRING_BACKEND, GOG_KEYRING_PASSWORD, and GOG_ACCOUNT.
 */
export function writeGogCredentials(
  env: Record<string, string | undefined> = process.env,
  configDir = GOG_CONFIG_DIR
): boolean {
  const tarballBase64 = env.KILOCLAW_GOG_CONFIG_TARBALL;
  if (!tarballBase64) {
    fs.rmSync(configDir, { recursive: true, force: true });
    delete env.GOG_KEYRING_BACKEND;
    delete env.GOG_KEYRING_PASSWORD;
    delete env.GOG_ACCOUNT;
    return false;
  }

  installGogArchive(tarballBase64, configDir);

  // Set env vars for gog runtime.
  // GOG_KEYRING_PASSWORD is NOT a secret. The 99designs/keyring file backend
  // requires a password to operate, but gog runs inside a single-tenant VM
  // with no shared access. The value is arbitrary — it just needs to be
  // consistent across setup (google-setup/setup.mjs), container bootstrap
  // (bootstrap.ts), and here.
  env.GOG_KEYRING_BACKEND = 'file';
  env.GOG_KEYRING_PASSWORD = 'kiloclaw';
  if (env.KILOCLAW_GOOGLE_ACCOUNT_EMAIL) {
    env.GOG_ACCOUNT = env.KILOCLAW_GOOGLE_ACCOUNT_EMAIL;
  }

  const lastHistoryId = env.KILOCLAW_GMAIL_LAST_HISTORY_ID;
  if (lastHistoryId && env.KILOCLAW_GOOGLE_ACCOUNT_EMAIL) {
    patchGogHistoryId({
      account: env.KILOCLAW_GOOGLE_ACCOUNT_EMAIL,
      historyId: lastHistoryId,
      configDir,
    });
  }

  return true;
}
