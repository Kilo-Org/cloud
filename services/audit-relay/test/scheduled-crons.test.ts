import { describe, expect, it } from 'vitest';
import wrangler from '../wrangler.jsonc?raw';
import { HOLE_SWEEP_CRON, INFISICAL_AUDIT_CRON, SCHEDULED_CRONS } from '../src/scheduled';
import { parseJsonc } from './helpers';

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
    expect(config.env?.local?.triggers?.crons).toEqual([]);
  });
});

describe('parseJsonc', () => {
  it('preserves trailing-comma-like text inside strings', () => {
    const parsed = parseJsonc('{ "text": "a,] b, } c\\"", /* comment */ }') as { text: string };
    expect(parsed.text).toBe('a,] b, } c"');
    expect(parseJsonc('[1, 2,]')).toEqual([1, 2]);
  });
});
