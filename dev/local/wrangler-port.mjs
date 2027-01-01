import * as fs from 'node:fs';
import * as path from 'node:path';
import { jsoncToJson } from '../../scripts/jsonc.mjs';

/**
 * Removes JSONC comments and trailing commas so Wrangler configs can be parsed
 * with JSON.parse.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripJsonComments(text) {
  return jsoncToJson(text);
}

/**
 * Reads `dev.port` from a Wrangler JSONC config.
 *
 * @param {string} dir
 * @param {string} [fileName]
 * @returns {number}
 */
export function readWranglerPort(dir, fileName = 'wrangler.jsonc') {
  const configPath = path.join(dir, fileName);
  if (!fs.existsSync(configPath)) {
    throw new Error(`No ${fileName} found in ${dir}`);
  }
  const text = fs.readFileSync(configPath, 'utf-8');
  const config = JSON.parse(jsoncToJson(text));
  const port = config?.dev?.port;
  if (typeof port !== 'number') {
    throw new Error(`No dev.port in ${configPath}`);
  }
  return port;
}
