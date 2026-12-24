import { readFileSync } from 'node:fs';
// Node's URL: `readFileSync` does not accept the Workers runtime's global `URL`.
import { URL } from 'node:url';
import { parse, type ParseError } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const parseErrors: ParseError[] = [];
const config: unknown = parse(
  readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
  parseErrors,
  { allowTrailingComma: true }
);

const Block = z.object({
  workers_dev: z.boolean().optional(),
  preview_urls: z.boolean().optional(),
  vars: z.record(z.string(), z.string()),
});

const Manifest = Block.extend({
  env: z.object({ dev: Block }).optional(),
});

describe('security-sync wrangler.jsonc', () => {
  it('parses with Wrangler trailing-comma JSONC', () => {
    expect(parseErrors).toEqual([]);
  });

  it('disables workers.dev and Cloudflare Preview URLs on production and dev', () => {
    const manifest = Manifest.parse(config);
    expect(manifest.vars.ENVIRONMENT).toBe('production');
    expect(manifest.workers_dev).toBe(false);
    expect(manifest.preview_urls).toBe(false);
    expect(manifest.env?.dev.workers_dev).toBe(false);
    expect(manifest.env?.dev.preview_urls).toBe(false);
  });
});
