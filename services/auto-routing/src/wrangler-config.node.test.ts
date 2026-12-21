import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUTO_ROUTING_CLASSIFIER_METRICS_V2_DATASET } from '@kilocode/sts-contracts';

type JsonObject = Record<string, unknown>;

/** Parses JSONC the way Wrangler does: strip comments and trailing commas outside strings. */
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

describe('auto-routing wrangler.jsonc analytics datasets', () => {
  it('binds the classifier metrics dataset to the shared dataset name', () => {
    const datasets = config.analytics_engine_datasets as Array<{
      binding: string;
      dataset: string;
    }>;
    const classifier = datasets.find(
      entry => entry.binding === 'AUTO_ROUTING_CLASSIFIER_METRICS_V2'
    );

    expect(classifier?.dataset).toBe(AUTO_ROUTING_CLASSIFIER_METRICS_V2_DATASET);
  });
});
