import { describe, expect, it } from 'vitest';
import wrangler from '../wrangler.jsonc?raw';
import { HOLE_SWEEP_CRON, INFISICAL_AUDIT_CRON, SCHEDULED_CRONS } from '../src/scheduled';

/** Parses JSONC (comments and trailing commas) without altering string contents. */
function parseJsonc(source: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (inString) {
      out += char;
      if (char === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

type Triggers = { triggers?: { crons?: string[] } };
type Config = Triggers & { env?: { local?: Triggers } };

describe('scheduled cron parity', () => {
  const config = parseJsonc(wrangler) as Config;

  it('keeps the canonical handler schedule list unique and ordered', () => {
    expect(new Set(SCHEDULED_CRONS).size).toBe(SCHEDULED_CRONS.length);
    expect(SCHEDULED_CRONS).toEqual([HOLE_SWEEP_CRON, INFISICAL_AUDIT_CRON]);
  });

  it('matches every production trigger to one canonical handler cron', () => {
    const crons = config.triggers?.crons ?? [];
    expect(crons).toEqual([...SCHEDULED_CRONS]);
    expect(new Set(crons).size).toBe(crons.length);
    for (const cron of SCHEDULED_CRONS) {
      expect(crons.filter(entry => entry === cron)).toHaveLength(1);
    }
  });

  it('keeps local triggers empty so no schedule runs outside production', () => {
    expect(config.env?.local?.triggers?.crons ?? []).toEqual([]);
  });
});
