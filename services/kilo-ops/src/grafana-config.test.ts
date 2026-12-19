import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const configPath = resolve(dirname(fileURLToPath(import.meta.url)), '../container/grafana.ini');

function parseIni(text: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      current = section[1]!.trim();
      sections[current] ??= {};
      continue;
    }
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    sections[current] ??= {};
    sections[current]![key] = value;
  }
  return sections;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

const config = parseIni(readFileSync(configPath, 'utf8'));

describe('grafana.ini', () => {
  it('restricts auth.proxy whitelist to non-loopback container gateway ranges', () => {
    const whitelist = list(config['auth.proxy']?.whitelist);
    expect(whitelist.length).toBeGreaterThan(0);
    expect(new Set(whitelist)).toEqual(
      new Set([
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        '100.64.0.0/10',
        'fc00::/7',
        'fe80::/10',
      ])
    );

    const forbidden = ['127.0.0.0/8', '127.0.0.1/32', '::1/128', '0.0.0.0/0', '::/0'];
    for (const entry of whitelist) {
      expect(forbidden).not.toContain(entry);
    }
    expect(whitelist.some(entry => entry.startsWith('127.'))).toBe(false);
  });

  it('limits the datasource proxy to the internal Analytics Engine relay', () => {
    const whitelist = list(config.security?.data_source_proxy_whitelist);
    expect(whitelist).toEqual(['cf-ae:80']);
  });
});
