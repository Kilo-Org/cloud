import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOCAL_NEXTJS_BASE_PORT = 3000;

function stripJsonComments(text) {
  let result = '';
  let i = 0;
  while (i < text.length) {
    // Strings: copy verbatim (preserves "//" inside strings)
    if (text[i] === '"') {
      const start = i;
      i++; // opening quote
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++; // skip escaped char
        i++;
      }
      i++; // closing quote
      result += text.slice(start, i);
      continue;
    }
    // Line comment
    if (text[i] === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2; // skip */
      continue;
    }
    result += text[i];
    i++;
  }
  // Remove trailing commas before } or ]
  return result.replace(/,(\s*[}\]])/g, '$1');
}

export function readWranglerPort(dir, fileName = 'wrangler.jsonc') {
  const configPath = join(dir, fileName);
  if (!existsSync(configPath)) {
    throw new Error(`No ${fileName} found in ${dir}`);
  }
  const text = readFileSync(configPath, 'utf-8');
  const config = JSON.parse(stripJsonComments(text));
  const port = config?.dev?.port;
  if (typeof port !== 'number') {
    throw new Error(`No dev.port in ${configPath}`);
  }
  return port;
}
