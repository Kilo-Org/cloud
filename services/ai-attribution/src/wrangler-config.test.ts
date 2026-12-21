import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

type JsonObject = Record<string, unknown>;

/** Parses JSONC the way Wrangler does: strip `//` and block comments outside strings, then JSON.parse. */
function parseJsonc(text: string): JsonObject {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Trailing commas are valid JSONC but not JSON.
  let json = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      json += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      json += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    json += ch;
  }
  return JSON.parse(json);
}

const config = parseJsonc(readFileSync(resolve(__dirname, '../wrangler.jsonc'), 'utf8'));

describe('ai-attribution wrangler.jsonc ingress', () => {
  it('serves production only through the zone route', () => {
    expect(config.name).toBe('kilo-ai-attribution');
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.routes).toEqual([
      expect.objectContaining({
        pattern: 'ai-attribution.kiloapps.io/*',
        zone_name: 'kiloapps.io',
      }),
    ]);
  });

  it('keeps the dev environment off public hostnames', () => {
    const dev = (config.env as Record<string, JsonObject>).dev;

    expect(dev.workers_dev).toBe(false);
    expect(dev.preview_urls).toBe(false);
    expect(dev.routes).toEqual([]);
  });
});
