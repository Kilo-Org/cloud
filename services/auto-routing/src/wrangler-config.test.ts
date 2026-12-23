import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUTO_ROUTING_CLASSIFIER_METRICS_DATASET } from '@kilocode/sts-contracts';

const wranglerConfig = readFileSync(
  fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
  'utf8'
);

describe('auto-routing wrangler config', () => {
  it('pins the AUTO_ROUTING_CLASSIFIER_METRICS_V2 binding to the shared dataset constant', () => {
    const bindingPattern =
      /"binding"\s*:\s*"AUTO_ROUTING_CLASSIFIER_METRICS_V2"[\s\S]*?"dataset"\s*:\s*"([^"]+)"/;
    const match = bindingPattern.exec(wranglerConfig);
    expect(match?.[1]).toBe(AUTO_ROUTING_CLASSIFIER_METRICS_DATASET);
  });
});
