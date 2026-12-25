// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

/** @type {readonly string[]} */
export const LOCAL_APP_ENV_FILE_NAMES = ['.env.development.local', '.env.local'];

/**
 * @typedef {object} ReadLocalAppEnvValueOptions
 * @property {string} dir
 * @property {string} [repoRoot]
 * @property {Record<string, string | undefined>} [env]
 */

/**
 * @param {string} key
 * @param {ReadLocalAppEnvValueOptions} options
 * @returns {string | undefined}
 */
export function readLocalAppEnvValue(
  key,
  { dir, repoRoot = resolve(dir, '../..'), env = process.env }
) {
  if (env[key]) return env[key];
  for (const base of [dir, repoRoot]) {
    for (const name of LOCAL_APP_ENV_FILE_NAMES) {
      const file = resolve(base, name);
      if (!existsSync(file)) continue;
      try {
        const value = parseEnv(readFileSync(file, 'utf-8'))[key];
        if (value) return value;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}
