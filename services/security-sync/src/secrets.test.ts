import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';

import { secretsSource } from './secrets.js';

type WranglerConfig = {
  vars?: Record<string, string>;
  queues?: { producers?: Array<{ binding?: string }> };
  hyperdrive?: Array<{ binding?: string }>;
  services?: Array<{ binding?: string }>;
  secrets_store_secrets?: Array<{ binding?: string }>;
  env?: Record<string, WranglerConfig>;
};

function configuredBindingKeys(config: WranglerConfig): string[] {
  const keys = new Set<string>();
  const visit = (block: WranglerConfig) => {
    for (const key of Object.keys(block.vars ?? {})) keys.add(key);
    for (const entry of [
      ...(block.queues?.producers ?? []),
      ...(block.hyperdrive ?? []),
      ...(block.services ?? []),
      ...(block.secrets_store_secrets ?? []),
    ]) {
      if (entry.binding) keys.add(entry.binding);
    }
    for (const environment of Object.values(block.env ?? {})) visit(environment);
  };
  visit(config);
  return [...keys].sort();
}

function bindingTableKeys(source: string): string[] {
  const body = source.match(/interface SecuritySyncBindings \{([\s\S]*?)\n\}/)?.[1];
  if (!body) throw new Error('SecuritySyncBindings interface not found');
  return [...body.matchAll(/^\s*([A-Z][A-Z0-9_]*)\??:/gm)].map(match => match[1]).sort();
}

describe('secretsSource', () => {
  it('defaults to secrets-store', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBe(source);
  });

  it.each(['legacy', 'STS', ''])('returns undefined for %j', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBeUndefined();
  });

  it('fixes production on STS whatever SECRETS_SOURCE says', () => {
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'sts'
    );
  });
});

describe('SecuritySyncBindings', () => {
  it('matches every binding and var declared in wrangler.jsonc', () => {
    const errors: ParseError[] = [];
    const config = parseJsonc(
      readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
      errors,
      { allowTrailingComma: true }
    ) as WranglerConfig;
    expect(errors).toEqual([]);

    const table = readFileSync(new URL('../worker-configuration.d.ts', import.meta.url), 'utf8');
    expect(bindingTableKeys(table)).toEqual(configuredBindingKeys(config));
  });
});
